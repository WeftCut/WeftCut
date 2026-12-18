const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { tmpdir } = require('node:os')
const root = path.resolve(process.env.INPUT || '.')
const modules = path.resolve(process.env.MODULES || 'node_modules')
const out = path.resolve(process.env.OUT || 'results')
const stages = ['raw', 'bitmap', 'snapshot', 'canvas', 'external', 'owned', 'copy', 'read', 'roundtrip']
const [mode, ...args] = process.argv.slice(2)
const file = (name) => path.join(root, name)
const profile = process.env.FRAME_PROFILE
if (!process.versions.electron) {
  const electron = require(path.join(modules, 'electron'))
  const hash = createHash('sha256')
    .update(fs.readFileSync(file('fixture.mp4')))
    .digest('hex')
  fs.mkdirSync(out, { recursive: true })
  const routes = args.length ? args : mode === 'color' ? ['color'] : stages
  if (!['color', 'time', 'trace'].includes(mode)) throw Error('Use color, time or trace')
  for (const route of routes) {
    if (![...stages, 'color'].includes(route)) throw Error(route)
    const folder = fs.mkdtempSync(path.join(tmpdir(), 'frame-probe-'))
    console.log(new Date().toISOString(), mode, route)
    const r = spawnSync(electron, [__filename, mode, route], {
      env: { ...process.env, FRAME_PROFILE: folder, INPUT_HASH: hash },
      stdio: 'inherit',
      timeout: 100000,
    })
    if (r.status !== 0) throw r.error || Error('Probe failed ' + route)
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
} else {
  const { app, BrowserWindow, contentTracing, protocol } = require('electron')
  app.setPath('userData', profile)
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'frames',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ])
  const route = args[0]
  const base = path.join(out, mode + '-' + route)
  app
    .whenReady()
    .then(async () => {
      const map = new Map([
        ['/run.mjs', path.join(__dirname, 'probe.mjs')],
        ['/media.mjs', path.join(modules, 'mediabunny/dist/bundles/mediabunny.mjs')],
        ['/fixture.mp4', file('fixture.mp4')],
        ['/chart.json', file('color_manifest.json')],
      ])
      const charts = ['601ltd', '601full', '709ltd', '709full']
      if (process.env.RETAG === '1') charts.push('601p709', '601p709srgb', '601psrgb', '709psrgb')
      for (const tag of charts) map.set('/' + tag + '.mp4', file('test_1080p_color_' + tag + '.mp4'))
      protocol.handle('frames', async (req) => {
        const { pathname } = new URL(req.url)
        if (pathname === '/')
          return new Response(
            '<body style="margin:0;background:black"><canvas width="1440" height="810"></canvas></body>',
            {
              headers: {
                'content-type': 'text/html',
                'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'",
              },
            },
          )
        if (!map.has(pathname)) return new Response('', { status: 404 })
        const data = await fs.promises.readFile(map.get(pathname))
        return new Response(data, {
          headers: {
            'content-type': pathname.endsWith('mjs') ? 'text/javascript' : 'application/octet-stream',
          },
        })
      })
      const win = new BrowserWindow({
        width: 1440,
        height: 810,
        useContentSize: true,
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
      })
      win.webContents.on('console-message', ({ level, message }) => {
        if (level === 'error') console.error(message)
      })
      await win.loadURL('frames://app/')
      win.showInactive()
      const config = {
        route,
        warmup: mode === 'trace' ? 1 : Number(process.env.WARMUP || 3),
        seconds: mode === 'trace' ? 3 : Number(process.env.SAMPLE || 15),
      }
      if (route === 'color') config.tags = charts
      if (mode === 'trace')
        await contentTracing.startRecording({
          included_categories: [
            'gpu',
            'media',
            'blink.user_timing',
            'disabled-by-default-webgpu',
            'disabled-by-default-gpu.dawn',
            'disabled-by-default-media',
          ],
          recording_mode: 'record-until-full',
          trace_buffer_size_in_kb: 131072,
        })
      const result = await win.webContents.executeJavaScript(
        'import("./run.mjs").then(m=>m.run(' + JSON.stringify(config) + '))',
      )
      if (mode === 'trace') await contentTracing.stopRecording(base + '.trace.json')
      const info = {
        platform: process.platform,
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        sha256: process.env.INPUT_HASH,
        video: app.getGPUFeatureStatus().video_decode,
        ...config,
        ...result,
      }
      fs.writeFileSync(base + '.json', JSON.stringify(info, null, 2) + '\n')
      if (route === 'color') console.log('charts', Object.keys(info.results), info.adapter)
      else console.log(route, JSON.stringify(info.raf), info.presented, info.dropped, info.adapter)
      app.exit(0)
    })
    .catch((e) => {
      console.error(e)
      app.exit(1)
    })
}
