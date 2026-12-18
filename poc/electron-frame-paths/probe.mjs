import { Input, MP4, BufferSource, EncodedPacketSink } from './media.mjs'

const now = () => performance.now()
const raf = () => new Promise((resolve) => requestAnimationFrame(resolve))
function quantiles(list) {
  if (!list.length) return null
  const sorted = list.slice().sort((a, b) => a - b)
  const at = (p) => +sorted[Math.floor(p * (sorted.length - 1))].toFixed(3)
  return { n: list.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
}
async function video(name) {
  const data = await (await fetch(name + '.mp4')).arrayBuffer()
  const input = new Input({ formats: [MP4], source: new BufferSource(data) })
  const track = await input.getPrimaryVideoTrack()
  const config = await track.getDecoderConfig()
  config.hardwareAcceleration = 'prefer-hardware'
  if (!(await VideoDecoder.isConfigSupported(config)).supported) throw Error('Decoder config unsupported')
  const sink = new EncodedPacketSink(track)
  const chunks = []
  for await (const p of sink.packets()) chunks.push(p.toEncodedVideoChunk())
  return { config, chunks }
}

function graphics(device, w, h) {
  const { queue } = device
  const format = 'rgba8unorm'
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' })
  const texture = (width = w, height = h) =>
    device.createTexture({
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING,
    })
  const canvas = document.querySelector('canvas')
  const context = canvas.getContext('webgpu')
  const displayFormat = navigator.gpu.getPreferredCanvasFormat()
  context.configure({ device, format: displayFormat, alphaMode: 'opaque' })
  function pipeline(external, format) {
    const code = `
      @group(0) @binding(0) var sampleVideo: sampler;
      @group(0) @binding(1) var image: ${external ? 'texture_external' : 'texture_2d<f32>'};
      struct Vertex { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
      @vertex fn vertex(@builtin(vertex_index) i:u32) -> Vertex {
        let p = array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];
        return Vertex(vec4f(p,0,1), p*vec2f(.5,-.5)+.5);
      }
      @fragment fn fragment(v:Vertex) -> @location(0) vec4f {
        return ${external ? 'textureSampleBaseClampToEdge' : 'textureSample'}(image,sampleVideo,v.uv);
      }`
    const module = device.createShaderModule({ code })
    return device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
    })
  }
  const pipelines = new Map(
    Array.from(new Set([format, displayFormat]), (f) => [f, [pipeline(false, f), pipeline(true, f)]]),
  )
  const slots = Array.from({ length: 3 }, () => ({}))
  function pass(encoder, target, sources) {
    const render = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 1],
        },
      ],
    })
    for (const [i, source] of sources.entries()) {
      const pipe = pipelines.get(target.format)[source.external ? 1 : 0]
      const resource = source.external || source.texture.createView()
      const group = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sampler },
          { binding: 1, resource },
        ],
      })
      render.setPipeline(pipe)
      render.setBindGroup(0, group)
      const width = target.width / sources.length
      render.setViewport(width * i, 0, width, target.height, 0, 1)
      render.draw(3)
    }
    render.end()
  }
  async function prepare(frame, route, i) {
    if (route === 'snapshot' || route === 'bitmap') {
      const bitmap = await createImageBitmap(frame)
      frame.close()
      return { bitmap }
    }
    if (route === 'roundtrip' || route === 'read') {
      const opts = route === 'read' ? {} : { format: 'RGBA', colorSpace: 'srgb' }
      const pool = (slots[i].pool ??= [])
      const size = frame.allocationSize(opts)
      let bytes = pool.pop()
      if (bytes?.length !== size) bytes = new Uint8Array(size)
      const planes = await frame.copyTo(bytes, opts)
      frame.close()
      return { bytes, stride: planes[0].stride, pool }
    }
    return { frame }
  }
  function draw(sources, route, target) {
    const encoder = device.createCommandEncoder()
    const ready = sources.map(({ frame, bitmap, bytes, stride }, i) => {
      const slot = slots[i]
      if (route === 'external' || route === 'owned') {
        const external = device.importExternalTexture({ source: frame, colorSpace: 'srgb' })
        if (route === 'external') return { external }
        const owned = (slot.texture ??= texture())
        pass(encoder, owned, [{ external }])
        return { texture: owned }
      }
      const dst = (slot.texture ??= texture())
      if (route === 'roundtrip') {
        queue.writeTexture({ texture: dst }, bytes, { bytesPerRow: stride }, [w, h])
      } else {
        let source = bitmap || frame
        if (route === 'snapshot' || route === 'canvas') {
          const ctx = (slot.ctx ??= new OffscreenCanvas(w, h).getContext('2d'))
          ctx.drawImage(source, 0, 0, w, h)
          source = ctx.canvas
        }
        queue.copyExternalImageToTexture({ source }, { texture: dst, colorSpace: 'srgb' }, [w, h])
      }
      return { texture: dst }
    })
    pass(encoder, target || context.getCurrentTexture(), ready)
    queue.submit([encoder.finish()])
  }
  async function sample(frame, route, patches) {
    const t = texture()
    const s = await prepare(frame.clone(), route, 0)
    draw([s], route, t)
    release(s)
    const buf = device.createBuffer({
      size: w * h * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({ texture: t }, { buffer: buf, bytesPerRow: w * 4 }, [w, h])
    queue.submit([encoder.finish()])
    await buf.mapAsync(GPUMapMode.READ)
    const bytes = new Uint8Array(buf.getMappedRange())
    const colors = patches.map((p) => {
      const start = 4 * ((p.y + (p.h >> 1)) * w + p.x + (p.w >> 1))
      return [...bytes.slice(start, start + 3)]
    })
    buf.unmap()
    buf.destroy()
    t.destroy()
    return colors
  }
  return { prepare, draw, sample }
}
function release(s) {
  if (s.pool && s.pool.length < 8) s.pool.push(s.bytes)
  s.bitmap?.close()
  s.frame?.close()
}
async function charts(device, tags) {
  const { width, height, patches } = await (await fetch('chart.json')).json()
  const gpu = graphics(device, width, height)
  const results = {}
  for (const tag of tags) {
    const { config, chunks } = await video(tag)
    let frame
    const errors = []
    const dec = new VideoDecoder({
      output: (f) => {
        if (frame) f.close()
        else frame = f
      },
      error: (e) => errors.push(String(e)),
    })
    dec.configure(config)
    for (const c of chunks) dec.decode(c)
    await dec.flush()
    if (!frame || errors.length) throw Error('Chart decode failed ' + errors)
    const arms = {}
    for (const name of ['snapshot', 'bitmap', 'canvas', 'copy', 'external', 'owned', 'roundtrip']) {
      const pixels = await gpu.sample(frame, name, patches)
      const diffs = pixels.flatMap((rgb, i) => rgb.map((v, c) => Math.abs(v - patches[i].rgb[c])))
      const delta = pixels.flatMap((rgb, i) =>
        rgb.map((v, c) => Math.abs(v - (arms.snapshot?.pixels[i][c] ?? v))),
      )
      arms[name] = { pixels, maxFromChart: Math.max(...diffs), maxFromSnapshot: Math.max(...delta) }
    }
    results[tag] = { format: frame.format, space: frame.colorSpace.toJSON(), arms }
    frame.close()
    dec.close()
  }
  return { results }
}
async function measure(device, { route, warmup, seconds }) {
  const { config, chunks } = await video('fixture')
  if (config.codedWidth !== 3840 || chunks.length < (warmup + seconds + 1) * 30)
    throw Error('Expected 4K/30 and one second of headroom')
  const gpu = graphics(device, 3840, 2160)
  const errors = [],
    rafDeltas = [],
    prepares = [],
    submits = [],
    fences = [],
    skews = [],
    intervals = []
  const pending = new Set()
  const queues = [[], [], []],
    counts = [0, 0, 0],
    positions = [0, 0, 0]
  let start,
    last,
    lastDraw,
    dropped = 0,
    presented = 0,
    overflows = 0,
    depth = 0,
    peak = 0,
    fmt
  const clock = () => now() - start
  const sampling = (t) => t >= warmup * 1000 && t < (warmup + seconds) * 1000
  const readers = queues.map((q, i) => {
    async function output(frame) {
      const t = clock()
      const pts = frame.timestamp / 1000
      fmt = frame.format
      if (sampling(t)) counts[i]++
      if (route === 'raw') {
        frame.close()
        return
      }
      let s
      try {
        s = await gpu.prepare(frame, route, i)
      } catch (e) {
        frame.close()
        throw e
      }
      if (sampling(t)) prepares.push(clock() - t)
      if (route === 'read') {
        release(s)
        return
      }
      if (q.length >= 8) {
        release(q.shift())
        if (sampling(t)) overflows++
      }
      q.push({ ...s, pts })
      q.sort((a, b) => a.pts - b.pts)
    }
    const d = new VideoDecoder({
      error: (e) => errors.push(String(e)),
      output: (frame) => {
        const p = output(frame).catch((e) => errors.push(String(e)))
        pending.add(p)
        p.then(() => pending.delete(p))
      },
    })
    d.configure(config)
    return d
  })
  const feeding = setInterval(() => {
    for (const [i, d] of readers.entries()) {
      const due = Math.floor((clock() + 150) * 0.03)
      while (
        d.state === 'configured' &&
        positions[i] <= due &&
        d.decodeQueueSize < 6 &&
        positions[i] < chunks.length
      )
        d.decode(chunks[positions[i]++])
    }
  }, 3)
  start = now()
  let marked = false
  try {
    for (;;) {
      await raf()
      const t = clock()
      if (errors.length) throw Error(errors[0])
      if (t >= (warmup + seconds) * 1000) break
      const sample = sampling(t)
      if (sample && !marked) {
        performance.mark('frames-start')
        marked = true
      }
      if (sample && last != null) rafDeltas.push(t - last)
      last = t
      if (queues.some((q) => !q.length || q[0].pts > t)) continue
      const items = queues.map((q) => {
        while (q.length > 1 && q[1].pts <= t) {
          release(q.shift())
          if (sample) dropped++
        }
        return q.shift()
      })
      try {
        const tick = now()
        gpu.draw(items, route)
        if (sample) {
          presented += items.length
          if (lastDraw != null) intervals.push(t - lastDraw)
          for (const s of items) skews.push(t - s.pts)
          submits.push(now() - tick)
        }
        lastDraw = t
        depth++
        peak = Math.max(peak, depth)
        device.queue.onSubmittedWorkDone().then(() => {
          depth--
          if (sample) fences.push(now() - tick)
        })
      } finally {
        items.forEach(release)
      }
    }
    performance.mark('frames-end')
  } finally {
    clearInterval(feeding)
    readers.forEach((d) => {
      if (d.state !== 'closed') d.close()
    })
    await Promise.all([...pending])
    queues.flat().forEach(release)
  }
  await device.queue.onSubmittedWorkDone()
  if (errors.length || !rafDeltas.length || counts.includes(0))
    throw Error('Invalid sample ' + errors + ' ' + counts)
  return {
    fmt,
    counts,
    raf: quantiles(rafDeltas),
    over50: rafDeltas.filter((t) => t > 50).length,
    interval: quantiles(intervals),
    prepare: quantiles(prepares),
    submit: quantiles(submits),
    fence: quantiles(fences),
    skew: quantiles(skews),
    peak,
    presented,
    dropped,
    overflows,
  }
}
export async function run(config) {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
  if (!adapter || adapter.info.isFallbackAdapter) throw Error('No hardware WebGPU adapter')
  const device = await adapter.requestDevice()
  const errors = []
  device.addEventListener('uncapturederror', (e) => errors.push(e.error.message))
  device.pushErrorScope('validation')
  const result =
    config.route === 'color' ? await charts(device, config.tags) : await measure(device, config)
  const err = await device.popErrorScope()
  if (err || errors.length) throw Error(err?.message || errors[0])
  return { adapter: [adapter.info.vendor, adapter.info.architecture], ...result }
}
