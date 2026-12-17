const {sharedTexture,ipcRenderer}=require('electron')
let gpu
async function init(canvas){
 const adapter=await navigator.gpu.requestAdapter()
 if(!adapter||adapter.info?.isFallbackAdapter)throw Error('GPU unavailable')
 const device=await adapter.requestDevice()
 device.addEventListener('uncapturederror',e=>console.error(e.error.message))
 const ctx=canvas.getContext('webgpu')
 ctx.configure({device,format:'bgra8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC})
 const module=device.createShaderModule({code:`
 @group(0) @binding(0) var frame:texture_external;
 @vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{
    let uv=vec2f(f32(i&1u),f32(i>>1u));
    return vec4f(uv*4.-1.,0.,1.);
 }
 @fragment fn fs(@builtin(position) p:vec4f)->@location(0) vec4f{
    return textureLoad(frame,vec2u(p.xy));
 }`})
 const pipeline=await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vs'},fragment:{module,entryPoint:'fs',targets:[{format:'bgra8unorm'}]}})
 return {device,ctx,pipeline}
}
function grid(data,bgra){
 const samples=[]
 for(let y=26;y<1080;y+=61)for(let x=47;x<1920;x+=103){
    const off=(1920*y+x)*4
    samples.push(data[off+(bgra?2:0)],data[off+1],data[off+(bgra?0:2)],data[off+3])
 }
 return samples
}
async function draw(canvas,frame,route){
 if(route==='canvas-check'){
   const ctx=canvas.getContext('2d')
   ctx.drawImage(frame,0,0)
   return grid(ctx.getImageData(0,0,1920,1080).data,false)
 }
 gpu??=await init(canvas)
 const {device,ctx,pipeline}=gpu
 device.pushErrorScope('validation')
 const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:device.importExternalTexture({source:frame})}]})
 const target=ctx.getCurrentTexture()
 const enc=device.createCommandEncoder()
 const pass=enc.beginRenderPass({colorAttachments:[{view:target.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,1]}]})
 pass.setPipeline(pipeline)
 pass.setBindGroup(0,bind)
 pass.draw(3)
 pass.end()
 let buffer
 if(route==='gpu-check'){
    buffer=device.createBuffer({size:1920*1080*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ})
    enc.copyTextureToBuffer({texture:target},{buffer,bytesPerRow:1920*4},[1920,1080])
 }
 device.queue.submit([enc.finish()])
 await device.queue.onSubmittedWorkDone()
 const err=await device.popErrorScope()
 if(err)throw Error(err.message)
 if(!buffer)return
 await buffer.mapAsync(GPUMapMode.READ)
 try{return grid(new Uint8Array(buffer.getMappedRange()),true)}
 finally{buffer.unmap();buffer.destroy()}
}
sharedTexture.setSharedTextureReceiver(async({importedSharedTexture:t},index,route)=>{
 let frame
 try{
  frame=t.getVideoFrame()
  const samples=await draw(document.querySelector('canvas'),frame,route)
  ipcRenderer.send('seen',{index,format:frame.format,timestamp:frame.timestamp,samples})
 }catch(e){ipcRenderer.send('seen',{index,error:String(e)})}
 finally{frame?.close();t.release()}
})
ipcRenderer.send('ready')
