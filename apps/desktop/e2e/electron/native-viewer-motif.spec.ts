import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import type { MotifBakeSnapshot, MotifFrameRange } from '../../src/shared/motifs/baking'
import { hashCacheKey } from '../../src/shared/motifs/cacheKey'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, interiorTolerance, setRefusal, textCanvasSwitches } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const canvas = { width: 640, height: 480, fpsNum: 25, fpsDen: 1 }
const us = (frame: number) => frame * 1_000_000 / canvas.fpsNum

async function project(page: Page) {
  await waitForHook(page, 'nativeVideoScreen')
  await waitForHook(page, 'addMotifLayer')
  await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false, playback_resolution: 'full' } })
  await newProject(page, { parentFolder: tmpDir('stored-view-'), name: 'Harbour', canvas })
}

async function waitForLayer(page: Page, layerId: string) {
  await page.waitForFunction(id => {
    const api = window.__weftcutTest!
    const project = api.projectStoreSummary()
    return api.previewResourceProbe() && project?.compositions[project.root_id].tracks.some(t => t.layers.some(l => l.id === id))
  }, layerId, { timeout })
}

async function bake(page: Page, layerId: string, expectedFrames: number) {
  await waitForLayer(page, layerId)
  const result = await page.evaluate(args => window.__weftcutTest!.prebakeLayerAndWait(args),
    { layerId, expectedFrames, timeoutMs: timeout })
  await page.evaluate(async layerId => {
    const api = window.__weftcutTest!
    api.clearMotifCacheKey((await api.cacheKeyForLayer(layerId))!)
  }, layerId)
  return result.hashDir
}

function seek(page: Page, frame: number) {
  return page.evaluate(at => window.__weftcutTest!.transportSeekUs(at), us(frame))
}

async function shown(page: Page, frame: number, divisor = 1, previous?: string) {
  const handle = await page.waitForFunction(({ at, width, previous }) => {
    const api = window.__weftcutTest!
    const s = api.nativeVideoScreen!()
    const p = s?.picture
    if (s?.owner === 'engine' && p && !s.tick?.playing && s.tick?.outcome === 'exact'
      && p.id === s.submitted?.id && p.revision !== previous && p.width === width
      && Number(p.positionUs) === at && api.previewResourceProbe()?.positionUs === at) return p
  }, { at: us(frame), width: canvas.width / divisor, previous }, { timeout })
  const picture = (await handle.jsonValue())!
  expect(picture.delivery).toBe(expectedDelivery(mode))
  return picture
}

function pixi(page: Page) {
  return page.waitForFunction(() => {
    const s = window.__weftcutTest!.nativeVideoScreen!()
    return s?.owner === 'pixi' && s.reason === 'refused'
  }, undefined, { timeout })
}

async function pixels(page: Page, frame: number) {
  const capture = await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())
  expect(capture.positionUs).toBe(us(frame))
  const png = PNG.sync.read(Buffer.from(capture.pngBase64, 'base64'))
  expect([png.width, png.height]).toEqual([canvas.width, canvas.height])
  return png.data.map((v, i, bytes) => i % 4 === 3 ? v : Math.round(v * bytes[i - i % 4 + 3] / 255))
}

function difference(a: Uint8Array, b: Uint8Array) {
  let maximum = 0
  for (let i = 0; i < a.length; i++) maximum = Math.max(maximum, Math.abs(a[i] - b[i]))
  return maximum
}

function journal(app: ElectronApplication) {
  return app.evaluate(({ app }) => {
    const inspect = app as unknown as { nativeVideoInspection(): string }
    return JSON.parse(inspect.nativeVideoInspection()).events as {
      kind: string, worker?: string, revision: string, reason?: { refused?: { absent?: { key: string, layer: string, ranges: MotifFrameRange[] } } }
    }[]
  })
}

async function offscreenTitle(page: Page) {
  await project(page)
  const trackId = await invokeCmd<string>(page, 'add_track')
  const title = await invokeCmd<string>(page, 'add_text_layer', {
    trackId, tStartUs: us(100), durationUs: us(50), content: 'Surf',
  })
  await waitForLayer(page, title)
  // Past the Motif, so even an idle preview cannot prewarm it before the refusal.
  await seek(page, 110)
  const previous = (await shown(page, 110)).revision
  return { title, previous }
}

function countdown(page: Page) {
  return page.evaluate(() => window.__weftcutTest!.addMotifLayer({
    motifId: 'countdown', durationUs: 2_000_000, props: { seconds: 2 },
  }))
}

async function refusedFrames(app: ElectronApplication, layer: string, start: number, end: number) {
  await expect.poll(async () => (await journal(app)).findLast(e => e.kind === 'refused')?.reason?.refused?.absent,
    { timeout }).toMatchObject({ layer, ranges: [{ start, end }] })
}

