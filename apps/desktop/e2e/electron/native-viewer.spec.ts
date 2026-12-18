import { test, expect, type Page } from '@playwright/test'
import { PNG } from 'pngjs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, rootSummary, tmpDir } from './helpers/driver'

test('native Viewer presents the audio transport, seeks and yields to Pixi', async () => {
  const mode = process.env.WEFTCUT_NATIVE_VIDEO ?? ''
  test.skip(!['viewer', 'copy'].includes(mode), 'Requires an opt-in native-video release worker')
  const dir = tmpDir('weftcut-e2e-viewer-')
  const mediaAbsPath = path.join(dir, 'cut.mp4')
  execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=16',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-vf', "drawbox=color=blue:t=fill:enable='gte(t,8)'",
    '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mediaAbsPath,
  ])
  const { app, page } = await launchApp({ env: { WEFTCUT_NATIVE_VIDEO: mode } })
  try {
    await invokeCmd(page, 'app_settings_set', { patch: { performance: { preview_gpu_sessions: 1 } } })
    await newProject(page, { parentFolder: dir, name: 'Cut', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath })
    const probe = () => page.evaluate(() => window.__weftcutTest!.previewResourceProbe())
    const sessions = () => page.evaluate(async () => (await window.__weftcutTest!.previewGpuBudget()).sessions.used)
    const pixel = () => page.evaluate(() => window.__weftcutTest!.weftcutSampleComposite(320, 180))
    await expect.poll(async () => (await probe())?.nativePositionUs).toBe(0)
    const paused = (await probe())!
    const opacity = (value: number) => invokeCmd(page, 'update_layer_param_track', {
      layerId, paramKey: 'opacity', track: { mode: 'Static', value },
    })
    await opacity(0.5)
    await expect.poll(async () => Math.abs((await pixel()).a - 127.5)).toBeLessThan(1)
    await invokeCmd(page, 'project_undo', {})
    await expect.poll(async () => (await pixel()).a).toBe(255)
    await expect.poll(async () => (await probe())?.nativePositionUs).toBe(0)
    await page.evaluate(() => window.__weftcutTest!.transportSeekUs(33_333))
    await expect.poll(async () => (await probe())?.nativePositionUs).toBe(33_333)
    await page.evaluate(() => {
      for (const us of [1_000_000, 7_000_000, 9_000_000]) window.__weftcutTest!.transportSeekUs(us)
    })
    await expect.poll(async () => (await probe())?.nativePositionUs).toBe(9_000_000)
    const scrub = await pixel()
    expect(scrub.b).toBeGreaterThan(scrub.r)
    expect((await probe())!.ownerCompositeCount).toBe(paused.ownerCompositeCount)
    await page.evaluate(() => {
      window.__weftcutTest!.transportSeekUs(0)
      window.__weftcutTest!.transportPlay()
    })
    await expect.poll(async () => (await probe())?.nativePositionUs ?? -1).toBeGreaterThan(0)
    const first = (await probe())!
    await expect.poll(async () => (await probe())?.nativePositionUs ?? -1).toBeGreaterThan(first.nativePositionUs!)
    expect((await probe())!.ownerCompositeCount).toBe(first.ownerCompositeCount)
    const red = await pixel()
    expect(red.r).toBeGreaterThan(red.b)
    await expect.poll(sessions).toBe(1)

    await page.evaluate(() => window.__weftcutTest!.transportSeekUs(9_000_000))
    await expect.poll(async () => (await probe())?.nativePositionUs ?? -1).toBeGreaterThanOrEqual(9_000_000)
    const second = (await probe())!
    expect(second.nativePositionUs!).toBeLessThanOrEqual(second.positionUs)
    const blue = await pixel()
    expect(blue.b).toBeGreaterThan(blue.r)
    await page.evaluate(() => window.__weftcutTest!.transportPause())
    await expect.poll(async () => (await probe())?.playing).toBe(false)
    const stopped = (await probe())!
    await expect.poll(async () => (await probe())?.nativePositionUs).toBe(stopped.positionUs)
    expect((await probe())!.ownerCompositeCount).toBe(paused.ownerCompositeCount)
    await page.evaluate(() => {
      window.__weftcutTest!.transportSeekUs(0)
      window.__weftcutTest!.transportPlay()
    })
    await expect.poll(async () => (await probe())?.nativePositionUs ?? -1).toBeGreaterThan(0)
    await invokeCmd(page, 'add_effect', { layerId, kind: 'sharpen' })
    await expect.poll(async () => (await probe())?.nativePositionUs).toBeNull()
    await expect.poll(async () => (await probe())?.playing).toBe(true)
    await expect.poll(async () => (await probe())?.ownerCompositeCount ?? 0).toBeGreaterThan(paused.ownerCompositeCount)
    await invokeCmd(page, 'project_undo', {})
    await expect.poll(async () => (await probe())?.nativePositionUs ?? -1).toBeGreaterThan(0)
    await invokeCmd(page, 'project_close')
    await expect.poll(sessions).toBe(0)
  } finally { await app.close() }
})

