import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ClockBridge } from '../../src/shared/nativeViewer'
import { forceCloseApp, importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { alive } from './helpers/standIn'

test.skip(process.env.WEFTCUT_NATIVE_VIDEO !== '1', 'Set WEFTCUT_NATIVE_VIDEO=1 for desktop inspection')

const timeout = 90_000
const canvas = { width: 320, height: 240, fpsNum: 30, fpsDen: 1 }
const start = 500_000
type Scope = { view: string, revision: string }
type Entry =
  | { kind: 'Resolved', lane: string }
  | { kind: 'Planned', scope: Scope, delivery: string, lanes: string[] }
  | (Scope & { kind: 'preparing' | 'staged' | 'serving' | 'denied' | 'failed' | 'refused', reason?: unknown })
  | { kind: 'Settled', exit: { kind: string } }
  | { kind: 'Failure' }
  | { kind: 'Inspection', body: {
    scope: Scope, publication: { positionUs: string },
    observation: { pageObservedUs: string, mainSendUs: string, playing: boolean },
    selections: { clipIndex: number, requestedSourceUs: string, ptsUs: string }[],
  } }
interface Snapshot {
  adapterLuid: string | null
  pids: number[]
  events: Entry[]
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

async function selection(app: ElectronApplication, position: number, after?: Scope) {
  let scope: Scope | undefined
  await expect.poll(async () => {
    const { events } = await snapshot(app)
    for (const e of events) {
      if (e.kind !== 'Inspection' || Number(e.body.publication.positionUs) !== position || !e.body.selections.length) continue
      const current = e.body.scope
      if (after && (current.view !== after.view || Number(current.revision) <= Number(after.revision))) continue
      scope = current
      return {
        serving: events.some(state => state.kind === 'serving' && state.revision === current.revision && state.view === current.view),
        selections: e.body.selections,
        observation: e.body.observation,
      }
    }
    return events.slice(-3)
  }, { timeout }).toMatchObject({
    serving: true,
    observation: { pageObservedUs: expect.stringMatching(/^\d+$/), mainSendUs: expect.stringMatching(/^\d+$/), playing: false },
    selections: [{ clipIndex: 0, requestedSourceUs: String(position - start), ptsUs: String(position - start) }],
  })
  return scope!
}

async function place(page: Page) {
  const parentFolder = tmpDir('weftcut-inspection-')
  const mediaAbsPath = join(parentFolder, 'pattern.mp4')
  copyFileSync(resolve(import.meta.dirname, '../../fixtures/media/tiny.mp4'), mediaAbsPath)
  const name = 'Inspection'
  await newProject(page, { parentFolder, name, canvas })
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath, tStartUs: start })
  await seek(page, 1_000_000)
  return { layerId, path: join(parentFolder, name) }
}

test('source selection follows edits while Pixi keeps drawing through refusal, replacement, close and quit', async () => {
  test.setTimeout(360_000)
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'newProjectAndEnter')
    expect(await page.evaluate(() => {
      const clock = (window as Window & { __weftcutClock?: ClockBridge }).__weftcutClock
      return !!clock && !clock.summary && !window.__weftcutTest!.nativeVideoPicture
    })).toBe(true)
    const { preview, buffers, reservedMiB } = await snapshot(app)
    const { path, layerId } = await place(page)
    const first = await selection(app, 1_000_000)
    const { events, adapterLuid } = await snapshot(app)
    const index = events.findIndex(e => e.kind === 'Planned' && e.scope.view === first.view && e.scope.revision === first.revision)
    const resolved = events.slice(0, index).findLast(e => e.kind === 'Resolved')
    expect(resolved).toBeDefined()
    const shared = process.platform === 'win32' && !!adapterLuid
    const lane = resolved!.lane
    expect(events[index]).toMatchObject({
      delivery: shared ? 'shared-d3d11' : 'bytes',
      lanes: [!shared && lane === 'd3d11va' ? 'sw' : lane],
    })
    const position = 1_500_000
    await seek(page, position)
    const before = await selection(app, position)
    await waitForHook(page, 'weftcutSampleComposite')
    await page.waitForFunction(() => !!window.__weftcutTest!.previewResourceProbe())
    // The pattern is cyan on the left and red at the mirrored coordinate.
    const pixel = () => page.evaluate(() => window.__weftcutTest!.weftcutSampleComposite(70, 50))
    await expect.poll(async () => { const p = await pixel(); return p.g > p.r && p.b > p.r }, { timeout }).toBe(true)
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_h: true } })
    await selection(app, position, before)
    await expect.poll(async () => { const p = await pixel(); return p.r > p.g && p.r > p.b }, { timeout }).toBe(true)
    const flipped = await pixel()
    await invokeCmd(page, 'set_composition', { patch: { color_space: 'SRgb' } })
    const refusals = async () => (await snapshot(app)).events.filter(e => e.kind === 'refused'
      && JSON.stringify(e.reason).includes('expected BT.709'))
    await expect.poll(refusals, { timeout }).toHaveLength(1)
    await seek(page, 0)
    await expect.poll(async () => (await pixel()).a, { timeout }).toBe(0)
    await seek(page, position)
    await expect.poll(pixel, { timeout }).toEqual(flipped)
    await invokeCmd(page, 'set_composition', { patch: { color_space: 'Bt709' } })
    const restored = await selection(app, position, (await refusals())[0] as Scope)
    expect(await refusals()).toHaveLength(1)
    await invokeCmd(page, 'project_save')
    const previous = (await snapshot(app)).pids
    expect(previous.some(alive)).toBe(true)
    await invokeCmd(page, 'project_open', { path })
    await expect.poll(async () => (await snapshot(app)).events.some(e =>
      e.kind === 'serving' && e.view !== restored.view), { timeout }).toBe(true)
    await expect.poll(() => previous.some(alive), { timeout }).toBe(false)
    await invokeCmd(page, 'project_close')
    await expect.poll(async () => {
      const state = await snapshot(app)
      return { alive: state.pids.filter(alive), preview: state.preview, buffers: state.buffers, reservedMiB: state.reservedMiB }
    }, { timeout }).toEqual({ alive: [], preview, buffers, reservedMiB })
    const closed = await snapshot(app)
    expect(closed.events.filter(e => e.kind === 'Failure' || e.kind === 'failed')).toEqual([])
    await invokeCmd(page, 'project_open', { path })
    await expect.poll(async () => (await snapshot(app)).pids.some(alive), { timeout }).toBe(true)
    const { pids } = await snapshot(app)
    await app.close()
    await expect.poll(() => pids.filter(alive), { timeout }).toEqual([])
    console.log('Native inspection passed source mapping, edit, Pixi refusal, replacement, budget return and quit')
  } finally { await app.close() }
})

test('killing main leaves no inspection worker', async () => {
  test.setTimeout(240_000)
  const { app, page } = await launchApp()
  try {
    await place(page)
    await selection(app, 1_000_000)
    const { pids } = await snapshot(app)
    expect(pids.some(alive)).toBe(true)
    const main = await app.evaluate(() => process.pid)
    const pause = new Int32Array(new SharedArrayBuffer(4))
    process.kill(main, 'SIGKILL')
    // Hold Playwright's own close cleanup behind this check (ffmpeg-orphans).
    const deadline = Date.now() + timeout
    while (pids.some(alive) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 100)
    expect(pids.filter(alive)).toEqual([])
    console.log('Native inspection passed main-process kill')
  } finally {
    forceCloseApp(app)
    await app.close().catch(() => {})
  }
})
