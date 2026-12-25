import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { viewerIpc, type Screen, type TextAnswer } from '../../src/shared/nativeViewer'
import { refusedEffect, textCanvasSwitches } from './helpers/nativeViewer'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const canvas = { width: 320, height: 240, fpsNum: 30, fpsDen: 1 }

async function shown(page: Page, previous?: Screen, sameRevision = false) {
  const handle = await page.waitForFunction(({ old, sameRevision }) => {
    const s = window.__weftcutTest!.nativeVideoScreen!()
    const p = s?.picture
    if (!s || s.owner !== 'engine' || s.tick?.playing || s.tick?.outcome !== 'exact'
      || !p || p.id !== s.submitted?.id || Number(p.positionUs) !== 0) return
    if (old && (old.id === p.id || (old.revision === p.revision) !== sameRevision)) return
    return s
  }, { old: previous?.picture, sameRevision }, { timeout })
  const screen = (await handle.jsonValue())!
  if (previous) {
    expect(screen.picture!.view).toBe(previous.picture!.view)
    expect(screen.giveBacks).toEqual(previous.giveBacks)
    expect(screen.ownerCompositeCount).toBe(previous.ownerCompositeCount)
    expect(screen.yields).toBe(previous.yields)
  }
  return screen
}

type Traffic = { kind: string, id?: string, key?: string, size?: number, width?: number, height?: number }
type Journal = { traffic: Traffic[], pixels?: number[], nativeVideoInspection(): string }

async function watch(app: ElectronApplication) {
  await app.evaluate(({ app, BrowserWindow }, channel) => {
    const target = app as unknown as Journal
    target.traffic = []
    for (const w of BrowserWindow.getAllWindows()) w.webContents.ipc.on(channel, (_, answer: TextAnswer) => {
      if (answer.kind === 'description') {
        const p = answer.picture
        target.traffic.push({ kind: answer.kind, id: answer.id, key: p?.key, width: p?.width, height: p?.height })
      } else if (answer.kind === 'pixels') {
        target.traffic.push({ kind: answer.kind, id: answer.id, size: answer.bytes.length })
        target.pixels = Array.from(answer.bytes)
      } else target.traffic.push({ kind: answer.kind })
    })
  }, viewerIpc.text)
}

function journal(app: ElectronApplication) {
  return app.evaluate(({ app }) => {
    const target = app as unknown as Journal
    const { events } = JSON.parse(target.nativeVideoInspection()) as {
      events: { kind: string, worker?: string, scope?: { view: string, revision: string } }[]
    }
    return { events, traffic: target.traffic.splice(0) }
  })
}

async function add(page: Page, content: string) {
  const trackId = await invokeCmd<string>(page, 'add_track')
  return invokeCmd<string>(page, 'add_text_layer', { trackId, content, tStartUs: 0, durationUs: 2_000_000 })
}

async function project(page: Page) {
  await waitForHook(page, 'nativeVideoScreen')
  await newProject(page, { parentFolder: tmpDir('viewer-type-'), name: 'Coast', canvas })
  const trackId = await invokeCmd<string>(page, 'add_track')
  await invokeCmd(page, 'add_color_layer', { trackId, tStartUs: 0, durationUs: 2_000_000,
    width: canvas.width, height: canvas.height, color: { r: 4, g: 8, b: 16, a: 255 } })
  await page.waitForFunction(() => window.__weftcutTest!.nativeVideoPicture!([[0, 0]])?.pixels[0]?.[2] === 16,
    undefined, { timeout })
  return shown(page)
}

