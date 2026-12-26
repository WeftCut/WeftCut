import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { importAndPlaceMedia, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

// A GPU process crash (a driver reset, a GPU hang) takes the preview's device
// and every texture, decode surface and import made on it. The preview must
// come back by itself, at the same position, on whatever decode lane this host
// gives the clip. `preview-reopen-stress.spec.ts` covers the same crash on a
// pinned hardware lane.

type Rgba = [number, number, number, number]

/// The composite at a point inside one of the pattern's flat bars, or null
/// while no preview is mounted to read from.
const sample = (page: Page): Promise<Rgba | null> =>
  page
    .evaluate(async () => {
      try {
        const { r, g, b, a } = await (window as any).__weftcutTest.weftcutSampleComposite(70, 50)
        return [r, g, b, a] as [number, number, number, number]
      } catch {
        return null
      }
    })
    .catch(() => null)

async function seek(page: Page, positionUs: number) {
  await expect
    .poll(() =>
      page.evaluate((us) => {
        const hook = (window as any).__weftcutTest
        hook.transportSeekUs(us)
        return hook.getPlayheadUs()
      }, positionUs),
    )
    .toBe(positionUs)
}

const gpuPid = (app: ElectronApplication): Promise<number | null> =>
  app.evaluate(({ app }) => app.getAppMetrics().find((m) => m.type === 'GPU')?.pid ?? null)

test('the preview shows its picture again after the GPU process is lost @serial', async () => {
  test.setTimeout(240_000)
  const { app, page } = await launchApp()
  try {
    const parentFolder = tmpDir('weftcut-gpu-loss-')
    const mediaAbsPath = join(parentFolder, 'pattern.mp4')
    copyFileSync(resolve(import.meta.dirname, '../../fixtures/media/tiny.mp4'), mediaAbsPath)
    await newProject(page, { parentFolder, name: 'GpuLoss', canvas: { width: 320, height: 240, fpsNum: 30, fpsDen: 1 } })
    await importAndPlaceMedia(page, { mediaAbsPath, tStartUs: 500_000 })
    await waitForHook(page, 'weftcutSampleComposite')
    await seek(page, 1_000_000)
    await expect.poll(async () => (await sample(page))?.[3], { timeout: 90_000, message: 'the clip never drew' }).toBe(255)
    const shown = await sample(page)

    const lost = await gpuPid(app)
    test.skip(lost === null, 'this host runs the GPU inside the browser process')
    await app.evaluate((_, pid) => { process.kill(pid) }, lost as number)
    await expect
      .poll(async () => { const pid = await gpuPid(app); return pid !== null && pid !== lost },
        { timeout: 30_000, message: 'Chromium started no new GPU process' })
      .toBe(true)

    await expect
      .poll(() => sample(page), { timeout: 60_000, message: 'the preview stayed blank after the GPU process restarted' })
      .toEqual(shown)
    // The rebuilt preview follows the transport, not only the frame it came back with.
    await seek(page, 1_500_000)
    await expect.poll(() => sample(page), { timeout: 30_000, message: 'the rebuilt preview did not follow a seek' }).toEqual(shown)
    await seek(page, 100_000)
    await expect
      .poll(async () => (await sample(page))?.[3], { timeout: 30_000, message: 'the rebuilt preview kept the clip before its start' })
      .not.toBe(255)
  } finally {
    await app.close().catch(() => {})
  }
})
