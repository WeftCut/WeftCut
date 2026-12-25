import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, interiorTolerance, refusedEffect, textCanvasSwitches, waitForPixi, waitForProject } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const canvas = { width: 320, height: 240, fpsNum: 30, fpsDen: 1 }
type Scene = { name: string, layerId: string, time: number, pts: number }

async function author(page: Page, parentFolder: string) {
  await newProject(page, { parentFolder, name: 'Grades', canvas })
  const path = join(parentFolder, 'ochre.mp4')
  execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=c=0xc98b48:size=320x240:rate=30:duration=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
    '-threads', '1', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', path])
  const mediaId = await invokeCmd<string>(page, 'import_media', { path })
  const scenes: Scene[] = []
  let start = 0
  async function place(name: string) {
    const trackId = await invokeCmd<string>(page, 'add_track')
    const tStartUs = start
    start += 3_000_000
    const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs })
    scenes.push({ name, layerId, time: tStartUs + 500_000, pts: 500_000 })
    return { layerId, tStartUs }
  }
  async function grade(layerId: string, kind: string, value: number | [number, number]) {
    const effectId = await invokeCmd<string>(page, 'add_effect', { layerId, kind })
    const track = typeof value === 'number' ? { mode: 'Static', value } : {
      mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' },
      value: value.map((value, i) => ({
        id: randomUUID(), t_us: i * 2_000_000, value, segment: { kind: 'Linear' }, continuity: 'Broken',
        in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' },
      })),
    }
    await invokeCmd(page, 'update_effect', { layerId, effectId, patch: { params: { [kind === 'blur' ? 'strength' : 'amount']: track } } })
  }
  await place('plate')
  for (const [kind, value] of [['brightness', -35], ['contrast', -50], ['saturation', -80], ['highlights', -70]] as const) {
    await grade((await place(kind)).layerId, kind, value)
  }
  const chain = await place('brightness then contrast')
  await grade(chain.layerId, 'brightness', 60)
  await grade(chain.layerId, 'contrast', -60)
  const animated = await place('early')
  await grade(animated.layerId, 'brightness', [-70, 30])
  scenes.push({ name: 'late', layerId: animated.layerId, time: animated.tStartUs + 1_500_000, pts: 1_500_000 })
  for (const [name, kind, value] of [['title', 'brightness', -75], ['blurred title', 'blur', 4]] as const) {
    const { tStartUs } = await place(name)
    const trackId = await invokeCmd<string>(page, 'add_track')
    const title = await invokeCmd<string>(page, 'add_text_layer', {
      trackId, tStartUs, durationUs: 2_000_000, content: 'Harbour',
    })
    await invokeCmd(page, 'update_layer_params', { layerId: title, patch: {
      kind: 'Text', font_size_px: 44, box_w: 280, box_h: 100, align: 'Left', valign: 'Top',
      x: 20, y: 70, anchor_x: 0, anchor_y: 0,
    } })
    await grade(title, kind, value)
  }
  const nested = await place('group')
  const group = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [nested.layerId] })
  await grade(group.layer_id, 'saturation', -100)
  const cropped = await place('crop')
  await invokeCmd(page, 'update_layer_params', { layerId: cropped.layerId, patch: {
    kind: 'VideoClip', crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  } })
  await grade(cropped.layerId, 'contrast', -75)
  for (const strength of [2, 8]) await grade((await place('blur ' + strength)).layerId, 'blur', strength)
  const mixed = await place('blur between grades')
  await grade(mixed.layerId, 'brightness', 60)
  await grade(mixed.layerId, 'blur', 6)
  await grade(mixed.layerId, 'contrast', -60)
  const variable = await place('early blur')
  await grade(variable.layerId, 'blur', [1, 11])
  scenes.push({ name: 'late blur', layerId: variable.layerId, time: variable.tStartUs + 1_500_000, pts: 1_500_000 })
  const child = await place('blurred group')
  const parent = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [child.layerId] })
  await grade(parent.layer_id, 'blur', 5)
  for (const [name, x] of [['soft edge', 160], ['crossing edge', 76]] as const) {
    const { layerId } = await place(name)
    await invokeCmd(page, 'update_layer_params', { layerId, patch: {
      kind: 'VideoClip', x, y: 120, scale_x: 0.5, scale_y: 0.5,
    } })
    await grade(layerId, 'blur', 8)
  }
  const cut = await place('crop after blur')
  await invokeCmd(page, 'update_layer_params', { layerId: cut.layerId, patch: {
    kind: 'VideoClip', crop: { x: 0.0125, y: 0.025, w: 0.75, h: 0.75 },
  } })
  await grade(cut.layerId, 'blur', 8)
  await invokeCmd(page, 'project_save')
  const projectId = await page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
  return { scenes, projectId }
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
    return s?.owner === 'engine' && s.tick?.outcome === 'exact' && s.picture && s.submitted?.id === s.picture.id
      && Number(s.picture.positionUs) === scene.time
  }, { scene, engine }, { timeout })
  const result = await page.evaluate(id => window.__weftcutTest!.capturePreviewFrame(id), scene.layerId)
  expect(result.positionUs).toBe(scene.time)
  if (engine) {
    expect(result.clip).toBeNull()
    const screen = await page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!)
    expect(screen.owner).toBe('engine')
    expect(screen.picture?.delivery).toBe(expectedDelivery(mode))
  } else expect(result.clip).toMatchObject({ isSoftware: true, boundFramePtsUs: scene.pts, boundFrameKind: 'nv12' })
  const png = PNG.sync.read(Buffer.from(result.pngBase64, 'base64'))
  expect([png.width, png.height]).toEqual([canvas.width, canvas.height])
  expect(png.data.some((v, i) => i % 4 === 3 && v > 0), scene.name).toBe(true)
  return png.data.map((v, i, bytes) => i % 4 === 3 ? v : Math.round(v * bytes[i - i % 4 + 3] / 255))
}

