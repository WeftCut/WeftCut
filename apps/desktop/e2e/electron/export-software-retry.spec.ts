import { test, expect } from '@playwright/test'
import { statSync } from 'node:fs'
import path from 'node:path'
import { launchApp, newProject, driveExport, invokeCmd, tmpDir } from './helpers/driver'
import type { ExportJob } from '../../src/shared/exportJob'

// "Retry with software encoding" (ADR 0192 §4) end to end. CI has no GPU, so
// the hardware encoder is the E2E build's stand-in
// (WEFTCUT_E2E_FAILING_HARDWARE_ENCODER, `e2e_failing_hardware_encoder` in
// native/src/export/videosink.rs): under `hw_accel: auto` the sink reports a
// hardware encoder that exits before taking a frame; a software request
// encodes as usual.
test('a failed hardware encoder offers the software retry, which exports this job once on software', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const { app, page } = await launchApp({ env: { WEFTCUT_E2E_FAILING_HARDWARE_ENCODER: '1' } })
  try {
    // 640×360 frames are larger than any pipe buffer, so the first write waits
    // on the stand-in and fails when it exits.
    await newProject(page, { parentFolder: tmpDir('weftcut-software-retry-'), name: 'Software retry', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 0, g: 0, b: 1, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    const output = path.join(tmpDir('weftcut-software-retry-out-'), 'out.mp4')
    const savedBefore = await invokeCmd(page, 'export_settings_get')
    const result = await driveExport(page, {
      outputAbsPath: output,
      settings: { encoderEngine: 'native', hwAccel: 'auto', audio: { include: false } },
    }, { hook: 'exportTimeline', timeout: 90_000 })
    await testInfo.attach('hardware-failure', { body: JSON.stringify(result), contentType: 'application/json' })
    expect(result.done.ok).toBe(false)

    const panel = page.locator('.export-progress-panel')
    const retry = panel.getByRole('button', { name: 'Retry with software encoding' })
    await expect(retry).toBeVisible({ timeout: 30_000 })
    const state = () => page.evaluate(() => (window as unknown as { __weftcutExportState?: { kind: string; detail?: string; job?: ExportJob } }).__weftcutExportState ?? null)
    const failed = (await state())?.job
    expect(failed).toMatchObject({ state: 'failed', settings: { hwAccel: 'auto' }, error: { error: 'EncoderFailed', encoder: { engine: 'native', hardware: true } } })
    // The panel keeps its look: the generic headline, the details folded.
    await expect(panel.locator('.export-progress-status')).toHaveText(/Check the technical details/)
    await expect(panel.locator('details.export-error-details')).not.toHaveAttribute('open', '')

    await retry.click()
    // The panel follows the new job to its end.
    await expect.poll(async () => { const s = await state(); return s?.job?.job_id !== failed!.job_id && ['completed', 'failed', 'cancelled'].includes(s?.job?.state ?? '') },
      { timeout: 120_000 }).toBe(true)
    const after = await state()
    expect(after?.kind, after?.detail).toBe('complete')
    const done = after!.job
    // A second job ran: the first one's settings, range and path, on software.
    expect(done).toMatchObject({ state: 'completed', output_path: failed!.output_path, range: failed!.range,
      settings: { ...failed!.settings, hwAccel: 'software' }, encoder: { engine: 'native', hardware: false } })
    expect(statSync(output).size).toBeGreaterThan(0)
    // This export only: the project's export settings are as they were.
    expect(await invokeCmd(page, 'export_settings_get')).toEqual(savedBefore)
  } finally {
    await app.close()
  }
})
