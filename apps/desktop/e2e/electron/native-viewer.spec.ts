import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, tmpDir } from './helpers/driver'

test('native Viewer presents the audio transport, seeks and yields to Pixi', async () => {
  test.skip(process.platform !== 'win32' || process.env.WEFTCUT_NATIVE_VIDEO !== 'viewer',
    'Requires a Windows native-video release worker and hardware decoding')
  const dir = tmpDir('weftcut-e2e-viewer-')
  const mediaAbsPath = path.join(dir, 'cut.mp4')
  execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=16',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-vf', "drawbox=color=blue:t=fill:enable='gte(t,8)'",
    '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mediaAbsPath,
  ])
  const { app, page } = await launchApp({ env: { WEFTCUT_NATIVE_VIDEO: 'viewer' } })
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
    await expect.poll(async () => (await pixel()).a).toBe(127)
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
