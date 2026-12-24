import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, interiorTolerance } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const canvas = { width: 320, height: 240, fpsNum: 30, fpsDen: 1 }
const angle = 17
type Scene = { name: string, layerId: string, time: number, pts: number }

async function author(page: Page, parentFolder: string) {
  await newProject(page, { parentFolder, name: 'Pictures', canvas })
  const scenes: Scene[] = []
  let start = 0
  async function place(name: string, mediaId: string, pts = 500_000) {
    const trackId = await invokeCmd<string>(page, 'add_track')
    const tStartUs = start
    start += 3_000_000
    const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs })
    scenes.push({ name, layerId, time: tStartUs + pts, pts })
    return { layerId, trackId, tStartUs }
  }

  const media: string[] = []
  for (const [matrix, primaries, transfer] of [
    ['bt709', 'bt709', 'bt709'], ['smpte170m', 'smpte170m', 'smpte170m'], ['bt2020nc', 'bt2020', 'bt2020-10'],
  ]) {
    for (const range of ['tv', 'pc']) {
      const name = matrix + '-' + range
      const path = join(parentFolder, name + '.mp4')
      execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=320x240:rate=30:duration=2', '-vf', 'scale=in_range=tv:out_range=' + range,
        '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-threads', '1', '-colorspace', matrix,
        '-color_primaries', primaries, '-color_trc', transfer, '-color_range', range,
        '-x264-params', `colorprim=${primaries}:transfer=${transfer}:colormatrix=${matrix}`, path])
      const id = await invokeCmd<string>(page, 'import_media', { path })
      media.push(id)
      await place(name, id)
    }
  }
  for (const [name, patch, pts] of [
    ['down', { scale_x: 0.5, scale_y: 0.5 }], ['up', { scale_x: 2, scale_y: 2 }],
    ['rotation', { rotation_deg: angle }], ['opacity', { opacity: 0.5 }],
    ['fade in', { fade_in_us: 1_000_000 }], ['fade out', { fade_out_us: 1_000_000 }, 1_500_000],
  ] as const) {
    const { layerId } = await place(name, media[0], pts)
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', ...patch } })
  }
  for (const [kind, direction] of [['Crossfade'], ['Wipe', 'right'], ['Slide', 'up']]) {
    const { layerId, trackId, tStartUs } = await place(kind, media[0], 1_500_000)
    const toLayerId = await invokeCmd<string>(page, 'add_color_layer', {
      trackId, tStartUs: tStartUs + 2_000_000, durationUs: 1_000_000, color: { r: 31, g: 79, b: 163, a: 255 },
    })
    await invokeCmd(page, 'add_transition', { fromLayerId: layerId, toLayerId, durationUs: 1_000_000, kind, direction })
  }
  const { layerId } = await place('keyframed Group', media[0])
  const group = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [layerId] })
  const value = [0.25, 0.75].map((value, i) => ({
    id: randomUUID(), t_us: i * 1_000_000, value, segment: { kind: 'Linear' }, continuity: 'Broken',
    in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' },
  }))
  await invokeCmd(page, 'update_layer_param_track', { layerId: group.layer_id, paramKey: 'opacity',
    track: { mode: 'Keyframed', value, extrapolate: { before: 'Hold', after: 'Hold' } } })
  await invokeCmd(page, 'project_save')
  return scenes
}

async function capture(page: Page, scene: Scene, engine: boolean) {
  await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), scene.time)
  await page.waitForFunction(({ scene, engine }) => {
    const api = window.__weftcutTest!
    if (api.previewResourceProbe()?.positionUs !== scene.time) return false
    if (!engine) {
      const clip = api.activeClipProbe(scene.layerId)
      return clip?.spriteBound && clip.boundFramePtsUs === scene.pts
    }
    const s = api.nativeVideoScreen!()
    return s?.owner === 'engine' && s.tick?.outcome === 'exact' && Number(s.picture?.positionUs) === scene.time
  }, { scene, engine }, { timeout })
  const result = await page.evaluate(id => window.__weftcutTest!.capturePreviewFrame(id), scene.layerId)
  expect(result.positionUs).toBe(scene.time)
  if (engine) {
    expect(result.clip).toBeNull()
    expect(await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()?.owner)).toBe('engine')
  } else {
    expect(result.clip).toMatchObject({ isSoftware: true, boundFramePtsUs: scene.pts, boundFrameKind: 'nv12' })
  }
  const frame = PNG.sync.read(Buffer.from(result.pngBase64, 'base64'))
  expect([frame.width, frame.height]).toEqual([canvas.width, canvas.height])
  expect(frame.data.some((v, i) => i % 4 === 3 && v > 0), scene.name).toBe(true)
  return frame
}

