import type { Page } from '@playwright/test'

export const interiorTolerance = 3

export async function waitForProject(page: Page, projectId: string, timeout: number) {
  await page.waitForFunction(id => {
    const api = window.__weftcutTest!
    return api.projectStoreSummary()?.project_id === id && !!api.previewResourceProbe?.()
  }, projectId, { timeout })
}