test('automatic preparation of a trimmed countdown hands off with both hidden ends absent @serial', async () => {
  test.setTimeout(8 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    const { previous } = await offscreenTitle(page)
    // Keep intermediate, untrimmed revisions from requesting their own frames.
    await setRefusal(page, true)
    const layerId = await countdown(page)
    const start = 10, end = 35
    await invokeCmd(page, 'trim_layer', { layerId, edge: 'in', newTUs: us(start) })
    await invokeCmd(page, 'trim_layer', { layerId, edge: 'out', newTUs: us(end) })
    await setRefusal(page, false)
    await refusedFrames(app, layerId, start, end)
    const revision = (await journal(app)).findLast(e => e.kind === 'refused')!.revision
    const key = await page.evaluate(id => window.__weftcutTest!.cacheKeyForLayer(id), layerId)
    const dir = join(await invokeCmd<string>(page, 'workspace_dir'), 'Cache', 'raster', hashCacheKey(key!))
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: true } })
    await expect.poll(async () => (await invokeCmd<MotifBakeSnapshot>(page, 'motif_bake_snapshot')).statuses[key!],
      { timeout }).toMatchObject({ phase: 'ready', done: end - start, total: end - start })
    expect((await shown(page, 110, 1, previous)).revision).toBe(revision)
    const files = (await readdir(dir)).filter(name => name.endsWith('.wfrm'))
    expect(files.sort()).toEqual(Array.from({ length: end - start }, (_, i) => `${start + i}.wfrm`).sort())
    await seek(page, start)
    await shown(page, start)
    expect((await pixels(page, start)).some(v => v > 0)).toBe(true)
  } finally { await app.close() }
})

test('the last stored frame takes over from Pixi and a title edit reuses the displayed Motif @serial', async () => {
  test.setTimeout(8 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    const { title, previous } = await offscreenTitle(page)
    const layerId = await countdown(page)
    await refusedFrames(app, layerId, 0, 50)
    const refusal = (await journal(app)).findLast(e => e.kind === 'refused')!
    const dir = await bake(page, layerId, 50)
    const first = await shown(page, 110, 1, previous)
    expect(first.revision).toBe(refusal.revision)
    await seek(page, 12)
    const before = await shown(page, 12)
    const image = await pixels(page, 12)
    expect(image.some(v => v > 0)).toBe(true)
    const worker = (await journal(app)).findLast(e => e.kind === 'Planned')!.worker
    expect(worker).toBeDefined()
    // A fresh read of the paused frame must now fail. Only the worker's
    // resident picture can survive the edit with the same pixels.
    const file = join(dir, '12.wfrm')
    await rename(file, file + '.held')
    try {
      await invokeCmd(page, 'update_layer_params', { layerId: title, patch: { kind: 'Text', content: 'Foam' } })
      await shown(page, 12, 1, before.revision)
      expect((await journal(app)).findLast(e => e.kind === 'Planned')!.worker).toBe(worker)
      expect(difference(image, await pixels(page, 12))).toBe(0)
    } finally { await rename(file + '.held', file) }
  } finally { await app.close() }
})

type Sample = [rootFrame: number, contentFrame: number]

async function compare(page: Page, layerId: string, samples: Sample[], divisor = 1) {
  await seek(page, samples[0][0])
  await shown(page, samples[0][0], divisor)
  await setRefusal(page, true)
  await pixi(page)
  const references: { frame: number, target: number, image: Uint8Array }[] = []
  for (const [frame, target] of samples) {
    await seek(page, frame)
    await page.waitForFunction(({ layerId, at, target, divisor }) => {
      const api = window.__weftcutTest!
      const perf = api.compositorPerfSnapshot()
      const row = perf?.motifs?.find(m => m.layerId === layerId)
      return api.nativeVideoScreen!()?.owner === 'pixi' && api.previewResourceProbe()?.positionUs === at
        && perf?.motifReader?.scaleDiv === divisor && row?.targetFrame === target
        && row.shownFrame === target && row.boundFrame === target
    }, { layerId, at: us(frame), target, divisor }, { timeout })
    const image = await pixels(page, frame)
    expect(image.some(v => v > 0), 'visible Motif at ' + frame).toBe(true)
    references.push({ frame, target, image })
  }
  expect(references.some(r => difference(r.image, references[0].image) > interiorTolerance), 'animation advances').toBe(true)
  await setRefusal(page, false)
  for (const { frame, target, image } of references) {
    await seek(page, frame)
    await shown(page, frame, divisor)
    expect.soft(difference(image, await pixels(page, frame)), `root ${frame} content ${target} divisor ${divisor}`)
      .toBeLessThanOrEqual(interiorTolerance)
  }
}

test('the viewer bakes an unseen Motif with pre-bake off and draws the same frames as Pixi @serial', async () => {
  test.setTimeout(8 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    const { previous } = await offscreenTitle(page)
    const layerId = await countdown(page)
    await refusedFrames(app, layerId, 0, 50)
    const revision = (await journal(app)).findLast(e => e.kind === 'refused')!.revision
    expect((await shown(page, 110, 1, previous)).revision).toBe(revision)
    await compare(page, layerId, [[0, 0], [27, 27], [49, 49]])
  } finally { await app.close() }
})