// A pixel square projects onto either rotated axis with this half-width.
// Only squares intersecting the transformed quad boundary get edge tolerance.
function onEdge(x: number, y: number) {
  const theta = angle * Math.PI / 180
  const c = Math.cos(theta), s = Math.sin(theta)
  const dx = x + 0.5 - canvas.width / 2, dy = y + 0.5 - canvas.height / 2
  const u = Math.abs(dx * c + dy * s) - canvas.width / 2
  const v = Math.abs(dy * c - dx * s) - canvas.height / 2
  return Math.abs(Math.max(u, v)) <= (c + s) / 2
}

function compare(name: string, a: PNG, b: PNG) {
  const interior = [0, 0, 0, 0], edge = [0, 0, 0, 0]
  for (let i = 0; i < a.data.length; i += 4) {
    const maxima = name === 'rotation' && onEdge(i / 4 % a.width, Math.floor(i / 4 / a.width)) ? edge : interior
    for (let ch = 0; ch < 4; ch++) {
      const code = (p: PNG) => ch === 3 ? p.data[i + ch] : Math.round(p.data[i + ch] * p.data[i + 3] / 255)
      maxima[ch] = Math.max(maxima[ch], Math.abs(code(a) - code(b)))
    }
  }
  console.log(name, { interior, edge })
  expect.soft(Math.max(...interior), name + ' RGBA ' + interior).toBeLessThanOrEqual(interiorTolerance)
  expect.soft(Math.max(...edge), name + ' rotated edge RGBA ' + edge).toBeLessThanOrEqual(interiorTolerance + Math.ceil(255 / 4))
}

test('software decode of one saved project agrees across the entire captured RGBA frame @serial', async () => {
  test.setTimeout(1_800_000)
  const env = { WEFTCUT_FORCE_HW_LANE: 'software' }
  const parent = tmpDir('viewer-scenes-')
  const reference = await launchApp({ env: { ...env, WEFTCUT_NATIVE_VIDEO: '' } })
  const frames = new Map<Scene, PNG>()
  try {
    const scenes = await author(reference.page, parent)
    expect(await reference.page.evaluate(() => 'nativeVideoScreen' in window.__weftcutTest!)).toBe(false)
    for (const scene of scenes) frames.set(scene, await capture(reference.page, scene, false))
    await invokeCmd(reference.page, 'project_close')
  } finally { await reference.app.close() }

  const { app, page } = await launchApp({ env })
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await newProject(page, { parentFolder: parent, name: 'Empty', canvas })
    await invokeCmd(page, 'project_open', { path: join(parent, 'Pictures') })
    await page.waitForFunction(id => {
      const api = window.__weftcutTest!
      const p = api.projectStoreSummary()
      return p && p.compositions[p.root_id].tracks.some(t => t.layers.some(l => l.id === id)) && !!api.previewResourceProbe()
    }, [...frames.keys()][0].layerId, { timeout })
    for (const [scene, expected] of frames) {
      const actual = await capture(page, scene, true)
      const picture = await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!.picture!)
      const { events, delivery } = JSON.parse(await app.evaluate(({ app }) =>
        (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())) as {
        delivery: string
        events: { kind: string, scope?: { view: string, revision: string }, lanes?: string[] }[]
      }
      expect(delivery).toBe(expectedDelivery(mode))
      expect(picture.delivery).toBe(expectedDelivery(mode))
      expect(events, scene.name).toContainEqual(expect.objectContaining({
        kind: 'Picture', body: expect.objectContaining({
          scope: expect.objectContaining({ view: picture.view, revision: picture.revision }),
          publication: expect.objectContaining({ epoch: picture.epoch, positionUs: String(scene.time) }),
          selections: [expect.objectContaining({ ptsUs: String(scene.pts) })],
        }),
      }))
      const lanes = events.findLast(e => e.kind === 'Planned' && e.scope?.view === picture.view
        && e.scope.revision === picture.revision)?.lanes
      expect(new Set(lanes)).toEqual(new Set(['sw']))
      compare(scene.name, expected, actual)
    }
  } finally { await app.close() }
})

