const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron')
const path = require('node:path')
const timeout = setTimeout(() => {console.error('viewer timeout');app.exit(2)},45000)
const route=process.env.ROUTE||'canvas-check'
if(!['canvas-check','gpu-check','gpu-run'].includes(route))throw Error('route')
app.whenReady().then(async () => {
 const native = require(process.env.ADDON)
 const win = new BrowserWindow({width:960,height:540,show:true,webPreferences:{
    preload:path.join(__dirname,'receive.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}})
 const ready=new Promise(resolve=>ipcMain.once('ready',resolve))
 await win.loadFile(path.join(__dirname,'viewer.html'))
 await ready
 for(let i=0;i<(route==='gpu-run'?120:12);i++){
    const start=performance.now()
    const ioSurface=native.next(process.env.FIXTURE)
    const afterDraw=performance.now()
    let resolveLease
    const lease=new Promise(resolve=>{resolveLease=resolve})
    const ack=new Promise(resolve=>ipcMain.once('seen',(_,result)=>resolve(result)))
    let imported
    try{
        imported=sharedTexture.importSharedTexture({
          textureInfo:{codedSize:{width:1920,height:1080},visibleRect:{x:0,y:0,width:1920,height:1080},
            pixelFormat:'rgba',colorSpace:{primaries:'bt709',transfer:'srgb',matrix:'rgb',range:'full'},
            timestamp:Math.round(i*1e6/30),handle:{ioSurface}},
          allReferencesReleased(){native.release();resolveLease(performance.now())}})
    }catch(err){native.release();throw err}
    try{
        await sharedTexture.sendSharedTexture({frame:win.webContents.mainFrame,importedSharedTexture:imported},i,route)
    }finally{imported.release()}
    const seen=await ack
    const released=await lease
    if(seen.index!==i||seen.error)throw Error(JSON.stringify(seen))
    console.log(JSON.stringify({i,route,drawMs:afterDraw-start,releaseMs:released-start,seen}))
 }
 native.close()
 clearTimeout(timeout)
 app.exit(0)
}).catch(e=>{console.error(e);app.exit(1)})
