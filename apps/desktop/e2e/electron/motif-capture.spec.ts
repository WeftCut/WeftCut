import { test, expect, type Page } from '@playwright/test'
import { PNG } from 'pngjs'
import { launchApp } from './helpers/driver'

const ACCENT = '#ff4d4d'

/// Captures the built-in countdown at `t` through `motif_capture_frame`. No
/// project is open, so it renders from the library's host. The channel returns
/// the PNG bytes (Uint8Array over IPC structured clone).
const capture = (page: Page, t: number) =>
  page.evaluate(async ({ tSec, accent }) => {
    const bytes = (await (window as any).api.backend.invoke('motif_capture_frame', {
      motifId: 'countdown--library', tSec, propsJson: JSON.stringify({ seconds: 5, accent }),
      width: 480, height: 480, contentHash: '',
    })) as Uint8Array
    return Array.from(bytes)
  }, { tSec: t, accent: ACCENT }).then(bytes => Buffer.from(bytes))

test('motif_capture_frame: the same t yields byte-identical PNGs, a different t a different frame', async () => {
  const { app, page } = await launchApp()
  try {
    const a = await capture(page, 1.0)
    const b = await capture(page, 1.0)
    expect(a.length).toBeGreaterThan(1000) // a real PNG, not empty
    expect(a.equals(b), 'same input yields identical bytes').toBe(true)
    const c = await capture(page, 2.0)
    expect(c.equals(a), 'a different t yields a different frame (it animates)').toBe(false)
  } finally { await app.close() }
})

test('motif_capture_frame: the PNG keeps real alpha, transparent around the drawing and opaque on it', async () => {
  const { app, page } = await launchApp()
  try {
    // Countdown draws its ring and digit in the accent over a transparent page.
    const png = PNG.sync.read(await capture(page, 1.0))
    expect(png.data[3], 'the corner, outside the ring, is transparent').toBe(0)
    const accent = [0xff, 0x4d, 0x4d]
    let opaqueAccent = 0
    for (let i = 0; i < png.data.length; i += 4) {
      if (png.data[i + 3] === 255 && accent.every((v, c) => png.data[i + c] === v)) opaqueAccent++
    }
    expect(opaqueAccent, 'the drawing is opaque accent').toBeGreaterThan(0)
  } finally { await app.close() }
})