test('H.264 and MPEG-2 share one picture with independently selected decoders @serial', async () => {
  test.setTimeout(420_000)
  async function render(viewer: string, software: boolean) {
    const { app, page } = await launchApp({ env: { WEFTCUT_NATIVE_VIDEO: viewer,
      WEFTCUT_FORCE_HW_LANE: software ? 'software' : '' } })
    try {
      await waitForHook(page, 'nativeVideoScreen')
      const parentFolder = tmpDir('viewer-mixed-')
      await newProject(page, { parentFolder, name: 'Pair', canvas })
      async function place(file: string, name: string, x: number) {
        const path = join(parentFolder, name)
        copyFileSync(resolve(import.meta.dirname, '../..', file), path)
        const mediaId = await invokeCmd<string>(page, 'import_media', { path })
        const trackId = await invokeCmd<string>(page, 'add_track')
        const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs: 0 })
        await invokeCmd(page, 'update_layer_params', { layerId, patch: {
          kind: 'VideoClip', x, y: 120, scale_x: 0.5, scale_y: 0.5,
        } })
        return layerId
      }
      const h264 = await place('fixtures/media/tiny.mp4', 'left.mp4', 80)
      const mpeg2 = await place('native/media/tests/fixtures/tiny_mpeg2.mpg', 'right.mpg', 240)
      const time = 1_000_000
      const frame = await capture(page, { name: 'pair', layerId: h264, time, pts: time }, true)
      const sample = (x: number) => {
        const offset = (85 * canvas.width + x) * 4
        return [...frame.data.subarray(offset, offset + 4)]
      }
      const [left, right] = [sample(35), sample(195)]
      expect(left[3]).toBe(255)
      expect(right[3]).toBe(255)
      expect(left[2]).toBeGreaterThan(left[0])
      expect(right[1]).toBeGreaterThan(right[2])
      const picture = await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!.picture!)
      const { events, delivery } = JSON.parse(await app.evaluate(({ app }) =>
        (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())) as {
        delivery: string
        events: { kind: string, scope?: { view: string, revision: string }, delivery?: string,
          clips?: { layerId: string, lane: string }[] }[]
      }
      const plan = events.findLast(e => e.kind === 'Planned' && e.scope?.view === picture.view
        && e.scope.revision === picture.revision)
      expect(delivery).toBe(expectedDelivery(viewer))
      expect(plan?.delivery).toBe(expectedDelivery(viewer))
      expect(picture.delivery).toBe(expectedDelivery(viewer))
      const lanes = new Map(plan?.clips?.map(c => [c.layerId, c.lane]))
      expect(lanes.get(mpeg2)).toBe('sw')
      if (software || process.platform === 'win32') expect(lanes.get(h264)).toBe(software || delivery !== 'shared-d3d11' ? 'sw' : 'd3d11va')
      else expect(['sw', 'videotoolbox', 'nvdec', 'vaapi']).toContain(lanes.get(h264))
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'Picture', body: expect.objectContaining({
          scope: plan!.scope,
          publication: expect.objectContaining({ epoch: picture.epoch, positionUs: String(time) }),
          selections: [expect.anything(), expect.anything()],
        }),
      }))
      return frame
    } finally { await app.close() }
  }
  const reference = await render('copy', true)
  if (mode === 'viewer') compare('software viewer', reference, await render('viewer', true))
  compare('pair', reference, await render(mode!, false))
})

