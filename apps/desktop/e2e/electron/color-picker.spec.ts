// The colour picker in the real renderer. The unit tests prove one edit is one
// commit; only Chromium can prove the order this depends on: a press on another
// clip ends the edit before that clip takes the selection, and the keyboard
// works again straight after.

import { test, expect, type Page } from '@playwright/test'
import { PNG } from 'pngjs'
import { dockPanel, launchApp, newProject, invokeCmd, summary, tmpDir, waitForHook } from './helpers/driver'

const RED = { r: 255, g: 0, b: 0, a: 255 }
const BLUE = { r: 0, g: 0, b: 255, a: 255 }

type Hook = {
  revealLayer(a: { layerId: string }): void
  weftcutSeekUs(us: number): void
}

async function colorOf(page: Page, layerId: string) {
  const layer = (await summary(page)).tracks.flatMap((t) => t.layers).find((l) => l.id === layerId)
  const params = layer?.params as { color?: { mode: string; value: typeof RED } } | undefined
  return params?.color?.value
}

const rgba = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return { r: n >> 16, g: (n >> 8) & 0xff, b: n & 0xff, a: 255 }
}

const reveal = (page: Page, layerId: string) =>
  page.evaluate(
    (id) => (window as unknown as { __weftcutTest: Hook }).__weftcutTest.revealLayer({ layerId: id }),
    layerId,
  )

/// The pixel on screen at the middle of the preview. A screenshot, because the
/// composite-sampling hook recomposites first and would show a pick the paused
/// preview never drew.
async function painted(page: Page): Promise<number[]> {
  const box = (await dockPanel(page, 'preview').locator('canvas').first().boundingBox())!
  const clip = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), width: 1, height: 1 }
  return [...PNG.sync.read(await page.screenshot({ clip })).data.subarray(0, 3)]
}

test('an edit shows live, ends on the first press elsewhere, and is one undo step', async () => {
  test.setTimeout(90_000)
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-color-picker-'), name: 'picker',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
    })
    const first = await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: 2_000_000, color: RED })
    const second = await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 2_000_000, durationUs: 2_000_000, color: BLUE })
    await waitForHook(page, 'revealLayer')
    await reveal(page, first)
    // The bridge registers with the preview's own start-up.
    await expect.poll(() => page.evaluate(() => {
      try {
        (window as unknown as { __weftcutTest: Hook }).__weftcutTest.weftcutSeekUs(500_000)
        return true
      } catch {
        return false
      }
    }), { timeout: 20_000 }).toBe(true)
    // A display profile can shift the bytes, so "red" is whatever red paints as.
    await expect.poll(async () => {
      const [r, g, b] = await painted(page)
      return r! > 200 && g! < 60 && b! < 60
    }, { timeout: 20_000 }).toBe(true)
    const red = await painted(page)

    const swatch = page.locator('.attribute-panel .app-color-swatch')
    const picker = page.locator('.app-color-popup')
    const edit = async () => {
      await swatch.click()
      const box = (await picker.locator('.app-color-area').boundingBox())!
      await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 5 })
      await page.mouse.up()
    }

    await edit()
    // The picture follows the hand; the project does not know yet.
    await expect.poll(() => painted(page)).not.toEqual(red)
    const picked = rgba((await swatch.getAttribute('title'))!)
    expect(await colorOf(page, first)).toEqual(RED)
    await expect(picker).toBeVisible()

    // ONE press on the other clip: the edit lands on the clip it belongs to,
    // and the press still selects.
    await page.locator(`[data-layer-id="${second}"]`).click({ position: { x: 20, y: 12 } })
    await expect(picker).toHaveCount(0)
    await expect.poll(() => colorOf(page, first)).toEqual(picked)
    expect(await colorOf(page, second)).toEqual(BLUE)
    await expect(swatch).toHaveAttribute('title', '#0000ff')
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.focusRegion)).toBe('timeline')

    // The keyboard is the editor's again, and one undo takes back the whole drag.
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => colorOf(page, first)).toEqual(RED)

    await reveal(page, first)
    await expect(swatch).toHaveAttribute('title', '#ff0000')
    await edit()
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(swatch).toBeFocused()
    await expect.poll(() => painted(page)).toEqual(red)
    expect(await colorOf(page, first)).toEqual(RED)

    // Closed from the swatch itself, undo works without pressing anything else.
    await edit()
    await swatch.click()
    await expect(picker).toHaveCount(0)
    await expect.poll(() => colorOf(page, first)).not.toEqual(RED)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => colorOf(page, first)).toEqual(RED)
  } finally {
    await app.close()
  }
})