const SIZE = { width: 640, height: 360 }
const CLIP_US = 1_000_000

/** A moving picture, so a neighbouring source frame cannot pass for the right one. */
function testClip(dir: string, colour: string, range: 'tv' | 'pc') {
  const [matrix, primaries, transfer] = {
    bt709: ['bt709', 'bt709', 'bt709'],
    bt601: ['smpte170m', 'smpte170m', 'smpte170m'],
    bt2020: ['bt2020nc', 'bt2020', 'bt2020-10'],
  }[colour]!
  const file = path.join(dir, `${colour}-${range}.mp4`)
  execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${SIZE.width}x${SIZE.height}:r=30`,
    '-vf', `format=rgb24,scale=out_color_matrix=${colour}:out_range=${range},format=yuv420p`,
    '-t', String(CLIP_US / 1e6), '-c:v', 'libx264', '-crf', '10', '-g', '30', '-colorspace', matrix!,
    '-color_primaries', primaries!, '-color_trc', transfer!, '-color_range', range, file,
  ])
  return file
}

interface Scene {
  name: string
  clip?: [colour: string, range: 'tv' | 'pc']
  at?: number[]
  build?(page: Page, layerId: string): Promise<unknown>
}

const patch = (page: Page, layerId: string, fields: Record<string, unknown>) =>
  invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', ...fields } })

async function fix(page: Page, layerId: string, values: Record<string, number>) {
  for (const [paramKey, value] of Object.entries(values))
    await invokeCmd(page, 'update_layer_param_track', { layerId, paramKey, track: { mode: 'Static', value } })
}

const transition = (kind: string, direction?: string): Scene => ({
  name: `${kind} ${direction ?? ''}`.trim(),
  // Half a second, once the colour layer has been pulled back over the clip.
  at: [600_000, 766_667, 933_333],
  async build(page, layerId) {
    const { tracks } = await rootSummary<{ tracks: { id: string; layers: { id: string }[] }[] }>(page)
    const trackId = tracks.find(t => t.layers.some(l => l.id === layerId))!.id
    const toLayerId = await invokeCmd<string>(page, 'add_color_layer', {
      trackId, color: { r: 40, g: 90, b: 200, a: 255 }, tStartUs: CLIP_US, durationUs: CLIP_US,
    })
    await invokeCmd(page, 'add_transition', { fromLayerId: layerId, toLayerId, durationUs: 500_000, kind, direction })
  },
})

const SCENES: Scene[] = [
  { name: 'BT.709 limited' },
  { name: 'BT.709 full', clip: ['bt709', 'pc'] },
  { name: 'BT.601 limited', clip: ['bt601', 'tv'] },
  { name: 'BT.601 full', clip: ['bt601', 'pc'] },
  { name: 'BT.2020 limited', clip: ['bt2020', 'tv'] },
  { name: 'BT.2020 full', clip: ['bt2020', 'pc'] },
  { name: 'scaled down', build: (page, id) => fix(page, id, { scale_x: 0.6, scale_y: 0.6, x: 100, y: 50 }) },
  { name: 'scaled up', build: (page, id) => fix(page, id, { scale_x: 1.7, scale_y: 1.7 }) },
  { name: 'rotated', build: (page, id) => fix(page, id, { rotation_deg: 17, scale_x: 0.8, scale_y: 0.8, x: 150, y: 20 }) },
  { name: 'half opacity', build: (page, id) => fix(page, id, { opacity: 0.5 }) },
  { name: 'fades', at: [100_000, 233_333, 866_667],
    build: (page, id) => patch(page, id, { fade_in_us: 300_000, fade_out_us: 300_000 }) },
  transition('Crossfade'), transition('Wipe', 'right'), transition('Slide', 'up'),
  { name: 'keyframed Group', at: [100_000, 500_000, 900_000], async build(page, layerId) {
    const cover = await invokeCmd<string>(page, 'add_color_layer', {
      color: { r: 250, g: 120, b: 10, a: 90 }, tStartUs: 0, durationUs: CLIP_US,
    })
    const group = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [layerId, cover] })
    await invokeCmd(page, 'update_layer_param_track', {
      layerId: group.layer_id, paramKey: 'opacity', track: {
        mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' },
        value: [0, 1].map(value => ({
          id: randomUUID(), value, t_us: value * CLIP_US, continuity: 'Broken',
          in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' },
          segment: { kind: 'Linear' },
        })),
      },
    })
  } },
]

test('native and Pixi pictures differ by rounding only', async () => {
  const mode = process.env.WEFTCUT_NATIVE_VIDEO ?? ''
  test.skip(!['viewer', 'copy'].includes(mode), 'Requires an opt-in native-video release worker')
  test.setTimeout(900_000)
  const dir = tmpDir('weftcut-native-pixi-')
  const clips = new Map<string, string>()
  const clipOf = ({ clip: [colour, range] = ['bt709', 'tv'] }: Scene) => {
    const key = colour + range
    if (!clips.has(key)) clips.set(key, testClip(dir, colour, range))
    return clips.get(key)!
  }
  const render = async (backend: string) => {
    // The software lane on both sides, so that only the drawing differs.
    const { page, app } = await launchApp({ env: { WEFTCUT_NATIVE_VIDEO: backend, WEFTCUT_FORCE_HW_LANE: 'software' } })
    const pictures = new Map<string, Buffer>()
    try {
      // The native Viewer takes over only under Auto.
      const decode_engine = backend ? 'auto' : 'ffmpeg'
      await invokeCmd(page, 'app_settings_set', { patch: { decode_engine, playback_resolution: 'full' } })
      for (const [index, scene] of SCENES.entries()) {
        const canvas = { ...SIZE, fpsNum: 30, fpsDen: 1 }
        await newProject(page, { parentFolder: dir, name: `${backend || 'pixi'}-${index}`, canvas })
        const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: clipOf(scene) })
        await scene.build?.(page, layerId)
        for (const t of scene.at ?? [500_000]) {
          const position = () => page.evaluate(() => window.__weftcutTest!.previewResourceProbe()?.nativePositionUs)
          // A new project mounts its own preview, which registers itself late.
          await expect(() => page.evaluate(() => window.__weftcutTest!.capturePreviewFrame())).toPass({ timeout: 30_000 })
          await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), t)
          if (backend) await expect.poll(position, { message: scene.name, timeout: 30_000 }).toBe(t)
          let picture: Buffer | undefined
          await expect(async () => {
            const frame = await page.evaluate(id => window.__weftcutTest!.capturePreviewFrame(id), layerId)
            expect(frame.positionUs).toBe(t)
            // Pixi holds the last picture until the decoder answers the seek.
            if (!backend) expect(Math.abs(frame.clip!.boundFramePtsUs! - t)).toBeLessThanOrEqual(1)
            picture = PNG.sync.read(Buffer.from(frame.pngBase64, 'base64')).data
          }, scene.name).toPass({ timeout: 30_000 })
          if (backend) expect(await position()).toBe(t)
          pictures.set(`${scene.name} @ ${t}`, picture!)
        }
      }
    } finally {
      await invokeCmd(page, 'app_settings_set', { patch: { decode_engine: 'auto' } }).catch(() => {})
      await app.close()
    }
    return pictures
  }
  const pixi = await render('')
  const native = await render(mode)
  expect([...native.keys()]).toEqual([...pixi.keys()])
  for (const [name, a] of native) {
    const b = pixi.get(name)!
    expect(a.length).toBe(b.length)
    let inside = 0, edge = 0
    for (let i = 0; i < a.length; i += 4) {
      // Over black: straight colour under a low alpha only magnifies rounding.
      const value = (p: Buffer, c: number) => c === 3 ? p[i + 3]! : p[i + c]! * p[i + 3]! / 255
      const off = Math.max(...[0, 1, 2, 3].map(c => Math.abs(value(a, c) - value(b, c))))
      if (name.startsWith('rotated') && Math.min(a[i + 3]!, b[i + 3]!) < 255) edge = Math.max(edge, off)
      else inside = Math.max(inside, off)
    }
    // Pixi rounds a Group to eight bits before it draws it, the native side does not.
    expect.soft(inside, name).toBeLessThanOrEqual(3)
    // Pixi covers a slanted edge in quarters, the native side by exact share.
    expect.soft(edge, `${name}, edge`).toBeLessThanOrEqual(255 / 4 + 1)
  }
})
