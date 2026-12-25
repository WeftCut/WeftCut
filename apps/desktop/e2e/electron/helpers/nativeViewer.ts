import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from '@playwright/test'
import { invokeCmd } from './driver'

export function expectedDelivery(mode: string | undefined) {
  if (mode !== 'viewer') return 'bytes'
  if (process.platform === 'win32') return 'shared-d3d11'
  if (process.platform === 'darwin'
    && existsSync(resolve(import.meta.dirname, '../../../native/target/release/weftcut-iosurface.node'))) return 'shared-iosurface'
  return 'bytes'
}

// LANDMINE: Chromium can move a read-back canvas to software while Pixi
// stays on the GPU. Stroke and blur antialiasing then differ across canvases.
export const textCanvasSwitches = ['--disable-accelerated-2d-canvas']

export const interiorTolerance = 3

// Pixi always previews BT.709. The adapter requires that declaration too.
// Composition settings are outside undo, so restore the declaration explicitly.
export function setRefusal(page: Page, refused: boolean) {
  return invokeCmd(page, 'set_composition', { patch: { color_space: refused ? 'SRgb' : 'Bt709' } })
}

export async function waitForProject(page: Page, projectId: string, timeout: number) {
  await page.waitForFunction(id => {
    const api = window.__weftcutTest!
    return api.projectStoreSummary()?.project_id === id && !!api.previewResourceProbe?.()
  }, projectId, { timeout })
}

export function waitForEngine(page: Page, timeout: number) {
  return page.waitForFunction(() => {
    const api = window.__weftcutTest!
    const screen = api.nativeVideoScreen!()
    return !!api.previewResourceProbe() && screen?.owner === 'engine' && !screen.waitingForClear && !api.activeClipProbe()
  }, undefined, { timeout })
}

// A reopened project can mount the preview more than once. The clip probe
// throws between mounts.
export function waitForPixi(page: Page, layerId: string, reason: string, timeout: number) {
  return page.waitForFunction(({ layerId, reason }) => {
    const api = window.__weftcutTest!
    const screen = api.nativeVideoScreen!()
    return !!api.previewResourceProbe() && screen?.owner === 'pixi' && screen.reason === reason
      && api.activeClipProbe(layerId)?.spriteBound
  }, { layerId, reason }, { timeout })
}