function difference(a: Uint8Array, b: Uint8Array) {
  let max = 0
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]))
  return max
}

test('layer effects match Pixi and an unsupported effect returns the viewer to Pixi by name @serial', async () => {
  test.setTimeout(1_800_000)
  const env = { WEFTCUT_FORCE_HW_LANE: 'software' }
  const parentFolder = tmpDir('viewer-effects-')
  const reference = await launchApp({ chromiumSwitches: textCanvasSwitches, env: { ...env, WEFTCUT_NATIVE_VIDEO: '' } })
  const frames = new Map<Scene, Uint8Array>()
  let projectId: string
  try {
    const project = await author(reference.page, parentFolder)
    projectId = project.projectId
    const byName = new Map<string, Uint8Array>()
    for (const scene of project.scenes) {
      const frame = await capture(reference.page, scene, false)
      frames.set(scene, frame)
      byName.set(scene.name, frame)
      if (scene.name !== 'plate') expect(difference(frame, byName.get('plate')!), scene.name).toBeGreaterThan(interiorTolerance)
    }
    expect(difference(byName.get('early')!, byName.get('late')!)).toBeGreaterThan(interiorTolerance)
    expect(byName.get('crop')![3]).toBe(0)
    for (const [a, b] of [['blur 2', 'blur 8'], ['early blur', 'late blur'], ['brightness then contrast', 'blur between grades']] as const) {
      expect(difference(byName.get(a)!, byName.get(b)!), b).toBeGreaterThan(interiorTolerance)
    }
    const alpha = (name: string, x: number, y: number) => byName.get(name)![(y * canvas.width + x) * 4 + 3]
    expect(alpha('soft edge', 79, 120)).toBeGreaterThan(interiorTolerance)
    expect(alpha('soft edge', 63, 120)).toBe(0)
    expect(alpha('crossing edge', 0, 120)).toBeGreaterThan(alpha('blur 8', 0, 120))
    expect(alpha('crop after blur', 3, 120)).toBe(0)
    expect(alpha('crop after blur', 4, 120)).toBe(alpha('blur 8', 4, 120))
    await invokeCmd(reference.page, 'project_close')
  } finally { await reference.app.close() }

  const { app, page } = await launchApp({ chromiumSwitches: textCanvasSwitches, env })
  try {
    await waitForHook(page, 'nativeVideoScreen')
    await newProject(page, { parentFolder, name: 'Empty', canvas })
    await invokeCmd(page, 'project_open', { path: join(parentFolder, 'Grades') })
    await waitForProject(page, projectId, timeout)
    for (const [scene, expected] of frames) {
      const actual = await capture(page, scene, true)
      expect.soft(difference(actual, expected), scene.name).toBeLessThanOrEqual(interiorTolerance)
    }
    const { layerId } = [...frames.keys()].at(-1)!
    await invokeCmd(page, 'add_effect', { layerId, kind: refusedEffect })
    await waitForPixi(page, layerId, 'refused', timeout)
    const { events } = JSON.parse(await app.evaluate(({ app }) =>
      (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())) as {
      events: { kind: string, reason?: { refused?: { other?: string } } }[]
    }
    const reason = events.findLast(e => e.kind === 'refused')?.reason?.refused?.other
    expect(reason).toContain(refusedEffect)
    expect(reason).toContain(layerId)
  } finally { await app.close() }
})
