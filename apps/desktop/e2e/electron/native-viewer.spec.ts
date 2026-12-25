import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import type { PictureIdentity, Screen, Tick } from '../../src/shared/nativeViewer'
import { forceCloseApp, importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, refusedEffect, waitForProject } from './helpers/nativeViewer'
import { alive } from './helpers/standIn'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const start = 500_000
const first = 1_000_000
const second = 1_500_000
type Held = PictureIdentity & { pixels: number[][] }
type Snapshot = {
  delivery: PictureIdentity['delivery']
  events: { kind: string, body?: {
    scope: Pick<PictureIdentity, 'view' | 'revision'>
    publication: Pick<PictureIdentity, 'epoch' | 'positionUs'>
    selections: { ptsUs: string }[]
  } }[]
  pids: number[]
  preview: unknown
  buffers: unknown
  reservedMiB: number
}

async function snapshot(app: ElectronApplication): Promise<Snapshot> {
  return JSON.parse(await app.evaluate(({ app }) =>
    (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection()))
}

async function capturedPixel(page: Page, x: number, y: number) {
  const png = await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())
  const frame = PNG.sync.read(Buffer.from(png.pngBase64, 'base64'))
  const at = (frame.width * y + x) * 4
  return [...frame.data.subarray(at, at + 4)]
}

async function seek(page: Page, position: number) {
  await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), position)
  await expect.poll(() => page.evaluate(() => window.__weftcutTest!.getPlayheadUs()), { timeout }).toBe(position)
}

async function place(page: Page) {
  const parentFolder = tmpDir('weftcut-viewer-')
  const mediaAbsPath = join(parentFolder, 'pattern.mp4')
  copyFileSync(resolve(import.meta.dirname, '../../fixtures/media/tiny.mp4'), mediaAbsPath)
  const name = 'Viewer'
  await newProject(page, { parentFolder, name, canvas: { width: 320, height: 240, fpsNum: 30, fpsDen: 1 } })
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath, tStartUs: start })
  await seek(page, first)
  return { layerId, path: join(parentFolder, name) }
}

async function held(app: ElectronApplication, page: Page, position: number, after?: Held) {
  const handle = await page.waitForFunction(({ position, after }) => {
    const screen = window.__weftcutTest!.nativeVideoScreen!()
    if (screen?.owner !== 'engine') return null
    const tick = window.__weftcutTest!.nativeVideoPicture!([[70, 50], [20, 200], [110, 200]])
    if (tick?.outcome !== 'exact' || tick.tickUs !== String(position)) return null
    const p = tick.picture
    if (!p || p.id !== screen.picture?.id || p.positionUs !== String(position) || !tick.pixels.every(pixel => pixel[3] === 255)) return null
    if (after && p.view === after.view && BigInt(p.revision) <= BigInt(after.revision)) return null
    return { ...p, pixels: tick.pixels }
  }, { position, after }, { timeout })
  const picture = (await handle.jsonValue())!
  await handle.dispose()
  const shown = await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())
  expect(shown.positionUs).toBe(position)
  expect(shown.clip).toBeNull()
  const frame = PNG.sync.read(Buffer.from(shown.pngBase64, 'base64'))
  for (const [i, [x, y]] of [[70, 50], [20, 200], [110, 200]].entries()) {
    const at = (frame.width * y + x) * 4
    expect([...frame.data.subarray(at, at + 4)]).toEqual(picture.pixels[i])
  }
  const { delivery, events } = await snapshot(app)
  expect(delivery).toBe(expectedDelivery(mode))
  expect(picture.delivery).toBe(expectedDelivery(mode))
  expect(BigInt(picture.epoch)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'Picture', body: expect.objectContaining({
      scope: expect.objectContaining({ view: picture.view, revision: picture.revision }),
      publication: expect.objectContaining({ epoch: picture.epoch, positionUs: picture.positionUs }),
      selections: [expect.objectContaining({ ptsUs: String(position - start) })],
    }),
  }))
  return picture
}

async function withoutBlankFrame(page: Page, change: () => Promise<Held>) {
  const monitor = await page.evaluateHandle(() => {
    let empty = false
    let frame: number
    function sample() {
      const screen = window.__weftcutTest!.nativeVideoScreen!()
      if (screen?.owner !== 'engine' || !screen.picture) empty = true
      frame = requestAnimationFrame(sample)
    }
    sample()
    return () => { cancelAnimationFrame(frame); return empty }
  })
  try {
    return await change()
  } finally {
    const empty = await monitor.evaluate(stop => stop())
    await monitor.dispose()
    expect(empty, 'the page went empty before replacement').toBe(false)
  }
}

