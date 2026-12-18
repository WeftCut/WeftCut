const { app, BrowserWindow, ipcMain, sharedTexture, contentTracing } = require('electron')
const path = require('node:path')
const { ADDON, FIXTURE, ROUTE, MODE, TRACE } = process.env
const frames = MODE === 'check' ? 12 : 120
if (!['external', 'copy', 'bitmap'].includes(ROUTE)) throw Error('Missing route')
setTimeout(() => app.exit(2), 60000)
app
  .whenReady()
  .then(async () => {
    const native = require(ADDON)
    const win = new BrowserWindow({
      width: 960,
      height: 540,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'shared-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    })
    await win.loadFile(path.join(__dirname, 'shared.html'))
    win.showInactive()
    if (TRACE) {
      await contentTracing.startRecording({
        included_categories: [
          'gpu',
          'media',
          'blink.user_timing',
          'disabled-by-default-webgpu',
          'disabled-by-default-gpu.dawn',
        ],
      })
      await win.webContents.executeJavaScript("performance.mark('frames-start'); true")
    }
    for (let i = 0; i < frames; i++) {
      const start = performance.now()
      const ioSurface = native.next(FIXTURE)
      const afterDraw = performance.now()
      const ack = new Promise((resolve) => ipcMain.once('done', (_, result) => resolve(result)))
      let release
      const lease = new Promise((resolve) => {
        release = resolve
      })
      let imported
      try {
        imported = sharedTexture.importSharedTexture({
          textureInfo: {
            codedSize: { width: 1920, height: 1080 },
            visibleRect: { x: 0, y: 0, width: 1920, height: 1080 },
            pixelFormat: 'rgba',
            colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
            timestamp: Math.round((i * 1e6) / 30),
            handle: { ioSurface },
          },
          allReferencesReleased() {
            native.release()
            release(performance.now())
          },
        })
      } catch (err) {
        native.release()
        throw err
      }
      try {
        await sharedTexture.sendSharedTexture(
          { frame: win.webContents.mainFrame, importedSharedTexture: imported },
          i,
          ROUTE,
          MODE === 'check',
        )
      } finally {
        imported.release()
      }
      const seen = await ack
      const end = await lease
      if (seen.index !== i || seen.timestamp !== Math.round((i * 1e6) / 30) || seen.error)
        throw Error(JSON.stringify(seen))
      console.log(
        JSON.stringify({ i, route: ROUTE, drawMs: afterDraw - start, releaseMs: end - start, seen }),
      )
    }
    native.close()
    if (TRACE) {
      await win.webContents.executeJavaScript("performance.mark('frames-end'); true")
      await contentTracing.stopRecording(TRACE)
    }
    app.exit(0)
  })
  .catch((e) => {
    console.error(e)
    app.exit(1)
  })
