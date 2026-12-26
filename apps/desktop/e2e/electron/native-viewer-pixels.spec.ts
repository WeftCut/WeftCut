import { expect, test, type Page, type ElectronApplication } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { TEXT_ANIM_US } from '../../src/shared/textAnimation'
import { PERFORMANCE_BUDGET_FIELDS } from '../../src/shared/performance-budgets'
import { PERFORMANCE_FIELDS } from '../../src/shared/performance-settings'
import type { Degradation } from '../../src/main/playback/worker'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, interiorTolerance, textCanvasSwitches } from './helpers/nativeViewer'
import { compareHdrRamp, type HdrRamp } from './helpers/nativeViewerHdr'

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
  for (const [matrix, primaries, transfer, format = 'yuv420p'] of [
    ['bt709', 'bt709', 'bt709'], ['smpte170m', 'smpte170m', 'smpte170m'], ['bt2020nc', 'bt2020', 'bt2020-10'],
    ['bt709', 'bt709', 'bt709', 'yuv420p10le'],
  ]) {
    for (const range of ['tv', 'pc']) {
      const name = [matrix, range, format].join('-')
      const path = join(parentFolder, name + '.mp4')
      execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=320x240:rate=30:duration=2', '-vf', 'scale=in_range=tv:out_range=' + range,
        '-pix_fmt', format, '-c:v', 'libx264', '-threads', '1', '-colorspace', matrix,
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
  async function title(tStartUs: number, content: string, patch: object) {
    const trackId = await invokeCmd<string>(page, 'add_track')
    const layerId = await invokeCmd<string>(page, 'add_text_layer', { trackId, tStartUs, durationUs: 2_000_000, content })
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'Text', font_size_px: 17, ...patch } })
    return layerId
  }
  for (const [name, box] of [
    ['auto', {}], ['wrapped', { box_w: 80.25 }], ['fixed', { box_w: 86.25, box_h: 60.75 }],
  ] as const) {
    const { tStartUs } = await place('titles ' + name, media[0])
    for (const [i, align] of ['Left', 'Center', 'Right'].entries()) {
      for (const [j, valign] of ['Top', 'Middle', 'Bottom'].entries()) {
        await title(tStartUs, name === 'wrapped' ? 'Moon shore' : 'Foam\n星', {
          ...box, align, valign, x: 53.19 + 106 * i, y: 40.21 + 80 * j, anchor_x: 0.47, anchor_y: 0.52,
          outline_width: 1.25, shadow: { color: { r: 5, g: 15, b: 45, a: 165 }, offset_x: 2, offset_y: 1, blur: 1 },
        })
      }
    }
  }
  const nested = await place('nested title', media[0])
  const caption = await title(nested.tStartUs, 'Silver tide over the dunes', {
    font_size_px: 54, box_w: 146, box_h: 52, x: 160.23, y: 112.19, align: 'Right', valign: 'Bottom',
  })
  await invokeCmd(page, 'groups_create', { layerIds: [caption] })
  for (const pts of [TEXT_ANIM_US / 2, 500_000, 2_000_000 - TEXT_ANIM_US / 2]) {
    await place('clean plate', media[0], pts)
  }
  for (const [name, patch, pts] of [
    ['rotation', { rotation_deg: 17 }], ['scale', {}], ['travel', {}],
    ...['FadeIn', 'SlideUp', 'SlideDown'].map(intro => [intro, { intro }, TEXT_ANIM_US / 2] as const),
    ...['FadeOut', 'SlideUp', 'SlideDown'].map(outro => [outro, { outro }, 2_000_000 - TEXT_ANIM_US / 2] as const),
  ] as const) {
    const { tStartUs } = await place('filtered title ' + name, media[0], pts)
    const layerId = await title(tStartUs, ' Moon ', {
      x: 40.0625, y: 100.0625, anchor_x: 0, anchor_y: 0, font_size_px: 32, ...patch,
    })
    if (name === 'scale') for (const paramKey of ['scale_x', 'scale_y']) {
      await invokeCmd(page, 'update_layer_param_track', { layerId, paramKey, track: { mode: 'Static', value: 2 } })
    }
    if (name === 'travel') await invokeCmd(page, 'update_layer_param_track', { layerId, paramKey: 'x',
      track: { mode: 'Keyframed', value: value.map((key, i) => ({ ...key, id: randomUUID(), value: 20.0625 + 60 * i })),
        extrapolate: { before: 'Hold', after: 'Hold' } } })
  }
  await invokeCmd(page, 'project_save')
  return scenes
}

