import { expect, test, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import path, { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

// An original whose width is odd is decoded to NV12 whose CbCr rows end in a
// byte that belongs to no pair. The preview must show the colours of the same
// pattern at an even width, not chroma that shears from row to row.

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ffmpeg = process.env.FFMPEG ?? join(desktop, 'resources/ffmpeg',
  process.platform === 'win32' ? 'win/ffmpeg.exe' : process.platform === 'darwin' ? 'mac/ffmpeg' : 'linux/ffmpeg')

const CANVAS = { width: 400, height: 300, fpsNum: 30, fpsDen: 1 }
const BAND = 40
const POSITION_US = 500_000

type Realm = { __weftcutTest: {
  setPreferProxies(prefer: boolean): void
  transportSeekUs(us: number): void
  activeClipProbe(layerId?: string): { spriteBound: boolean, boundFramePtsUs: number | null, boundFrameSourceKey: string | null } | null
  capturePreviewFrame(layerId?: string): Promise<{ pngBase64: string }>
} }

/// Colour bands laid out by absolute pixel, so a wider or taller clip is the
/// smaller one plus a column or a row.
function bands(file: string, width: number, height: number) {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
    `nullsrc=s=${width}x${height}:r=30:d=1,format=rgb24,`
    + `geq=r='255*lt(mod(X,${2 * BAND}),${BAND})':g='255*lt(mod(Y,${2 * BAND}),${BAND})':b=96`,
    '-c:v', 'qtrle', file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`clip generation failed (${file}):\n${r.stderr.slice(-2000)}`)
}

async function shown(page: Page, trackId: string, file: string, tStartUs: number) {
  const mediaId = await invokeCmd<string>(page, 'import_media', { path: file })
  const layerId = await invokeCmd<string>(page, 'add_media_layer', { trackId, mediaId, tStartUs })
  await page.waitForFunction(() => {
    try { return (window as unknown as Realm).__weftcutTest.activeClipProbe() !== undefined } catch { return false }
  }, undefined, { timeout: 30_000 })
  await page.evaluate(us => (window as unknown as Realm).__weftcutTest.transportSeekUs(us), tStartUs + POSITION_US)
  await page.waitForFunction(({ layerId, pts }) => {
    const clip = (window as unknown as Realm).__weftcutTest.activeClipProbe(layerId)
    return clip?.spriteBound === true && clip.boundFramePtsUs === pts
  }, { layerId, pts: POSITION_US }, { timeout: 60_000 })
  const { pngBase64, key } = await page.evaluate(async id => {
    const api = (window as unknown as Realm).__weftcutTest
    const capture = await api.capturePreviewFrame(id)
    return { pngBase64: capture.pngBase64, key: api.activeClipProbe(id)?.boundFrameSourceKey }
  }, layerId)
  expect(key, file).toMatch(/^ffmpeg:original:/)
  return PNG.sync.read(Buffer.from(pngBase64, 'base64'))
}

test('a clip with an odd width shows the colours of the same pattern at an even width', async () => {
  test.setTimeout(180_000)
  const parentFolder = tmpDir('odd-width-')
  const even = join(parentFolder, 'even.mov')
  const odd = join(parentFolder, 'odd.mov')
  bands(even, 320, 240)
  bands(odd, 321, 241)
  const { app, page } = await launchApp()
  try {
    await waitForHook(page, 'capturePreviewFrame')
    await newProject(page, { parentFolder, name: 'Odd', canvas: CANVAS })
    await invokeCmd(page, 'app_settings_set', { patch: { build_quick_proxies_on_import: false } })
    await page.evaluate(() => (window as unknown as Realm).__weftcutTest.setPreferProxies(false))
    const trackId = await invokeCmd<string>(page, 'add_track')
    // A new layer is centred on its media, so both clips start at the canvas origin.
    const reference = await shown(page, trackId, even, 0)
    const actual = await shown(page, trackId, odd, 2_000_000)
    // One comparison a pixel would be one reported step a pixel: collect, then assert once.
    let compared = 0
    let worst = { diff: 0, at: '' }
    for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) {
      // Chroma is half resolution and sited a fraction of a texel apart in the
      // two clips: compare the flat inside of each band, not its edges.
      const inside = (v: number) => v % BAND >= 8 && v % BAND < BAND - 8
      if (!inside(x) || !inside(y)) continue
      const i = (y * CANVAS.width + x) * 4
      for (let c = 0; c < 4; c++) {
        const diff = Math.abs(actual.data[i + c] - reference.data[i + c])
        if (diff > worst.diff) worst = { diff, at: `(${x}, ${y}) channel ${c}` }
      }
      compared++
    }
    expect(worst.diff, worst.at).toBeLessThanOrEqual(2)
    expect(compared).toBeGreaterThan(0)
    // The column and row only the odd clip has are drawn too.
    expect(actual.data[(120 * CANVAS.width + 320) * 4 + 3]).toBe(255)
    expect(actual.data[(240 * CANVAS.width + 160) * 4 + 3]).toBe(255)
    expect(reference.data[(120 * CANVAS.width + 320) * 4 + 3]).toBe(0)
  } finally { await app.close() }
})
