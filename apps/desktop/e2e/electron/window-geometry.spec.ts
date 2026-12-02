import fs from 'node:fs'
import path from 'node:path'

import { expect, test, type ElectronApplication } from '@playwright/test'

import { BOUNDS_DEADBAND_PX } from '../../src/main/windowGeometry'
import { launchApp, tmpDir } from './helpers/driver'

// The main window's position/size memory (src/main/windowGeometry.ts). The unit
// tests own the sanitize rules; what only a real launch can prove is the
// Electron wiring — that the restored rect reaches the BrowserWindow
// CONSTRUCTOR, that getNormalBounds() (not getBounds()) is what gets persisted,
// that the close/quit flush lands on disk, and above all that the stored rect
// does not RATCHET across launches.
//
// Why exact-rect assertions on the readback are impossible: Electron's bounds
// API is not idempotent on a fractionally-scaled display. Ask the constructor
// for 1182×761 at scaleFactor 1.1 and getBounds() reports 1189×766. So a
// restored window is asserted to be within the deadband of what was saved, and
// the no-drift guarantee is asserted on the PERSISTED value instead — which is
// the thing users actually feel. See BOUNDS_DEADBAND_PX.
//
// Both launches share one userData dir (driver.ts's same-userData relaunch
// contract), which is also what keeps every OTHER spec on the centered default:
// a bare launchApp() mints a fresh empty dir, so no saved geometry exists.

const GEOMETRY_FILE = 'window_geometry.json'

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** The main window's normal (un-maximized) rect, read in the main process. */
function normalBounds(app: ElectronApplication): Promise<Rect> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getNormalBounds())
}

/** Primary display work area — the test rect is derived from it so this passes
 *  on a 1280×1024 xvfb screen as well as a 4K desktop. */
function primaryWorkArea(app: ElectronApplication): Promise<Rect> {
  return app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
}

function readGeometry(userDataDir: string): Rect & { maximized: boolean; full_screen: boolean } {
  const file = path.join(userDataDir, GEOMETRY_FILE)
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    version: number
    windows: Record<string, Rect & { maximized: boolean; full_screen: boolean }>
  }
  expect(doc.version).toBe(1)
  return doc.windows['main']!
}

/** Two readings of one rect agree, allowing for the DPI readback slop that no
 *  accessor pair avoids. `pair` names them for the failure message. */
function expectWithinDeadband(actual: Rect, expected: Rect, pair: readonly [string, string] = ['restored', 'saved']): void {
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    expect(
      Math.abs(actual[key] - expected[key]),
      `${key}: ${pair[0]} ${actual[key]} vs ${pair[1]} ${expected[key]}`,
    ).toBeLessThanOrEqual(BOUNDS_DEADBAND_PX)
  }
}

/** A rect inset from `workArea` that still clears the window's 960×640 minimum,
 *  so the sanitizer passes it through unclamped. */
function targetRect(workArea: Rect): Rect {
  return {
    x: workArea.x + 60,
    y: workArea.y + 40,
    width: Math.min(1180, workArea.width - 120),
    height: Math.min(760, workArea.height - 80),
  }
}

function skipUnlessRoomy(workArea: Rect): void {
  test.skip(
    workArea.width < 1100 || workArea.height < 760,
    `display work area ${workArea.width}×${workArea.height} is too small to place a 960×640-minimum window`,
  )
}

test('the main window restores last session position and size', async () => {
  const userDataDir = tmpDir('wc-window-geometry-')

  // ── first session: move + resize, then quit ─────────────────────────────────
  const first = await launchApp({ userDataDir })
  let requested: Rect
  try {
    const workArea = await primaryWorkArea(first.app)
    skipUnlessRoomy(workArea)
    requested = targetRect(workArea)
    await first.app.evaluate(async ({ BrowserWindow }, rect) => {
      BrowserWindow.getAllWindows()[0]!.setBounds(rect)
    }, requested)
  } finally {
    // close() drives app shutdown, which is what exercises the geometry flush
    // (the window's own `close` handler plus the before-quit hook in index.ts).
    await first.app.close()
  }

  const saved = readGeometry(userDataDir)
  expect(saved).toMatchObject({ maximized: false, full_screen: false })
  // What landed on disk is the rect the session asked for, not the default the
  // window booted with — which on a small display can be that same size.
  expectWithinDeadband(saved, requested!, ['saved', 'requested'])

  // ── second session: the window opens where it was left ──────────────────────
  const second = await launchApp({ userDataDir })
  try {
    // Read via getNormalBounds() rather than a screenshot because the value must
    // come from the CONSTRUCTOR — a post-construction setBounds() would satisfy a
    // pixel check while still showing the user a visible jump.
    expectWithinDeadband(await normalBounds(second.app), saved)
    expect(await second.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMaximized())).toBe(false)
  } finally {
    await second.app.close()
  }
})