async function captureFrame(page: Page, scene: Scene, engine: boolean) {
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
  }
  return result
}

async function capture(page: Page, scene: Scene, engine: boolean) {
  const result = await captureFrame(page, scene, engine)
  if (!engine) expect(result.clip).toMatchObject({ isSoftware: true, boundFramePtsUs: scene.pts, boundFrameKind: 'nv12' })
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

function compare(name: string, a: PNG, b: PNG, plate?: PNG) {
  const interior = [0, 0, 0, 0], edge = [0, 0, 0, 0]
  // Include the bilinear footprint beside each glyph, keeping the rest
  // of the video at the interior tolerance.
  const ink = new Set<number>()
  if (plate) for (let i = 0; i < a.data.length; i += 4) {
    if (a.data.subarray(i, i + 4).equals(plate.data.subarray(i, i + 4))) continue
    for (const dy of [-a.width, 0, a.width]) for (const dx of [-1, 0, 1]) ink.add(i + 4 * (dx + dy))
  }
  for (let i = 0; i < a.data.length; i += 4) {
    const rotated = name === 'rotation' && onEdge(i / 4 % a.width, Math.floor(i / 4 / a.width))
    const maxima = rotated || ink.has(i) ? edge : interior
    for (let ch = 0; ch < 4; ch++) {
      const code = (p: PNG) => ch === 3 ? p.data[i + ch] : Math.round(p.data[i + ch] * p.data[i + 3] / 255)
      maxima[ch] = Math.max(maxima[ch], Math.abs(code(a) - code(b)))
    }
  }
  console.log(name, { interior, edge })
  expect.soft(Math.max(...interior), name + ' RGBA ' + interior).toBeLessThanOrEqual(interiorTolerance)
  expect.soft(Math.max(...edge), name + ' rotated edge RGBA ' + edge).toBeLessThanOrEqual(interiorTolerance + Math.ceil(255 / 4))
}

async function waitForScene(page: Page, layerId: string) {
  await page.waitForFunction(id => {
    const api = window.__weftcutTest!
    const p = api.projectStoreSummary()
    return p && p.compositions[p.root_id].tracks.some(t => t.layers.some(l => l.id === id)) && !!api.previewResourceProbe()
  }, layerId, { timeout })
}

async function expectSoftwarePicture(app: ElectronApplication, page: Page, scene: Scene) {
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
  return delivery
}

test('software decode of one saved project agrees across the entire captured RGBA frame @serial', async () => {
  test.setTimeout(1_800_000)
  const env = { WEFTCUT_FORCE_HW_LANE: 'software' }
  const parent = tmpDir('viewer-scenes-')
  const reference = await launchApp({ chromiumSwitches: textCanvasSwitches, env: { ...env, WEFTCUT_NATIVE_VIDEO: '' } })
  const frames = new Map<Scene, PNG>()
  const plates = new Map<number, PNG>()
  try {
    const scenes = await author(reference.page, parent)
    expect(await reference.page.evaluate(() => 'nativeVideoScreen' in window.__weftcutTest!)).toBe(false)
    for (const scene of scenes) frames.set(scene, await capture(reference.page, scene, false))
    for (const [scene, frame] of frames) if (scene.name === 'clean plate') plates.set(scene.pts, frame)
    for (const [scene, frame] of frames) {
      if (!scene.name.includes('title')) continue
      const plate = plates.get(scene.pts)!
      const cells = scene.name.startsWith('titles ') ? 3 : 1
      for (let y = 0; y < cells; y++) for (let x = 0; x < cells; x++) {
        expect(frame.data.some((v, i) => Math.floor((i >> 2) % frame.width * cells / frame.width) === x
          && Math.floor((i >> 2) * cells / (frame.width * frame.height)) === y
          && Math.abs(v - plate.data[i]) > interiorTolerance), scene.name + ' ' + x + ',' + y).toBe(true)
      }
    }
    await invokeCmd(reference.page, 'project_close')
  } finally { await reference.app.close() }

  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches, env })
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await newProject(page, { parentFolder: parent, name: 'Empty', canvas })
    await invokeCmd(page, 'project_open', { path: join(parent, 'Pictures') })
    await waitForScene(page, [...frames.keys()][0].layerId)
    for (const [scene, expected] of frames) {
      const actual = await capture(page, scene, true)
      await expectSoftwarePicture(app, page, scene)
      compare(scene.name, expected, actual, scene.name.startsWith('filtered title ') ? plates.get(scene.pts) : undefined)
    }
  } finally { await app.close() }
})

