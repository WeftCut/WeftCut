import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PictureIdentity, ReadPicture } from '../../src/shared/nativeViewer'
import { forceCloseApp, importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { alive } from './helpers/standIn'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const transport = mode === 'viewer' && process.platform === 'win32' ? 'shared-d3d11' : 'planes'
const timeout = 90_000
const start = 500_000
const first = 1_000_000
const second = 1_500_000
type Held = NonNullable<ReturnType<ReadPicture>>
type Snapshot = {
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

async function seek(page: Page, position: number) {
  await expect.poll(() => page.evaluate(us => {
    window.__weftcutTest!.transportSeekUs(us)
    return window.__weftcutTest!.getPlayheadUs()
  }, position), { timeout }).toBe(position)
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
    const p = window.__weftcutTest!.nativeVideoPicture!([[70, 50], [20, 200], [110, 200]])
    if (!p || p.positionUs !== String(position) || !p.pixels.every(pixel => pixel[3] === 255)) return null
    if (after && p.view === after.view && BigInt(p.revision) <= BigInt(after.revision)) return null
    return p
  }, { position, after }, { timeout })
  const picture = (await handle.jsonValue())!
  await handle.dispose()
  expect(picture.transport).toBe(transport)
  expect(BigInt(picture.epoch)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
  const { events } = await snapshot(app)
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
      if (!window.__weftcutTest!.nativeVideoPicture!([])) empty = true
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

async function pixi(page: Page, flipped: boolean) {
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
    expect(await page.evaluate(() => 'nativeVideoPicture' in window.__weftcutTest! || '__weftcutReadPicture' in window)).toBe(false)
    expect(await app.evaluate(({ app }) => 'nativeVideoInspection' in app)).toBe(false)
    await seek(page, second)
    const original = await pixi(page, false)
    await flip(page, layerId)
    return { original, flipped: await pixi(page, true) }
  } finally { await app.close() }
}

test('the held source frame follows seeks, edits and play while Pixi keeps drawing through reload and replacement', async () => {
  test.setTimeout(420_000)
  const off = await baseline()
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'nativeVideoPicture')
    const { preview, buffers, reservedMiB } = await snapshot(app)
    const { path, layerId } = await place(page)
    const a = await held(app, page, first)
    const b = await withoutBlankFrame(page, async () => {
      await seek(page, second)
      return held(app, page, second)
    })
    expect(BigInt(b.id)).toBeGreaterThan(BigInt(a.id))
    // The moving strip in tiny.mp4 crosses from orange to green here
    // while the next sample moves towards cyan.
    expect(a.pixels[1][0]).toBeGreaterThan(a.pixels[1][1])
    expect(b.pixels[1][0]).toBeLessThan(b.pixels[1][1])
    expect(b.pixels[2][2]).toBeGreaterThan(a.pixels[2][2])
    expect(b.pixels[0][1]).toBeGreaterThan(b.pixels[0][0])
    expect(await pixi(page, false)).toEqual(off.original)
    const flipped = await withoutBlankFrame(page, async () => {
      await flip(page, layerId)
      return held(app, page, second, b)
    })
    expect(flipped.view).toBe(b.view)
    expect(flipped.pixels[0][0]).toBeGreaterThan(flipped.pixels[0][1])
    expect(await pixi(page, true)).toEqual(off.flipped)
    await invokeCmd(page, 'project_save')
    await seek(page, start)
    const paused = await held(app, page, start)
    await page.evaluate(() => window.__weftcutTest!.transportPlay())
    const positions = await page.evaluate(async ({ paused, until }) => {
      const seen: { epoch: string, positionUs: string }[] = []
      for (;;) {
        await new Promise(requestAnimationFrame)
        const current = window.__weftcutTest!.nativeVideoPicture!([])
        if (!current || current.epoch === paused.epoch) continue
        if (current.view !== paused.view || current.revision !== paused.revision) throw Error('view changed during play')
        seen.push({ epoch: current.epoch, positionUs: current.positionUs })
        if (BigInt(current.positionUs) >= BigInt(until)
          && seen.some(p => p.epoch === current.epoch && p.positionUs !== current.positionUs)) {
          window.__weftcutTest!.transportPause()
          return seen
        }
      }
    }, { paused, until: first })
    for (const [i, p] of positions.entries()) {
      const prior = positions[i - 1]
      if (prior?.epoch === p.epoch) expect(BigInt(p.positionUs)).toBeGreaterThanOrEqual(BigInt(prior.positionUs))
    }
    await seek(page, second)
    const old = await held(app, page, second)
    const previous = (await snapshot(app)).pids
    const projectId = await page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
    await page.reload()
    await waitForHook(page, 'nativeVideoPicture')
    // Root installs the hooks before App subscribes and seeds its project mirror.
    await page.waitForFunction(id => window.__weftcutTest!.projectStoreSummary()?.project_id === id, projectId, { timeout })
    await expect.poll(() => previous.filter(alive), { timeout }).toEqual([])
    await seek(page, second)
    const reloaded = await held(app, page, second, old)
    expect(reloaded.view).not.toBe(old.view)
    expect(reloaded.pixels).toEqual(flipped.pixels)
    const replacing = (await snapshot(app)).pids
    await invokeCmd(page, 'project_open', { path })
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
    await seek(page, first)
    await held(app, page, first)
    const { pids } = await snapshot(app)
    expect(pids.some(alive)).toBe(true)
    await app.close()
    await expect.poll(() => pids.filter(alive), { timeout }).toEqual([])
    console.log(`Native viewer ${transport} passed pixels, identity, edit, play, Pixi, reload, replacement, budgets and quit`)
  } finally { await app.close() }
})

test('killing main with a held picture leaves no viewer worker', async () => {
  test.setTimeout(240_000)
  const { app, page } = await launchApp()
  try {
    await place(page)
    await held(app, page, first)
    const { pids } = await snapshot(app)
    expect(pids.some(alive)).toBe(true)
    const main = await app.evaluate(() => process.pid)
    const pause = new Int32Array(new SharedArrayBuffer(4))
    process.kill(main, 'SIGKILL')
    // Keep Playwright's own process-tree cleanup behind the witness.
    const deadline = Date.now() + timeout
    while (pids.some(alive) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 100)
    expect(pids.filter(alive)).toEqual([])
    console.log(`Native viewer ${transport} passed main-process kill`)
  } finally {
    forceCloseApp(app)
    await app.close().catch(() => {})
  }
})