test('the stored rect does not drift across repeated launches', async () => {
  // THE REGRESSION THIS FILE EXISTS FOR. Electron's bounds API is not idempotent
  // on a fractionally-scaled display, so persisting whatever getBounds() reports
  // and feeding it back to the constructor grows the window every single launch —
  // measured at +7px/launch on a 1.1× display, monotonic, no convergence. Three
  // untouched launches must leave byte-identical geometry on disk.
  const userDataDir = tmpDir('wc-window-geometry-drift-')
  const seen: string[] = []
  for (let launch = 0; launch < 3; launch++) {
    const { app } = await launchApp({ userDataDir })
    // No interaction at all: the only writes are the ones the app makes itself.
    await app.close()
    seen.push(JSON.stringify(readGeometry(userDataDir)))
  }
  expect(new Set(seen).size, `geometry drifted across launches:\n${seen.join('\n')}`).toBe(1)
})

test('a maximized window reopens maximized and keeps its restore-down size', async () => {
  const userDataDir = tmpDir('wc-window-geometry-max-')

  const first = await launchApp({ userDataDir })
  let beforeMaximize: Rect
  try {
    const workArea = await primaryWorkArea(first.app)
    skipUnlessRoomy(workArea)
    // Two round trips, as a user does it: the window rests at its new rect,
    // then it is maximized.
    beforeMaximize = await first.app.evaluate(async ({ BrowserWindow }, rect) => {
      const win = BrowserWindow.getAllWindows()[0]!
      win.setBounds(rect)
      return win.getNormalBounds()
    }, targetRect(workArea))
    await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.maximize())
    // Maximize is a window-manager operation: a real WM applies it some frames
    // later (macOS animates the zoom), and bare xvfb runs without one, so the
    // request can be a no-op there. Wait for it, then skip rather than assert a
    // state the platform never entered.
    const maximized = await expect
      .poll(() => first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMaximized()), { timeout: 3_000 })
      .toBe(true)
      .then(() => true, () => false)
    test.skip(!maximized, 'window manager did not honor maximize()')
  } finally {
    await first.app.close()
  }

  const saved = readGeometry(userDataDir)
  expect(saved.maximized).toBe(true)
  // THE LANDMINE THIS ASSERTION GUARDS: what is stored beside `maximized` has to
  // be the rect the window had BEFORE it was maximized. getBounds() would have
  // reported the maximized rect, and on macOS the zoom animation offers a run of
  // in-between frames that each read as a normal window; persisting either makes
  // "restore down" on the next launch a no-op or nearly one.
  expectWithinDeadband(saved, beforeMaximize, ['saved', 'before maximize'])

  const second = await launchApp({ userDataDir })
  try {
    const read = () =>
      second.app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0]!
        return { maximized: w.isMaximized(), normal: w.getNormalBounds() }
      })
    await expect.poll(async () => (await read()).maximized, { timeout: 10_000 }).toBe(true)
    // Un-maximizing must land back on the pre-maximize rect, not fill the screen.
    expectWithinDeadband((await read()).normal, saved)
  } finally {
    await second.app.close()
  }
})

test('an off-screen saved rect is discarded rather than opening an unreachable window', async () => {
  const userDataDir = tmpDir('wc-window-geometry-stale-')
  fs.mkdirSync(userDataDir, { recursive: true })
  // Simulates the real failure: saved on a second monitor that is now
  // unplugged. Restoring it verbatim would open a FRAMELESS window with no OS
  // titlebar off the side of the screen — unrecoverable without deleting this
  // very file.
  fs.writeFileSync(
    path.join(userDataDir, GEOMETRY_FILE),
    JSON.stringify({
      version: 1,
      windows: { main: { x: 30000, y: 20000, width: 1280, height: 800, maximized: false, full_screen: false } },
    }),
  )

  const { app } = await launchApp({ userDataDir })
  try {
    const workArea = await primaryWorkArea(app)
    const bounds = await normalBounds(app)
    // Falls back to the centered default, which must overlap the real display.
    expect(bounds.x).toBeLessThan(workArea.x + workArea.width)
    expect(bounds.y).toBeLessThan(workArea.y + workArea.height)
    expect(bounds.x + bounds.width).toBeGreaterThan(workArea.x)
    expect(bounds.y + bounds.height).toBeGreaterThan(workArea.y)
  } finally {
    await app.close()
  }
})