async function samplePreview(page: Page, flipped: boolean) {
  await waitForHook(page, 'weftcutSampleComposite')
  await page.waitForFunction(() => !!window.__weftcutTest!.previewResourceProbe())
  const sample = () => page.evaluate(async () => {
    const { r, g, b, a } = await window.__weftcutTest!.weftcutSampleComposite(70, 50)
    return [r, g, b, a]
  })
  await expect.poll(async () => {
    const [r, g, b] = await sample()
    return flipped ? r > g && r > b : g > r && b > r
  }, { timeout }).toBe(true)
  return sample()
}

async function flip(page: Page, layerId: string) {
  await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_h: true } })
}

async function baseline() {
  const { app, page } = await launchApp({ env: { WEFTCUT_NATIVE_VIDEO: '' } })
  try {
    const { layerId } = await place(page)
    expect(await page.evaluate(() => 'nativeVideoPicture' in window.__weftcutTest! || '__weftcutClock' in window)).toBe(false)
    expect(await app.evaluate(({ app }) => 'nativeVideoInspection' in app)).toBe(false)
    await seek(page, second)
    const original = await samplePreview(page, false)
    await flip(page, layerId)
    return { original, flipped: await samplePreview(page, true) }
  } finally { await app.close() }
}

test('the canvas follows selection through seeks, edits, undo, capture, reload and replacement', async () => {
  test.setTimeout(420_000)
  const off = await baseline()
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'nativeVideoPicture')
    const { preview, buffers, reservedMiB } = await snapshot(app)
    const { path, layerId } = await place(page)
    const beforeCapture = await held(app, page, first)
    const other = await page.evaluate(us => window.__weftcutTest!.nativeVideoCaptureAt!(us), second)
    expect(other.positionUs).toBe(second)
    expect(other.clip?.boundFramePtsUs).toBe(second - start)
    const a = await held(app, page, first, beforeCapture)
    expect(a.view).toBe(beforeCapture.view)
    expect(BigInt(a.epoch)).toBeGreaterThan(BigInt(beforeCapture.epoch))
    expect(a.pixels).toEqual(beforeCapture.pixels)
    const count = await page.evaluate(() => window.__weftcutTest!.previewResourceProbe()!.ownerCompositeCount)
    const b = await withoutBlankFrame(page, async () => {
      await seek(page, second)
      return held(app, page, second)
    })
    expect(BigInt(b.epoch)).toBe(BigInt(a.epoch) + 1n)
    expect(BigInt(b.id)).toBeGreaterThan(BigInt(a.id))
    // The moving strip in tiny.mp4 crosses from orange to green here
    // while the next sample moves towards cyan.
    expect(a.pixels[1][0]).toBeGreaterThan(a.pixels[1][1])
    expect(b.pixels[1][0]).toBeLessThan(b.pixels[1][1])
    expect(b.pixels[2][2]).toBeGreaterThan(a.pixels[2][2])
    expect(b.pixels[0][1]).toBeGreaterThan(b.pixels[0][0])
    const displayed = await samplePreview(page, false)
    expect(displayed).toEqual(b.pixels[0])
    expect(displayed.slice(0, 3).every((v, i) => Math.abs(v - off.original[i]) <= 3)).toBe(true)
    const flipped = await withoutBlankFrame(page, async () => {
      await flip(page, layerId)
      return held(app, page, second, b)
    })
    expect(BigInt(flipped.epoch)).toBeGreaterThan(BigInt(b.epoch))
    expect(flipped.view).toBe(b.view)
    expect(flipped.pixels[0][0]).toBeGreaterThan(flipped.pixels[0][1])
    const reflected = await samplePreview(page, true)
    expect(reflected).toEqual(flipped.pixels[0])
    expect(reflected.slice(0, 3).every((v, i) => Math.abs(v - off.flipped[i]) <= 3)).toBe(true)
    await invokeCmd(page, 'project_undo')
    const undone = await held(app, page, second, flipped)
    expect(undone.pixels).toEqual(b.pixels)
    expect(await page.evaluate(() => window.__weftcutTest!.previewResourceProbe()!.ownerCompositeCount)).toBe(count)
    await flip(page, layerId)
    await held(app, page, second, undone)
    await invokeCmd(page, 'project_save')
    await seek(page, start)
    await held(app, page, start)
    await seek(page, second)
    const old = await held(app, page, second)
    const previous = (await snapshot(app)).pids
    const projectId = await page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
    await page.reload()
    await waitForHook(page, 'nativeVideoPicture')
    // Root installs the hooks before App subscribes and seeds its project mirror.
    await waitForProject(page, projectId, timeout)
    await expect.poll(() => previous.filter(alive), { timeout }).toEqual([])
    await seek(page, second)
    const reloaded = await held(app, page, second, old)
    expect(BigInt(reloaded.epoch)).toBeGreaterThan(BigInt(old.epoch))
    expect(reloaded.view).not.toBe(old.view)
    expect(reloaded.pixels).toEqual(flipped.pixels)
    const replacing = (await snapshot(app)).pids
    await invokeCmd(page, 'project_open', { path })
    await waitForProject(page, projectId, timeout)
    await seek(page, second)
    expect((await held(app, page, second, reloaded)).view).not.toBe(reloaded.view)
    await expect.poll(() => replacing.filter(alive), { timeout }).toEqual([])
    await invokeCmd(page, 'project_close')
    await expect.poll(async () => {
      const state = await snapshot(app)
      const held = await page.evaluate(() => window.__weftcutTest!.nativeVideoPicture!([]))
      return { held, alive: state.pids.filter(alive), preview: state.preview, buffers: state.buffers, reservedMiB: state.reservedMiB }
    }, { timeout }).toEqual({ held: null, alive: [], preview, buffers, reservedMiB })
    expect((await snapshot(app)).events.filter(e => e.kind === 'Failure' || e.kind === 'failed')).toEqual([])
    await invokeCmd(page, 'project_open', { path })
    await waitForProject(page, projectId, timeout)
    await seek(page, first)
    await held(app, page, first)
    const { pids, delivery } = await snapshot(app)
    expect(pids.some(alive)).toBe(true)
    await app.close()
    await expect.poll(() => pids.filter(alive), { timeout }).toEqual([])
    console.log(`Native viewer ${delivery} passed pixels, identity, edit, play, Pixi, reload, replacement, budgets and quit`)
  } finally { await app.close() }
})

