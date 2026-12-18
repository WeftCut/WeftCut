const { sharedTexture, ipcRenderer } = require('electron')
let gpu
async function init(direct) {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter || adapter.info.isFallbackAdapter) throw Error('No hardware adapter')
  const device = await adapter.requestDevice()
  const context = document.querySelector('canvas').getContext('webgpu')
  const format = 'bgra8unorm'
  context.configure({ device, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  const module = device.createShaderModule({
    code: `
    @group(0) @binding(0) var source: ${direct ? 'texture_external' : 'texture_2d<f32>'};
    @vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
      return vec4f(vec2f(f32(i&1u),f32(i>>1u))*4.-1.,0.,1.);
    }
    @fragment fn fragment(@builtin(position) p:vec4f)->@location(0) vec4f {
      return textureLoad(source,vec2u(p.xy)${direct ? '' : ',0'});
    }`,
  })
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
  })
  const owned = direct
    ? null
    : device.createTexture({
        format: 'rgba8unorm',
        size: [1920, 1080],
        usage:
          GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
  return { device, pipeline, context, owned }
}
async function draw(frame, route, check) {
  gpu ??= await init(route === 'external')
  const { device, pipeline, context, owned } = gpu
  device.pushErrorScope('validation')
  if (owned) {
    const bitmap = route === 'bitmap' ? await createImageBitmap(frame) : null
    try {
      device.queue.copyExternalImageToTexture({ source: bitmap || frame }, { texture: owned }, [1920, 1080])
    } finally {
      bitmap?.close()
    }
  }
  const resource = owned ? owned.createView() : device.importExternalTexture({ source: frame })
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource }],
  })
  const target = context.getCurrentTexture()
  const enc = device.createCommandEncoder()
  const pass = enc.beginRenderPass({
    colorAttachments: [
      { view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
    ],
  })
  pass.setPipeline(pipeline)
  pass.setBindGroup(0, group)
  pass.draw(3)
  pass.end()
  let buffer
  if (check) {
    buffer = device.createBuffer({
      size: 1920 * 1080 * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })
    enc.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: 1920 * 4 }, [1920, 1080])
  }
  device.queue.submit([enc.finish()])
  await device.queue.onSubmittedWorkDone()
  const error = await device.popErrorScope()
  if (error) throw error
  if (!buffer) return
  await buffer.mapAsync(GPUMapMode.READ)
  const data = new Uint8Array(buffer.getMappedRange()),
    samples = []
  for (let y = 26; y < 1080; y += 61)
    for (let x = 47; x < 1920; x += 103) {
      const n = 4 * (1920 * y + x)
      samples.push(data[n + 2], data[n + 1], data[n], data[n + 3])
    }
  buffer.unmap()
  buffer.destroy()
  return samples
}
sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: t }, index, route, check) => {
  let frame
  try {
    frame = t.getVideoFrame()
    const samples = await draw(frame, route, check)
    ipcRenderer.send('done', { index, format: frame.format, timestamp: frame.timestamp, samples })
  } catch (error) {
    ipcRenderer.send('done', { index, error: String(error) })
  } finally {
    frame?.close()
    t.release()
  }
})
