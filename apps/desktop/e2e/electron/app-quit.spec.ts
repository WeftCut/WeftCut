// e2e gate: closing the editor window ends the process — including after a Motif
// has been rendered, when the offscreen capture host is still a listed
// BrowserWindow and `window-all-closed` will never fire again (main/windows.ts →
// quitWithEditor). Both tests press the same `window:close` IPC the titlebar ✕
// invokes.

import { test, expect } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { launchApp } from './helpers/driver'

/// Ask for one frame of the library's lower-third, which builds the offscreen
/// capture host. Fired and forgotten: this file is about quitting, and the
/// frame's own fate (a cold first frame can outlast the capture deadline) is
/// motif-capture-load.spec.ts's. The call dies with the page when the app quits.
function startLowerThirdCapture(page: Page): void {
  void page
    .evaluate(() => (window as any).api.backend.invoke('motif_capture_frame', {
      motifId: 'lower-third--library',
      tSec: 0.5,
      propsJson: '{}',
      width: 320,
      height: 180,
      contentHash: '',
    }))
    .catch(() => {
      // A capture refusal or "Target closed": neither is this test's subject.
    })
}

/// Windows Electron itself counts — the offscreen capture host included.
function listedWindows(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
}

/// Press the titlebar ✕. The invoke never resolves (its own window dies mid-call),
/// so it is fired and forgotten rather than awaited.
function pressCloseButton(page: Page): void {
  void page
    .evaluate(() => void (window as unknown as { api: { window: { close(): Promise<void> } } }).api.window.close())
    .catch(() => {
      // "Target closed" — the window went away, which is the point.
    })
}

async function expectProcessExits(app: ElectronApplication, why: string): Promise<void> {
  const proc = app.process()
  await expect
    .poll(() => proc.exitCode, { timeout: 20_000, message: `the process never exited after ${why}` })
    .not.toBeNull()
}

test('closing the window quits the app after a Motif has been rendered', async () => {
  test.setTimeout(90_000)
  const { app, page } = await launchApp()
  try {
    const beforeCapture = await listedWindows(app)

    // One frame of a builtin Motif is enough to build the offscreen host. The
    // renderer registered the clock-takeover runtime at boot (main.tsx).
    // No project is open, so the built-in renders from the library's host.
    startLowerThirdCapture(page)

    // The root cause, asserted rather than assumed: the host is one more window
    // in Electron's own count. The host builds its window before it loads
    // anything, so the count shows it whatever the frame's fate.
    await expect
      .poll(() => listedWindows(app), { timeout: 30_000, message: 'the capture host never became a listed window' })
      .toBe(beforeCapture + 1)

    pressCloseButton(page)
    await expectProcessExits(app, 'the window closed with a Motif capture host open')
  } finally {
    await app.close().catch(() => {}) // may already have exited; the wrapper still reaps the temp dir
  }
})

// Control arm: no host, so this path always worked. If BOTH tests fail, suspect
// the launch/close plumbing rather than the quit gate.
test('closing the window quits the app when no Motif was ever rendered', async () => {
  test.setTimeout(90_000)
  const { app, page } = await launchApp()
  try {
    expect(await listedWindows(app)).toBe(1)
    pressCloseButton(page)
    await expectProcessExits(app, 'the window closed with no Motif capture host')
  } finally {
    await app.close().catch(() => {}) // may already have exited
  }
})