test('paused title edits and a new face replace the submitted picture on one worker until an effect refuses it @serial', async () => {
  test.setTimeout(10 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    let screen = await project(page)
    await watch(app)
    const layerId = await add(page, 'Sea')
    screen = await shown(page, screen)
    const { events } = await journal(app)
    const worker = events.findLast(e => e.kind === 'Planned')!.worker
    expect(worker).toBeDefined()
    await add(page, 'Sea')
    screen = await shown(page, screen)
    expect((await journal(app)).traffic).toEqual([])
    const edit = (patch: object) => invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'Text', ...patch } })
    let last = (await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())).pngBase64
    const keys = new Set<string>()
    async function replacement(label: string, fonts = false) {
      screen = await shown(page, screen, fonts)
      const next = (await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())).pngBase64
      expect(next !== last, label).toBe(true)
      last = next
      const { events, traffic } = await journal(app)
      expect(traffic.map(t => t.kind)).toEqual([...(fonts ? ['fonts'] : []), 'description', 'pixels'])
      const { key, width, height } = traffic.at(-2)!
      expect(key).toBeTruthy()
      expect(keys.has(key!)).toBe(false)
      keys.add(key!)
      expect(traffic.at(-1)!.size).toBe(width! * height! * 4)
      const plan = events.findLast(e => e.kind === 'Planned')!
      expect(plan).toMatchObject({ worker, scope: { view: screen.picture!.view, revision: screen.picture!.revision } })
      console.log(label, worker, screen.picture, traffic.map(t => t.kind))
    }
    for (const patch of [{ content: 'Sail' }, { font_size_px: 39 }, { box_w: 80, box_h: 24 },
      { font_family: 'Cove Sans, Noto Sans SC' }]) {
      await edit(patch)
      await replacement(Object.keys(patch)[0])
    }
    // Supply a bundled face under an invented catalog alias, independently
    // of which families the machine has installed.
    const revision = await page.evaluate(async () => (await window.api.font.index()).revision)
    const data = Array.from(readFileSync(resolve(import.meta.dirname, '../../assets/fonts/LiberationSans-Regular.woff2')))
    await app.evaluate(({ BrowserWindow }, { data, revision }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        const face = { families: ['Cove Sans'], sha256: 'a'.repeat(64), weight: 400, italic: false,
          source: 'project', ttcIndex: null, size: data.length }
        window.webContents.ipc.handle('font:bytes', (_, { sha256 }) => sha256 === face.sha256 ? Uint8Array.from(data) : null)
        window.webContents.send('evt:fonts:index', { revision: revision + 1, complete: true, faces: [face] })
      }
    }, { data, revision })
    await replacement('catalog', true)
    await edit({ rotation_deg: 8, opacity: 0.8, intro: 'SlideUp' })
    screen = await shown(page, screen)
    expect((await journal(app)).traffic).toEqual([])
    await invokeCmd(page, 'add_effect', { layerId, kind: refusedEffect })
    await page.waitForFunction(() => {
      const s = window.__weftcutTest!.nativeVideoScreen!()
      return s?.owner === 'pixi' && s.reason === 'refused'
    }, undefined, { timeout })
    const baseline = (await journal(app)).events.filter(e => e.kind === 'refused').length
    await edit({ content: 'Reef' })
    await expect.poll(async () => {
      const { events } = await app.evaluate(({ app }) => JSON.parse((app as unknown as Journal).nativeVideoInspection()))
      return events.filter((e: { kind: string }) => e.kind === 'refused').length
    }, { timeout }).toBe(baseline + 1)
    expect((await journal(app)).traffic.map(t => t.kind)).toEqual(['description'])
  } finally { await app.close() }
})

test('the pixels supplied to main equal the TextSprite canvas before texture upload @serial', async () => {
  test.setTimeout(10 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    let screen = await project(page)
    const layerId = await add(page, 'Foam')
    screen = await shown(page, screen)
    await watch(app)
    for (const patch of [
      { content: 'Silver waves over sand', box_w: 140, font_size_px: 28 },
      { content: 'The sea\nat dawn', box_h: 46, font_size_px: 56, outline_width: 2 },
      { content: '月光照在海面上', box_h: null, font_size_px: 28,
        shadow: { color: { r: 120, g: 20, b: 50, a: 160 }, offset_x: 3, offset_y: 2, blur: 1 } },
      { content: '' },
    ]) {
      await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'Text', ...patch } })
      screen = await shown(page, screen)
      const { traffic } = await journal(app)
      if (!patch.content) {
        expect(traffic.map(t => t.kind)).toEqual(['description'])
        expect(traffic[0].key).toBeUndefined()
        continue
      }
      expect(traffic.map(t => t.kind)).toEqual(['description', 'pixels'])
      const pixels = await app.evaluate(({ app }) => (app as unknown as Journal).pixels!)
      const { width, height } = traffic[0]
      expect(pixels).toHaveLength(width! * height! * 4)
      expect(pixels.some((v, i) => i % 4 === 3 && v > 0)).toBe(true)
      const difference = await page.evaluate(async ({ width, height, pixels }) => {
        // Capture hands the scene back to Pixi. Read after the last fill,
        // before the canvas can be cleared by the texture pool.
        const proto = CanvasRenderingContext2D.prototype
        const fill = proto.fillText
        let at = -2
        proto.fillText = function (...args) {
          fill.apply(this, args)
          if (this.font.includes('Liberation Sans')) {
            at = this.getImageData(0, 0, width, height).data.findIndex((v, i) => v !== pixels[i])
          }
        }
        try {
          await window.__weftcutTest!.nativeVideoCaptureAt!(0)
          return at
        } finally { proto.fillText = fill }
      }, { width: width!, height: height!, pixels })
      expect(difference, patch.content + ' first differing byte').toBe(-1)
      screen = await shown(page)
      await journal(app)
    }
  } finally { await app.close() }
})
