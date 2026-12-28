import { expect, test } from '@playwright/test'
import path, { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

// An AV1 original previews from the original when it has no proxy. Which
// engine decodes it follows the machine: the native one where its libavcodec
// has a software AV1 decoder, WebCodecs where it has none.

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// 192x144, 25 fps, ten frames.
const AV1 = join(desktop, 'native/media/tests/fixtures/tiny_av1.mp4')
const POSITION_US = 200_000

type Realm = { __weftcutTest: {
  setPreferProxies(prefer: boolean): void
  transportSeekUs(us: number): void
  activeClipProbe(layerId?: string): { spriteBound: boolean, boundFramePtsUs: number | null, boundFrameSourceKey: string | null } | null
  capturePreviewFrame(layerId?: string): Promise<{ pngBase64: string }>
} }

test('an AV1 original without a proxy shows its picture', async () => {
  test.setTimeout(180_000)
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'capturePreviewFrame')
    await newProject(page, { parentFolder: tmpDir('av1-original-'), name: 'AV1', canvas: { width: 400, height: 300, fpsNum: 25, fpsDen: 1 } })
    await invokeCmd(page, 'app_settings_set', { patch: { build_quick_proxies_on_import: false } })
    await page.evaluate(() => (window as unknown as Realm).__weftcutTest.setPreferProxies(false))
    const trackId = await invokeCmd<string>(page, 'add_track')
    const mediaId = await invokeCmd<string>(page, 'import_media', { path: AV1 })
    const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs: 0 })
    await page.waitForFunction(() => {
      try { return (window as unknown as Realm).__weftcutTest.activeClipProbe() !== undefined } catch { return false }
    }, undefined, { timeout: 30_000 })
    await page.evaluate(us => (window as unknown as Realm).__weftcutTest.transportSeekUs(us), POSITION_US)
    await page.waitForFunction(({ layerId, pts }) => {
      const clip = (window as unknown as Realm).__weftcutTest.activeClipProbe(layerId)
      return clip?.spriteBound === true && clip.boundFramePtsUs === pts
    }, { layerId, pts: POSITION_US }, { timeout: 60_000 })
    const { pngBase64, key } = await page.evaluate(async id => {
      const api = (window as unknown as Realm).__weftcutTest
      const capture = await api.capturePreviewFrame(id)
      return { pngBase64: capture.pngBase64, key: api.activeClipProbe(id)?.boundFrameSourceKey }
    }, layerId)
    expect(key).toMatch(/^(ffmpeg|webcodecs):original:/)
    // A new layer is centred on its media, so the clip starts at the canvas origin.
    const shot = PNG.sync.read(Buffer.from(pngBase64, 'base64'))
    expect(shot.data[(72 * shot.width + 96) * 4 + 3]).toBe(255)
  } finally { await app.close() }
})
