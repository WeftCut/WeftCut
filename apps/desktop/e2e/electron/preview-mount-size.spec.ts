// The preview's Application starts asynchronously, at the size of the render
// that mounted it. Only the real renderer shows whether a size that changes
// before the Application is ready still reaches the canvas.

import { expect, test, type Page } from '@playwright/test'
import { PNG } from 'pngjs'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'

const CANVAS = { width: 320, height: 240, fpsNum: 25, fpsDen: 1 }
const RESIZED = { width: 288, height: 208 }
const COLOR = { r: 200, g: 60, b: 30, a: 255 }

type Hook = {
  capturePreviewFramePng(): Promise<string>
  projectStoreSummary(): { root_id: string, compositions: Record<string, { width: number }> } | null
  setOpenComposition(id: string): boolean
}
type Realm = { __weftcutTest: Hook }

/// The first layer mounts the preview. Nothing waits between it and the size
/// change, so the change lands while the Application is still starting.
async function firstLayer(page: Page) {
  await waitForHook(page, 'capturePreviewFramePng')
  await newProject(page, { parentFolder: tmpDir('weftcut-mount-size-'), name: 'mount', canvas: CANVAS })
  return invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: 1_000_000, color: COLOR })
}

/// The captured frame's size, empty until the preview's bridge registers with
/// its own start-up.
async function frameSize(page: Page) {
  const png = await page.evaluate(() => (window as unknown as Realm).__weftcutTest.capturePreviewFramePng().catch(() => ''))
  if (!png) return []
  const frame = PNG.sync.read(Buffer.from(png, 'base64'))
  return [frame.width, frame.height]
}

/// A canvas that missed the change keeps the mounted size for good, so the
/// wait can only end on the size the composition has.
const drawnAt = (page: Page, size: { width: number, height: number }) =>
  expect.poll(() => frameSize(page), { timeout: 30_000 }).toEqual([size.width, size.height])

test('a composition resized while the preview mounts is drawn at its new size', async () => {
  const { app, page } = await launchApp()
  try {
    await firstLayer(page)
    const root = await page.evaluate(() => (window as unknown as Realm).__weftcutTest.projectStoreSummary()!.root_id)
    await invokeCmd(page, 'set_composition', { compositionId: root, patch: RESIZED })
    await drawnAt(page, RESIZED)
  } finally { await app.close() }
})

test('a Group of another size opened while the preview mounts is drawn at its own size', async () => {
  const { app, page } = await launchApp()
  try {
    const layer = await firstLayer(page)
    const { composition_id: group } = await invokeCmd<{ composition_id: string }>(page, 'groups_create', { layerIds: [layer] })
    await invokeCmd(page, 'set_composition', { compositionId: group, patch: RESIZED })
    await page.waitForFunction(({ group, width }) =>
      (window as unknown as Realm).__weftcutTest.projectStoreSummary()?.compositions[group]?.width === width, { group, width: RESIZED.width })
    expect(await page.evaluate(group => (window as unknown as Realm).__weftcutTest.setOpenComposition(group), group)).toBe(true)
    await drawnAt(page, RESIZED)
  } finally { await app.close() }
})