test('playback resolution replaces the paused and playing picture on the serving worker @serial', async () => {
  test.setTimeout(6 * timeout)
  const { app, page } = await launchApp()
  const set = (playback_resolution: 'full' | 'half' | 'quarter') =>
    invokeCmd(page, 'app_settings_set', { patch: { playback_resolution } })
  const time = 1_000_000
  const right = 124, bottom = 92
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await set('full')
    await newProject(page, { parentFolder: tmpDir('viewer-scale-'), name: 'Edges', canvas })
    for (const [width, height, r, b] of [[canvas.width, canvas.height, 0, 255], [right, bottom, 255, 0]]) {
      const trackId = await invokeCmd<string>(page, 'add_track')
      await invokeCmd(page, 'add_color_layer', {
        trackId, tStartUs: 0, durationUs: 60_000_000, width, height, color: { r, g: 0, b, a: 255 },
      })
    }
    await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), time)
    async function shown(divisor: number, playing = false) {
      const width = canvas.width / divisor, height = canvas.height / divisor
      const handle = await page.waitForFunction(({ width, height, time, playing }) => {
        const api = window.__weftcutTest!
        const s = api.nativeVideoScreen!()
        if (s?.owner !== 'engine' || s.tick?.playing !== playing || s.submitted?.width !== width
          || s.submitted.height !== height || s.submitted.id !== s.picture?.id) return
        if (!playing && (s.tick.outcome !== 'exact' || Number(s.picture.positionUs) !== time)) return
        const sample = api.nativeVideoPicture!([[0, 0], [width - 1, height - 1]])
        if (sample && sample.pixels[0][0] > sample.pixels[0][2] && sample.pixels[1][2] > sample.pixels[1][0]) return s
      }, { width, height, time, playing }, { timeout })
      const s = (await handle.jsonValue())!
      expect(s.picture!.delivery).toBe(expectedDelivery(mode))
      console.log('submitted', s.picture, { playing })
      return s
    }
    async function read() {
      const result = await page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())
      expect(result.positionUs).toBe(time)
      const png = PNG.sync.read(Buffer.from(result.pngBase64, 'base64'))
      expect([png.width, png.height]).toEqual([canvas.width, canvas.height])
      return png
    }
    const initial = await shown(1)
    const full = await read()
    const { view, revision } = initial.picture!
    const revisions = [revision]
    function check(s: typeof initial) {
      expect(s).toMatchObject({
        reports: initial.reports, waits: initial.waits, yields: initial.yields,
        ownerCompositeCount: initial.ownerCompositeCount,
      })
      expect(s.giveBacks).toEqual(initial.giveBacks)
      revisions.push(String(BigInt(revisions.at(-1)!) + 1n))
      expect(s.picture).toMatchObject({ view, revision: revisions.at(-1) })
    }
    for (const [setting, divisor] of [['half', 2], ['quarter', 4]] as const) {
      await set(setting)
      check(await shown(divisor))
      const scaled = await read()
      let difference = 0
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        if ((Math.abs(x + .5 - right) < divisor && y < bottom + divisor)
          || (Math.abs(y + .5 - bottom) < divisor && x < right + divisor)) continue
        const i = (y * canvas.width + x) * 4
        const channel = x < right && y < bottom ? 0 : 2
        difference = Math.max(difference, 255 - full.data[i + channel], 255 - full.data[i + 3])
        for (let c = i; c < i + 4; c++) difference = Math.max(difference, Math.abs(full.data[c] - scaled.data[c]))
      }
      expect(difference).toBeLessThanOrEqual(interiorTolerance)
    }
    await page.evaluate(() => window.__weftcutTest!.transportPlay())
    await shown(4, true)
    await set('full')
    check(await shown(1, true))
    const { events } = JSON.parse(await app.evaluate(({ app }) =>
      (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection('playback'))) as {
        events: { kind: string, worker?: string, revision?: string, scope?: { view: string, revision: string } }[]
      }
    const start = events.findLastIndex(e => e.kind === 'Planned' && e.scope?.view === view && e.scope.revision === revision)
    expect(start).toBeGreaterThanOrEqual(0)
    const changes = events.slice(start + 1)
    expect(changes.some(e => e.kind === 'spawned' || e.kind === 'parked')).toBe(false)
    expect(changes.filter(e => e.kind === 'staged').map(e => e.revision)).toEqual(revisions.slice(1))
    const plans = changes.filter(e => e.kind === 'Planned')
    expect(events[start].worker).toBeDefined()
    expect(plans.map(e => [e.worker, e.scope?.revision])).toEqual(revisions.slice(1).map(r => [events[start].worker, r]))
    console.log('serving worker', events[start].worker, { view, revisions })
  } finally { await app.close() }
})