test('the viewer bakes two unseen Motifs one after the other and then takes over @serial', async () => {
  test.setTimeout(8 * timeout)
  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
  try {
    const { previous } = await offscreenTitle(page)
    // Both layers reach the viewer in one revision: a refusal names one content.
    await setRefusal(page, true)
    const first = await countdown(page)
    const second = await page.evaluate(() => window.__weftcutTest!.addMotifLayer({
      motifId: 'countdown', durationUs: 1_000_000, props: { seconds: 1 },
    }))
    await setRefusal(page, false)
    const { revision } = await shown(page, 110, 1, previous)
    const asked = (await journal(app)).filter(e => e.kind === 'refused' && e.revision === revision)
      .flatMap(e => e.reason?.refused?.absent?.layer ?? [])
    expect(new Set(asked)).toEqual(new Set([first, second]))
    await compare(page, second, [[0, 0], [12, 12], [24, 24]])
  } finally { await app.close() }
})

function retime(page: Page, id: string, num: number, den: number) {
  return invokeCmd(page, 'retime_layers', { layerIds: [id], target: { kind: 'Rate', value: { num, den } } })
}

for (const scenario of ['seek', 'window', 'group', 'hold', 'fill', 'transition']) {
  test(`baked Motif matches the displayed Pixi frames through ${scenario} @serial`, async () => {
    test.setTimeout(16 * timeout)
    const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches })
    try {
      await project(page)
      const layerId = await page.evaluate(scenario => {
        const api = window.__weftcutTest!
        if (scenario === 'hold') return api.addMotifLayer({ motifId: 'lower-third', durationUs: 2_000_000,
          props: { title: 'Tide', subtitle: 'West beach' } })
        if (scenario === 'fill') return api.addMotifLayer({ motifId: 'text-fx', durationUs: 2_000_000,
          props: { effect: 'color-shift', text: 'Horizon', color: '#4466ff', color2: '#ff8844' } })
        return api.addMotifLayer({ motifId: 'countdown', durationUs: 2_000_000, props: { seconds: 2 } })
      }, scenario)
      function place(patch: object) {
        return invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'Motif', ...patch } })
      }
      const trim = (id: string) => invokeCmd(page, 'trim_layer', { layerId: id, edge: 'in', newTUs: us(10) })
      if (scenario === 'fill' || scenario === 'hold') {
        await place({ x: 320, y: 240, scale_x: 0.5, scale_y: 0.5 })
        if (scenario === 'fill') {
          await trim(layerId)
          await retime(page, layerId, 2, 1)
        }
        await bake(page, layerId, 20)
        await compare(page, layerId, scenario === 'fill' ? [[10, 0], [18, 8], [29, 19]] : [[4, 4], [19, 19], [42, 19]])
        return
      }
      await place({ x: 320, y: 240 })
      await bake(page, layerId, 50)
      if (scenario === 'window') {
        await trim(layerId)
        await retime(page, layerId, 5, 4)
        await compare(page, layerId, [[10, 10], [17, 18], [38, 45]])
      } else if (scenario === 'group') {
        const group = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [layerId] })
        await trim(group.layer_id)
        await retime(page, group.layer_id, 1, 2)
        await compare(page, layerId, [[10, 10], [25, 17], [88, 49]])
      } else if (scenario === 'transition') {
        await place({ x: 244, y: 288, anchor_x: 0.25, anchor_y: 0.625, scale_x: 0.75, scale_y: 0.75,
          rotation_deg: 17, opacity: 0.75 })
        const effectId = await invokeCmd<string>(page, 'add_effect', { layerId, kind: 'brightness' })
        await invokeCmd(page, 'update_effect', { layerId, effectId, patch: { params: { amount: { mode: 'Static', value: -35 } } } })
        const trackId = await page.evaluate(id => {
          const s = window.__weftcutTest!.projectStoreSummary()!
          return s.compositions[s.root_id].tracks.find(t => t.layers.some(l => l.id === id))!.id
        }, layerId)
        const toLayerId = await invokeCmd<string>(page, 'add_color_layer', {
          trackId, tStartUs: us(50), durationUs: us(25), color: { r: 31, g: 79, b: 163, a: 255 },
        })
        await invokeCmd(page, 'add_transition', { fromLayerId: layerId, toLayerId, durationUs: us(20), kind: 'Crossfade' })
        await compare(page, layerId, [[14, 14], [40, 40]])
      } else {
        await compare(page, layerId, [[0, 0], [27, 27], [49, 49], [1, 1]])
        for (const [playback_resolution, divisor] of [['half', 2], ['quarter', 4]] as const) {
          await invokeCmd(page, 'app_settings_set', { patch: { playback_resolution } })
          await compare(page, layerId, [[14, 14], [37, 37]], divisor)
        }
      }
    } finally { await app.close() }
  })
}