test('killing main with a held picture leaves no viewer worker', async () => {
  test.setTimeout(240_000)
  const { app, page } = await launchApp()
  try {
    await place(page)
    await held(app, page, first)
    const { pids, delivery } = await snapshot(app)
    expect(pids.some(alive)).toBe(true)
    const main = await app.evaluate(() => process.pid)
    const pause = new Int32Array(new SharedArrayBuffer(4))
    process.kill(main, 'SIGKILL')
    // Keep Playwright's own process-tree cleanup behind the witness.
    const deadline = Date.now() + timeout
    while (pids.some(alive) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 100)
    expect(pids.filter(alive)).toEqual([])
    console.log(`Native viewer ${delivery} passed main-process kill`)
  } finally {
    forceCloseApp(app)
    await app.close().catch(() => {})
  }
})

test('each transport break advances once and every playing tick borrows only a due picture', async () => {
  test.setTimeout(240_000)
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'nativeVideoTicks')
    await place(page)
    await invokeCmd(page, 'add_color_layer', {
      tStartUs: 3_000_000, durationUs: 12_000_000, color: { r: 255, g: 0, b: 255, a: 128 },
    })
    await seek(page, 4_000_000)
    await page.waitForFunction(() => {
      const api = window.__weftcutTest!
      const tick = api.nativeVideoPicture!([[70, 50]])
      return api.nativeVideoScreen!()?.owner === 'engine' && tick?.outcome === 'exact'
        && tick.tickUs === '4000000' && tick.pixels[0][3] === 128
    }, undefined, { timeout })
    const pixel = await page.evaluate(() => window.__weftcutTest!.nativeVideoPicture!([[70, 50]]))
    expect((await snapshot(app)).delivery).toBe(expectedDelivery(mode))
    expect(pixel?.picture?.delivery).toBe(expectedDelivery(mode))
    expect(pixel?.pixels).toEqual([[255, 0, 255, 128]])

    const shown = await capturedPixel(page, 70, 50)
    expect(shown[3]).toBe(pixel!.pixels[0][3])
    const record = await page.evaluate(async () => {
      const api = window.__weftcutTest!
      const ticks: Tick[] = []
      const screens: Screen[] = []
      const stop = api.nativeVideoTicks!(tick => { ticks.push(tick); screens.push(api.nativeVideoScreen!()!) })
      const cuts: number[] = []
      async function command(run: (previous: Tick) => void, done: (tick: Tick) => boolean) {
        const before = ticks.at(-1)!
        cuts.push(ticks.length)
        run(before)
        while (ticks.length === cuts.at(-1) || !done(ticks.at(-1)!)) await new Promise(requestAnimationFrame)
      }
      const live = (t: Tick) => t.playing && (t.outcome === 'exact' || t.outcome === 'late')
      await new Promise(requestAnimationFrame)
      while (!ticks.length) await new Promise(requestAnimationFrame)
      await command(() => api.transportPlay(), t => live(t) && Number(t.tickUs) > 4_000_000)
      await command(t => api.transportSeekUs(Math.round((Math.round(Number(t.tickUs) * 30 / 1e6) + 2) * 1e6 / 30)), live)
      await command(() => api.transportSeekUs(4_000_000), live)
      await command(() => api.transportPause(), t => !t.playing && t.outcome === 'exact')
      await command(() => api.transportSeekUs(3_500_000), t => t.tickUs === '3500000' && t.outcome === 'exact')
      stop()
      return { ticks, cuts, screens }
    })
    let epoch = BigInt(record.ticks[0].epoch)
    let selected: PictureIdentity | null = null
    for (const [i, t] of record.ticks.entries()) {
      if (record.cuts.includes(i)) epoch++
      expect(BigInt(t.epoch), 'epoch at tick ' + i).toBe(epoch)
      const screen = record.screens[i]
      expect(screen.owner).toBe('engine')
      expect(screen.ownerCompositeCount).toBe(record.screens[0].ownerCompositeCount)
      expect(screen.picture).toEqual(t.picture)
      const p = t.picture
      if (t.outcome === 'hold') {
        expect(p).toEqual(selected)
        expect(p?.epoch).not.toBe(t.epoch)
        continue
      }
      if (!p) throw Error('lost selection across a break')
      expect(p.epoch).toBe(t.epoch)
      expect(BigInt(p.positionUs)).toBeLessThanOrEqual(BigInt(t.tickUs))
      expect(t.outcome).toBe(p.positionUs === t.tickUs ? 'exact' : 'late')
      if (selected?.epoch === p.epoch) expect(BigInt(p.positionUs)).toBeGreaterThanOrEqual(BigInt(selected.positionUs))
      selected = p
    }
    await page.evaluate(() => window.__weftcutTest!.transportPlay())
    await page.waitForFunction(() => {
      const s = window.__weftcutTest!.nativeVideoScreen!()
      return s?.owner === 'engine' && s.tick?.playing && s.tick.outcome !== 'hold'
    }, undefined, { timeout })
    const color = await page.evaluate(() => {
      const p = window.__weftcutTest!.projectStoreSummary()!
      return p.compositions[p.root_id].tracks.flatMap(t => t.layers).find(l => l.params.kind === 'Color')!.id
    })
    const before = await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!)
    await invokeCmd(page, 'add_effect', { layerId: color, kind: refusedEffect })
    await page.waitForFunction(count => {
      const api = window.__weftcutTest!
      const s = api.nativeVideoScreen!()
      const probe = api.previewResourceProbe()
      return s?.owner === 'pixi' && s.reason === 'refused' && s.ownerCompositeCount > count && probe?.playing
    }, before.ownerCompositeCount, { timeout })
    const at = await page.evaluate(() => window.__weftcutTest!.previewResourceProbe()!.positionUs)
    await page.waitForFunction(at => {
      const api = window.__weftcutTest!
      const probe = api.previewResourceProbe()!
      return api.nativeVideoScreen!()?.owner === 'pixi' && probe.playing && probe.positionUs > at
    }, at, { timeout })
    // The refused effect is neutral at its default. Compare the same translucent fill
    // through the same backend's PNG readback under both owners.
    expect(await capturedPixel(page, 70, 50)).toEqual(shown)
    await invokeCmd(page, 'project_undo')
    await page.waitForFunction(revision => {
      const s = window.__weftcutTest!.nativeVideoScreen!()
      return s?.owner === 'engine' && s.tick?.playing && s.picture && BigInt(s.picture.revision) > BigInt(revision)
    }, before.picture!.revision, { timeout })
  } finally { await app.close() }
})