test('PQ and HLG match WebCodecs on browser frames or the f64 operator on native planes @serial', async () => {
  test.setTimeout(600_000)
  const parentFolder = tmpDir('viewer-hdr-')
  const fixtures = resolve(import.meta.dirname, '../../native/media/tests/fixtures')
  const ramp = JSON.parse(readFileSync(join(fixtures, 'hdr-ramp.json'), 'utf8')) as Record<string, HdrRamp>
  const size = { ...canvas, width: 192, height: 144 }
  const env = { WEFTCUT_FORCE_HW_LANE: 'software' }
  const scenes: { scene: Scene, browser: PNG | null }[] = []
  const reference = await launchApp({ env: { ...env, WEFTCUT_NATIVE_VIDEO: '' } })
  try {
    const { page } = reference
    await newProject(page, { parentFolder, name: 'Ramps', canvas: size })
    await page.evaluate(() => window.__weftcutTest!.setPreferProxies(false))
    const trackId = await invokeCmd<string>(page, 'add_track')
    for (const name of ['smpte2084', 'arib-std-b67']) {
      const path = join(parentFolder, name + '.mp4')
      copyFileSync(join(fixtures, 'tiny_' + name + '.mp4'), path)
      const mediaId = await invokeCmd<string>(page, 'import_media', { path })
      const tStartUs = scenes.length * 2_000_000
      const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs })
      const scene = { name, layerId, time: tStartUs + 500_000, pts: 500_000 }
      await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), scene.time)
      await invokeCmd(page, 'app_settings_set', { patch: { decode_engine: 'webcodecs' } })
      // Auto prefers native even on a machine that can decode Main 10 in WebCodecs.
      // Wait for the original to bind or the editor's definitive unsupported verdict.
      const verdict = await page.waitForFunction(({ time, layerId, pts }) => {
        const api = window.__weftcutTest!
        if (api.previewResourceProbe()?.positionUs !== time) return false
        if (document.querySelector('[data-testid="unsupported-clip-card"]')) return 'unsupported'
        const clip = api.activeClipProbe(layerId)
        return clip?.boundFrameSourceKey?.startsWith('webcodecs:original:') && clip.boundFramePtsUs === pts
          ? 'browser' : false
      }, scene, { timeout })
      const browser = await verdict.jsonValue() === 'browser'
      if (!browser) await invokeCmd(page, 'app_settings_set', { patch: { decode_engine: 'auto' } })
      const frame = await captureFrame(page, scene, false)
      const media = await page.evaluate(id => window.__weftcutTest!.mediaById(id), mediaId)
      expect(media?.color_transfer).toBe(name)
      expect(media?.decode_route.route).toBeTruthy()
      expect(frame.clip).toMatchObject({ mediaId, boundFramePtsUs: scene.pts,
        sourceKind: browser ? 'webcodecs' : 'sw', boundFrameKind: browser ? 'browser' : 'nv12',
        boundFrameSourceKey: expect.stringMatching(browser ? /^webcodecs:original:/ : /^ffmpeg:original:/) })
      console.log(name, { route: media!.decode_route.route, source: frame.clip!.sourceKind,
        comparison: browser ? 'Chromium canvas' : 'f64 operator' })
      scenes.push({ scene, browser: browser ? PNG.sync.read(Buffer.from(frame.pngBase64, 'base64')) : null })
    }
    await invokeCmd(page, 'project_save')
    await invokeCmd(page, 'project_close')
  } finally {
    await invokeCmd(reference.page, 'app_settings_set', { patch: { decode_engine: 'auto' } })
    await reference.app.close()
  }

  const { app, page } = await launchApp({ env })
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await newProject(page, { parentFolder, name: 'Empty', canvas: size })
    await invokeCmd(page, 'project_open', { path: join(parentFolder, 'Ramps') })
    await waitForScene(page, scenes[0].scene.layerId)
    for (const { scene, browser } of scenes) {
      const frame = await captureFrame(page, scene, true)
      const actual = PNG.sync.read(Buffer.from(frame.pngBase64, 'base64'))
      const delivery = await expectSoftwarePicture(app, page, scene)
      expect([actual.width, actual.height]).toEqual([size.width, size.height])
      const bands = ramp[scene.name]
      const { operatorDelta, browserDelta, outside, compared } = compareHdrRamp(bands, actual, browser)
      console.log(scene.name, { delivery, operatorDelta, browserDelta })
      // One output code for f32 arithmetic and half-float storage.
      expect.soft(Math.max(...operatorDelta), scene.name + ' f64 RGB ' + operatorDelta).toBeLessThanOrEqual(1)
      expect.soft([...outside], scene.name + ' canvas outside the f64 bounds').toEqual([])
      if (browser) expect.soft(compared, scene.name + ' patches compared with the canvas').toBe(bands.grey.length + bands.colour.length)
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

test('shared slot limits keep the larger source in hardware and preserve both interiors @serial', () => sharedLimits(false))
test('shared slot limits split two simultaneous layers of one file and preserve both interiors @serial', () => sharedLimits(true))

async function sharedLimits(sameFile: boolean) {
  test.setTimeout(8 * timeout)
  const parentFolder = tmpDir('viewer-bounds-')
  const inputs = sameFile ? [{ width: 1024, height: 576, x: 80, yuv: 'y=100:u=100:v=200' }] : [
    { width: 640, height: 360, x: 80, yuv: 'y=64:u=200:v=100' },
    { width: 1280, height: 720, x: 240, yuv: 'y=100:u=100:v=200' },
  ]
  const files = inputs.map(({ width, height, x, yuv }) => {
    const path = join(parentFolder, `solid-${width}.mp4`)
    execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      `color=size=${width}x${height}:rate=30:duration=2`, '-vf', 'lutyuv=' + yuv,
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-threads', '1', '-colorspace', 'bt709',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', path])
    return { width, height, x, path }
  })
  const time = 1_000_000
  if (sameFile) files.push({ ...files[0], x: 240 })
  const area = files.reduce((sum, f) => sum + f.width * f.height, 0)
  async function render(software: boolean) {
    const { app, page } = await launchApp({ env: { WEFTCUT_FORCE_HW_LANE: software ? 'software' : '' } })
    try {
      await waitForHook(page, 'nativeVideoScreen')
      const limits = (decoder_limit: number, narrow = false) => invokeCmd(page, 'app_settings_set', { patch: {
        build_quick_proxies_on_import: false, playback_resolution: 'full',
        performance_policy: { decoder_limit,
          buffer_frames: narrow ? PERFORMANCE_FIELDS.preview_gpu_pool_slots.max : null,
          gpu_buffer_mib: narrow ? PERFORMANCE_BUDGET_FIELDS.gpu_buffer_mib.min : PERFORMANCE_BUDGET_FIELDS.gpu_buffer_mib.max },
      } })
      await limits(PERFORMANCE_FIELDS.preview_gpu_sessions.max)
      await newProject(page, { parentFolder, name: software ? 'Reference' : 'Limited', canvas })
      const ids: { mediaId: string, layerId: string }[] = []
      for (const { path, width, x } of files) {
        const mediaId = sameFile && ids.length ? ids[0].mediaId : await invokeCmd<string>(page, 'import_media', { path })
        const trackId = await invokeCmd<string>(page, 'add_track')
        const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs: 0 })
        await invokeCmd(page, 'update_layer_params', { layerId, patch: {
          kind: 'VideoClip', x, y: 120, scale_x: 160 / width, scale_y: 160 / width,
        } })
        ids.push({ mediaId, layerId })
      }
      const [{ layerId }] = ids
      const [kept, moved] = sameFile ? [...ids].sort((a, b) => a.layerId < b.layerId ? -1 : 1) : [ids[1], ids[0]]
      const scene = { name: 'solids', time, pts: time, layerId }
      const frames: PNG[] = []
      let revision = '0'
      for (const step of ['full', 'sessions', 'area', 'restored'] as const) {
        if (step !== 'full') {
          await limits(step === 'sessions' ? 1 : files.length, step === 'area')
          await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_h: step !== 'area' } })
        }
        await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), time)
        await page.waitForFunction(({ revision, time, sameFile }) => {
          const api = window.__weftcutTest!
          const s = api.nativeVideoScreen!()
          if (s?.owner !== 'engine' || s.tick?.outcome !== 'exact' || !s.picture || s.picture.id !== s.submitted?.id
            || BigInt(s.picture.revision) <= BigInt(revision) || Number(s.picture.positionUs) !== time) return false
          const pixels = api.nativeVideoPicture!([[80, 120], [240, 120], [160, 0]])?.pixels
          return pixels?.length && (sameFile ? pixels[0][0] > pixels[0][2] : pixels[0][2] > pixels[0][0])
            && pixels[1][0] > pixels[1][2] && pixels[2][3] === 0
        }, { revision, time, sameFile }, { timeout })
        frames.push(await capture(page, scene, true))
        const picture = await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!.picture!)
        revision = picture.revision
        const { events, preview, delivery } = JSON.parse(await app.evaluate(({ app }) =>
          (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())) as {
          delivery: string
          preview: { sessions: { max: number }, codedPixelArea: { max: number } }
          events: { kind: string, view?: string, revision?: string, degrade?: Degradation,
            scope?: { view: string, revision: string }, clips?: { layerId: string, mediaId: string, lane: string }[] }[]
        }
        expect(delivery).toBe(expectedDelivery(mode))
        const current = events.filter(e => (e.scope ?? e).view === picture.view && (e.scope ?? e).revision === revision)
        const plans = current.filter(e => e.kind === 'Planned')
        const serving = current.findLast(e => e.kind === 'serving')!
        const clips = plans.at(-1)!.clips!
        const lanes = new Map(clips.map(c => [c.layerId, c.lane]))
        const shared = !software && delivery === 'shared-d3d11'
        const mixed = shared && (step === 'sessions' || step === 'area')
        console.log(step, { delivery, lanes: [...lanes], degrade: serving.degrade })
        expect(current.filter(e => ['denied', 'yielded', 'offerSkipped'].includes(e.kind))).toEqual([])
        expect(plans).toHaveLength(mixed ? 2 : 1)
        expect(clips.map(c => c.layerId).sort()).toEqual(ids.map(v => v.layerId).sort())
        expect(clips.find(c => c.layerId === kept.layerId)!.mediaId).toBe(kept.mediaId)
        expect(clips.find(c => c.layerId === moved.layerId)!.mediaId).toBe(mixed ? 'sw:' + moved.layerId : moved.mediaId)
        if (shared) {
          expect(lanes.get(kept.layerId)).toBe('d3d11va')
          expect(lanes.get(moved.layerId)).toBe(mixed ? 'sw' : 'd3d11va')
        } else {
          expect([...lanes.values()]).not.toContain('d3d11va')
          if (software) expect([...lanes.values()]).toEqual(['sw', 'sw'])
        }
        if (mixed) {
          expect(serving.degrade).toEqual({ bounds: [step], asked: { sessions: files.length, area },
            limits: { sessions: preview.sessions.max, area: preview.codedPixelArea.max }, layerIds: [moved.layerId] })
          expect(plans[0].clips!.map(c => c.lane)).toEqual(['d3d11va', 'd3d11va'])
        } else expect(current.some(e => e.degrade)).toBe(false)
        if (software) break
      }
      return frames
    } finally { await app.close() }
  }
  const [reference] = await render(true)
  const [full, sessions, areaLimited, restored] = await render(false)
  compare('session bound against software', reference, sessions)
  compare('area bound against software', reference, areaLimited)
  compare('session bound against full', full, sessions)
  compare('area bound against full', full, areaLimited)
  compare('restored', full, restored)
}
