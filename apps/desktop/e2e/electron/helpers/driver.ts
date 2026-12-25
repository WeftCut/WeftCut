import { _electron as electron, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installResourceDiagnostics, resourceDiagnostics, startResourceJournal } from './resourceDiagnostics'
import { ownProcessTree, closeProcessTree } from '../../lib/process-cleanup.mjs'

/// Type-only, so Playwright's transform erases it: the stall probe reads the
/// renderer's `ExportState` mirror field by field (labels, progress.frame,
/// step), and a rename there must fail HERE at type-check time rather than
/// freeze a cursor and surface as a STALLED export one budget later.
import type { ExportState } from '../../../src/renderer/panels/ExportPanel'
import type { CompositionSummary, ProjectSummary as ProjectSummaryWire } from '../../../src/main/state/summary'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
/// Built Electron main entry. Helpers live at e2e/electron/helpers; the build
/// output is apps/desktop/out/main/index.js → three levels up.
export const MAIN = path.resolve(__dirname, '../../../out/main/index.js')

/// The built native-decode component for THIS platform, or null on a platform
/// the addon has no name for. `DECODE_COMPONENT_PRESENT` is the level-0 probe
/// every native-lane gate opens with: without the addon the app cannot open a
/// native session at all, so the gate would time out instead of meaning
/// anything.
///
/// Shared rather than inlined because each of the four gates that needs it had
/// its own copy, and two of them hardcoded the WINDOWS filename — which reads
/// as "component missing" on Linux/macOS and silently turned a cross-platform
/// software-lane gate into a Windows-only one (it cost preview-sw-color its CI
/// coverage on two of three legs). The Standard engine's software lane ships on
/// all three desktop platforms (issue #5 block B), so the filename must be
/// resolved per-OS. A gate that is genuinely platform-bound — d3d11va, say —
/// says so with its own `process.platform` check next to this one, where the
/// reason is visible.
const DECODE_ADDON_FILE = (
  {
    win32: 'index.win32-x64-msvc.node',
    linux: 'index.linux-x64-gnu.node',
    darwin: 'index.darwin-arm64.node',
  } as Partial<Record<NodeJS.Platform, string>>
)[process.platform]
export const DECODE_ADDON: string | null = DECODE_ADDON_FILE
  ? path.resolve(__dirname, '../../../native/decode', DECODE_ADDON_FILE)
  : null
export const DECODE_COMPONENT_PRESENT: boolean =
  DECODE_ADDON !== null && fs.existsSync(DECODE_ADDON)

/// Chromium GL switches every launch needs, per platform. Spread these into
/// `args` BEFORE the app entry (see the switch-ordering note in launchApp);
/// raw `electron.launch` call sites must include them too, which is why this is
/// a shared export rather than inlined.
///
/// Linux gets `--enable-unsafe-swiftshader` because the CI runner has no GPU —
/// it is xvfb over llvmpipe, and since Chromium 121 a software WebGL fallback is
/// REFUSED unless this switch is passed explicitly. Without it every WebGL2
/// context creation fails, preview and the export worker's GL packing alike
/// (see the renderer assertion in exportWorker.ts).
///
/// Windows and macOS deliberately get NOTHING: let Chromium select the available
/// backend. Hosted Windows runners may use software compositing; GPU-specific
/// gates probe capability instead of inferring it from the OS. Forcing software
/// GL on Windows 11 can hang offscreen CDP capture — see the RENDERER CHOICE note
/// in .github/workflows/electron-ci.yml.
/// WEFTCUT_E2E_GL overrides the table (space-separated switches) so a dev
/// machine can reproduce a CI leg's GL stack, e.g. ubuntu's SwiftShader:
/// WEFTCUT_E2E_GL="--use-angle=swiftshader --enable-unsafe-swiftshader"
export const GL_SWITCHES: readonly string[] = process.env.WEFTCUT_E2E_GL
  ? process.env.WEFTCUT_E2E_GL.split(/\s+/).filter(Boolean)
  : process.platform === 'linux'
    ? ['--enable-unsafe-swiftshader']
    : []

/// Temp-dir lifecycle & default userData isolation.
///
/// Bare `launchApp()` mints a fresh, empty userData dir (mkdtemp under
/// os.tmpdir()) for EVERY launch and registers the app below; the driver
/// removes the dir once the app's close() resolves, and a process-exit sweep
/// kills + cleans up whatever a spec forgot to close. Specs are therefore
/// isolated from each other and from the developer's real WeftCut profile —
/// layout mutations and autosaves can no longer leak through the OS-default
/// userData, and the suite is safe to run with parallel workers.
///
/// A spec that must relaunch over the SAME userData (app-level state such as
/// <userData>/workspaces.json surviving a restart) mints its own dir —
/// `tmpDir('weftcut-e2e-')` — and passes it as `opts.userDataDir` on both
/// launches. Caller-provided dirs are never removed by close(); tmpDir's own
/// exit sweep still reaps them.
///
/// Set WEFTCUT_E2E_KEEP_TMP=1 to skip ALL dir removal (surviving apps are
/// still killed) when debugging export outputs locally.
const keepTmp = () => process.env.WEFTCUT_E2E_KEEP_TMP === '1'

/// Live apps → the userData dir the driver minted for them (null when the
/// caller passed their own — then the driver still kills on exit but never
/// removes the dir).
const liveApps = new Map<ElectronApplication, string | null>()
const processTrees = new WeakMap<ElectronApplication, ReturnType<typeof ownProcessTree>>()
const stopJournals = new WeakMap<ElectronApplication, () => Promise<void>>()
/// Where each app's main process writes its uncaught exceptions.
const uncaughtLogs = new WeakMap<ElectronApplication, string>()

/// Electron answers an uncaught exception in the main process with a modal
/// error box, which no test can dismiss: the app then never quits and the
/// failure reads as a close timeout. A listener of our own suppresses the box;
/// the stack goes to a file that close() turns into the test's failure.
async function recordUncaughtExceptions(app: ElectronApplication): Promise<void> {
  const file = test.info().outputPath(`main-uncaught-${app.process().pid}.log`)
  uncaughtLogs.set(app, file)
  await app.evaluate((_electron, file) => {
    const { appendFileSync } = process.getBuiltinModule('node:fs')
    process.on('uncaughtException', error => {
      try { appendFileSync(file, `${error?.stack ?? String(error)}\n`) } catch { /* the close still reports a timeout */ }
    })
  }, file)
}

function uncaughtExceptions(app: ElectronApplication): string {
  const file = uncaughtLogs.get(app)
  try { return file ? fs.readFileSync(file, 'utf8').trim() : '' } catch { return '' }
}
/// Every dir minted by tmpDir(), swept at process exit.
const mintedTmpDirs = new Set<string>()

function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Best effort — a dying process may still hold a file inside.
  }
}

/// Mint a fresh temp dir under os.tmpdir() with `prefix`, registered for
/// removal at process exit. Specs use this for project-parent dirs and export
/// outputs they don't otherwise manage.
export function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  mintedTmpDirs.add(dir)
  return dir
}

/// Export-fidelity SSIM floor for the 1:1 export gates. Default 0.8; a CI leg
/// whose GL raster legitimately rounds differently (SwiftShader: pervasive
/// ±1-2 LSB, SSIM-visible but PSNR-flat) overrides it to its measured healthy
/// baseline minus margin via WEFTCUT_E2E_SSIM_FLOOR — see e2e/README.md.
export function exportSsimFloor(dflt = 0.8): number {
  return exportSsimFloorOverridden() ? Number(process.env.WEFTCUT_E2E_SSIM_FLOOR) : dflt
}

/// Whether this leg sets its own WEFTCUT_E2E_SSIM_FLOOR. The leg floors were
/// measured on the H.264 gates only, so a codec those gates do not cover has
/// no calibrated floor on such a leg.
export function exportSsimFloorOverridden(): boolean {
  const v = Number(process.env.WEFTCUT_E2E_SSIM_FLOOR)
  return Number.isFinite(v) && v > 0
}

/// Same calibration idea for the color gates' per-channel error ceiling: the
/// software raster's ±1-2 LSB chroma rounding scales through the BT.709
/// B-channel coefficient into 7-12/255 on the worst patches.
export function colorFaithfulMax(dflt: number): number {
  const v = Number(process.env.WEFTCUT_E2E_COLOR_FAITHFUL_MAX)
  return Number.isFinite(v) && v > 0 ? v : dflt
}

export type DockDropPosition = 'left' | 'right' | 'top' | 'bottom' | 'center'

/**
 * A dock Panel's BODY — the `.weft-dock-panel` region that hosts its content,
 * carries `data-panel-visible`, and is the focus region (ADR 0041). Omit `kind`
 * for every open Panel.
 *
 * The `.weft-dock-panel` prefix is not optional: `data-panel-kind` is also on
 * each Panel's TAB renderer, so a bare `[data-panel-kind]` matches twice per
 * Panel. Counting is the loud failure; the quiet one is worse — the tab comes
 * FIRST in document order, so `querySelector`/`.evaluate` silently measures a
 * 28px tab strip and geometry assertions pass or fail for the wrong reason.
 */
export const dockPanel = (page: Page, kind?: string): Locator =>
  page.locator(
    kind ? `.weft-dock-panel[data-panel-kind="${kind}"]` : '.weft-dock-panel[data-panel-kind]',
  )

/**
 * A dock Panel's header TAB, as Dockview's own `.dv-tab` box.
 *
 * That wrapper — not the `.weft-dock-tab` we render inside it — is the element
 * Dockview marks `draggable` and gives `role="tab"`, and Playwright's synthetic
 * pointer sequence does not reliably promote a mousedown on a descendant into a
 * native HTML5 drag. So both drags and clicks must target this box.
 *
 * NOT `getByTitle('Move <Panel>')`: a standard tab carries no `title` at all.
 * Only the Quick Actions grip has one, and it sits on the inner div, where it
 * does NOT become the `role="tab"` wrapper's accessible name (measured: that
 * name is ""). Its string is `dock_workspace.move_panel` — today "Drag to move
 * <Panel>" — so even a substring match on the old "Move <Panel>" reaches the
 * grip and nothing else.
 */
export const dockTab = (page: Page, kind: string): Locator =>
  page
    .locator('.dv-tab')
    .filter({ has: page.locator(`.weft-dock-tab[data-panel-kind="${kind}"]`) })

/** Drive Dockview with a real pointer gesture. Its drop-zone overlay
 * intentionally covers the underlying target mid-drag, so locator.dragTo's
 * target-actionability retry can wait forever even though a user drop works. */
export async function dragDockTab(
  page: Page,
  source: Locator,
  target: Locator,
  position: DockDropPosition = 'center',
): Promise<void> {
  await source.waitFor({ state: 'visible' })
  await target.waitFor({ state: 'visible' })
  const sourceBox = await source.boundingBox()
  const targetBox = await target.boundingBox()
  if (!sourceBox || !targetBox) throw new Error('dock drag endpoints have no layout box')

  const start = {
    x: sourceBox.x + sourceBox.width / 2,
    y: sourceBox.y + sourceBox.height / 2,
  }
  const inset = 8
  const end = {
    x:
      position === 'left'
        ? targetBox.x + inset
        : position === 'right'
          ? targetBox.x + targetBox.width - inset
          : targetBox.x + targetBox.width / 2,
    y:
      position === 'top'
        ? targetBox.y + inset
        : position === 'bottom'
          ? targetBox.y + targetBox.height - inset
          : targetBox.y + targetBox.height / 2,
  }

  let pressed = false
  try {
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    pressed = true
    await page.mouse.move(end.x, end.y, { steps: 24 })
    await page.mouse.up()
    pressed = false
  } finally {
    if (pressed) await page.mouse.up()
  }
}

/// Wrap an app's close(): once the original close settles, remove the
/// userData dir the driver minted for it and unregister. Idempotent — every
/// call after the first returns the same promise, so double close is safe.
function wrapClose(app: ElectronApplication): () => Promise<void> {
  const original = app.close.bind(app)
  let closing: Promise<void> | null = null
  return () => {
    closing ??= (async () => {
      try {
        await stopJournals.get(app)?.()
        try { await closeProcessTree(processTrees.get(app)!, original) }
        catch (error) {
          const uncaught = uncaughtExceptions(app)
          if (uncaught && error instanceof Error) error.message += `\nUncaught exception in the main process:\n${uncaught}`
          throw error
        }
        const uncaught = uncaughtExceptions(app)
        if (uncaught) throw new Error(`Uncaught exception in the main process:\n${uncaught}`)
      } finally {
        // Graceful close or its forced teardown has finished; remove only the
        // user-data directory this test minted.
        const dir = liveApps.get(app) ?? null
        liveApps.delete(app)
        if (dir && !keepTmp()) removeDir(dir)
      }
    })()
    return closing
  }
}

/// Force only this app's captured process tree down. POSIX group identity is
/// checked against our worker before signalling, including during exit cleanup.
export function forceCloseApp(app: ElectronApplication): void {
  try {
    processTrees.get(app)?.force()
  } catch {
    // Already gone.
  }
}

/// Best-effort sweep when the Playwright worker exits: kill any app a spec
/// forgot to close, then remove every dir the driver minted. 'exit' handlers
/// must be synchronous, so this is forceCloseApp() + rmSync, not an awaited
/// close().
process.on('exit', () => {
  for (const [app, dir] of liveApps) {
    forceCloseApp(app)
    if (dir && !keepTmp()) removeDir(dir)
  }
  if (!keepTmp()) for (const dir of mintedTmpDirs) removeDir(dir)
})

/// Launch the built app over an isolated userData dir. With no
/// `opts.userDataDir` (the default — what almost every spec wants) the driver
/// mints a fresh empty dir for this launch and removes it on close, so bare
/// `launchApp()` boots the pristine built-in Editing baseline, never touches
/// the developer's real profile or another spec's state, and is safe under
/// parallel workers. Pass an explicit `opts.userDataDir` only for a
/// same-userData relaunch: mint the dir with `tmpDir` and hand it to both
/// launches (see the lifecycle comment above).
export async function launchApp(
  opts: { userDataDir?: string; locale?: string; env?: Record<string, string>; appArgs?: readonly string[]; chromiumSwitches?: readonly string[];
    /** Chromium's fake camera and microphone; `audioFile` is a WAV the microphone loops. */
    fakeMedia?: boolean | { audioFile: string } } = {},
): Promise<{ app: ElectronApplication; page: Page }> {
  const locale = opts.locale ?? 'en-US'
  const localeBase = locale.split('-')[0] ?? locale
  const processLocale = `${locale.replace('-', '_')}.UTF-8`
  // Chromium switches must precede the app entry. Otherwise Electron forwards
  // them as application arguments and userData isolation is ignored. Linux
  // Chromium derives navigator.language from the process locale despite
  // --lang, so set both inputs for deterministic accessible names.
  const args = [`--lang=${locale}`, ...GL_SWITCHES, ...(opts.chromiumSwitches ?? [])]
  if (opts.fakeMedia) args.push('--use-fake-device-for-media-stream')
  if (typeof opts.fakeMedia === 'object') args.push(`--use-file-for-fake-audio-capture=${opts.fakeMedia.audioFile}`)
  let mintedUserDataDir: string | null = null
  if (opts.userDataDir) {
    args.push(`--user-data-dir=${opts.userDataDir}`)
  } else {
    mintedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weftcut-e2e-'))
    args.push(`--user-data-dir=${mintedUserDataDir}`)
  }
  // After the entry: what a shell passes the app (a file to open, ADR 0181).
  args.push(MAIN, ...(opts.appArgs ?? []))
  const app = await electron.launch({
    args,
    // The elevated-run notice is a modal dialog; suppress it so it can't block the
    // (often elevated) e2e/CI Electron process. `env` replaces process.env, so
    // spread it to keep PATH etc. that the app needs.
    // Caller-supplied `opts.env` is spread LAST so a spec can inject extra
    // vars (e.g. WEFTCUT_FORCE_HW_LANE for the lane-parameterized preview-hw
    // conformance spec) without disturbing the locale/elevation keys above.
    env: {
      ...process.env,
      LANG: processLocale,
      LANGUAGE: `${locale.replace('-', '_')}:${localeBase}`,
      LC_ALL: processLocale,
      WEFTCUT_SUPPRESS_ELEVATION_NOTICE: '1',
      ...(opts.env ?? {}),
    } as Record<string, string>,
  })
  liveApps.set(app, mintedUserDataDir)
  processTrees.set(app, ownProcessTree(app.process()))
  app.close = wrapClose(app)
  try {
    await recordUncaughtExceptions(app)
    const page = await app.firstWindow({ timeout: 60_000 })
    // Opt-in renderer console tap for wedge diagnosis (local or a CI leg).
    if (process.env.WEFTCUT_E2E_CONSOLE === '1') {
      page.on('console', (msg) => console.log(`[renderer:${msg.type()}] ${msg.text()}`))
      page.on('pageerror', (err) => console.log(`[renderer:pageerror] ${err.message}`))
    }
    await page.waitForLoadState('domcontentloaded')
    await installResourceDiagnostics(app, page)
    stopJournals.set(app, startResourceJournal(page, test.info().outputPath(`resource-lifecycle-${app.process().pid}.jsonl`)))
    return { app, page }
  } catch (e) {
    // Boot failed before the caller got a page: close via the wrapper so the
    // half-launched process and the minted userData dir don't leak.
    await app.close().catch(() => {})
    throw e
  }
}

/// Wait until window.__weftcutTest[name] is a function (the hook surface mounts
/// async after the editor loads). Requires a VITE_WEFTCUT_E2E=1 build.
export async function waitForHook(page: Page, name: string, timeout = 30000): Promise<void> {
  await page.waitForFunction(
    (n) => typeof (window as unknown as { __weftcutTest?: Record<string, unknown> }).__weftcutTest?.[n] === 'function',
    name,
    { timeout },
  )
}

const ELECTRON = createRequire(import.meta.url)('electron') as unknown as string

/// How a bare launch ended: its exit code and signal, or 'still running' once
/// the bound passed (it is then killed), with the tail of its stderr.
export type LaunchEnd = { end: string; stderr: string }

/// Launch a bare process on `userDataDir`, with `appArgs` after the entry, and
/// report how it ended. Only for a launch expected to exit by itself (a second
/// launch on a running profile): Playwright's launcher would wait for a window
/// that never opens.
export function launchExpectingExit(userDataDir: string, boundMs: number, appArgs: readonly string[] = []): Promise<LaunchEnd> {
  // Playwright's Electron launcher adds --no-sandbox on Linux; without it the
  // GitHub Ubuntu runner, which cannot start Chromium's sandbox, kills the
  // process with SIGTRAP before the app's code runs.
  const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : []
  const child = spawn(ELECTRON, [...sandbox, ...GL_SWITCHES, `--user-data-dir=${userDataDir}`, MAIN, ...appArgs], {
    env: { ...process.env, WEFTCUT_SUPPRESS_ELEVATION_NOTICE: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000) })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      resolve({ end: 'still running', stderr })
    }, boundMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ end: signal ? `signal ${signal}` : `code ${code}`, stderr })
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/// Create a workspace + enter the editor via the bootstrap hook.
export async function newProject(
  page: Page,
  opts: {
    parentFolder: string
    name: string
    canvas: { width: number; height: number; fpsNum: number; fpsDen: number }
  },
): Promise<void> {
  await waitForHook(page, 'newProjectAndEnter')
  const r = (await page.evaluate(
    (o) =>
      (window as any).__weftcutTest
        .newProjectAndEnter({ parentFolder: o.parentFolder, name: o.name, canvas: o.canvas })
        .then(() => ({ ok: true }))
        .catch((e: unknown) => ({ ok: false, error: String(e) })),
    opts,
  )) as { ok: boolean; error?: string }
  if (!r.ok) throw new Error('newProjectAndEnter failed: ' + r.error)
}

/// Invoke a backend command through the renderer bridge and return its result.
/// `api.backend.invoke` is the single generic command channel into the
/// main-process router (TS actor for state, Rust for compute) that the renderer
/// and every e2e spec use. Rejects (failing the test) when the command errors.
export async function invokeCmd<T = unknown>(
  page: Page,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return (await page.evaluate(
    ([c, a]) => (window as any).api.backend.invoke(c, a),
    [cmd, args] as const,
  )) as T
}

/// Import a subtitle document into the pool and apply it at time 0 — the two
/// calls an agent makes (ADR 0026). Returns the Subtitle item's media id.
export async function applySubtitleFile(page: Page, path: string): Promise<string> {
  const mediaId = await invokeCmd<string>(page, 'import_media', { path })
  await invokeCmd(page, 'apply_subtitles', { media_id: mediaId })
  return mediaId
}

/// The summary as `project_summary` returns it, typed by the code that builds
/// it (`main/state/summary.ts`): every composition keyed by id, the root named
/// by `root_id`.
export type { CompositionSummary, ProjectSummaryWire }
/// The project fields with the ROOT's timeline spread flat — `s.tracks`,
/// `s.links`, `s.markers`, `s.duration_us` — which is how every spec in this
/// suite reads it: they all edit the root. `composition-scope.spec.ts` is the
/// one that opens a Group, and it reads `compositions` itself.
export type ProjectSummary = ProjectSummaryWire & CompositionSummary
export function flattenRoot<T = ProjectSummary>(s: ProjectSummaryWire): T {
  const root = s.compositions[s.root_id]
  if (!root) throw new Error(`project_summary carries no root composition ${s.root_id}`)
  return { ...s, ...root } as unknown as T
}
export const summary = async (page: Page): Promise<ProjectSummary> =>
  flattenRoot(await invokeCmd<ProjectSummaryWire>(page, 'project_summary', {}))
/// `summary` with the caller's own narrowing, for the specs that declare the
/// handful of fields they read.
export const rootSummary = async <T>(page: Page): Promise<T> =>
  flattenRoot<T>(await invokeCmd<ProjectSummaryWire>(page, 'project_summary', {}))

/// What `TextSprite` did with a Text layer's box, off the live `GizmoProbe` (the
/// `textBoxProbe` hook). Shared because everything ADR 0049 derives — the
/// shrink-to-fit size and the rectangle the glyphs were laid into — exists ONLY
/// here: the project carries the authored size, so no summary can answer "what
/// reached the frame".
export interface TextBoxProbe {
  /// Null on a kind with no box, and before the layer is staged.
  fit: { authoredPx: number; effectivePx: number; overflowing: boolean } | null
  /// The BOX in Fixed mode; the measured glyph block on either auto axis — which
  /// is what makes a line count observable, since at a fixed font size the
  /// block's height is its line count times its leading.
  natural: { w: number; h: number } | null
}

export async function textBoxProbe(page: Page, layerId: string): Promise<TextBoxProbe> {
  await waitForHook(page, 'textBoxProbe')
  const p = (await page.evaluate(
    (id) => (window as unknown as { __weftcutTest: { textBoxProbe(id: string): unknown } }).__weftcutTest.textBoxProbe(id),
    layerId,
  )) as TextBoxProbe | null
  if (!p) throw new Error('textBoxProbe: no preview has registered a gizmo probe')
  return p
}

/// Import `mediaAbsPath` and place it 1:1 at `tStartUs` (default 0) on a fresh
/// track — the `importAndPlaceMedia` hook (same IPC chain the UI uses), without
/// exporting. Returns the new ids + the media's classified kind.
export async function importAndPlaceMedia(
  page: Page,
  args: { mediaAbsPath: string; tStartUs?: number },
  opts: { timeout?: number } = {},
): Promise<{ mediaId: string; layerId: string; kind: string }> {
  await waitForHook(page, 'importAndPlaceMedia')
  const timeout = opts.timeout ?? Math.round(READY_MS * stallScale())
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const r = (await Promise.race([
      page.evaluate(
        (a) => (window as any).__weftcutTest.importAndPlaceMedia(a)
          .then((x: unknown) => ({ ok: true, ...(x as object) }))
          .catch((e: unknown) => ({ ok: false, error: String(e) })),
        args,
      ),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`importAndPlaceMedia did not complete within ${timeout}ms`)), timeout)
      }),
    ])) as { ok: boolean; error?: string; mediaId: string; layerId: string; kind: string }
    if (!r.ok) throw new Error('importAndPlaceMedia failed: ' + r.error)
    return r
  } catch (error) {
    throw new Error(`${String(error)}; resources=${JSON.stringify(await resourceDiagnostics(page))}`, { cause: error })
  } finally { if (timer) clearTimeout(timer) }
}

/// Place an ALREADY-imported media 1:1 at `tStartUs` (default 0) on a fresh
/// track — the placement half of `importAndPlaceMedia`. Lets a spec put N
/// copies of ONE mediaId on the timeline (shared-source scenarios).
export async function placeMediaLayer(
  page: Page,
  args: { mediaId: string; tStartUs?: number },
): Promise<{ layerId: string }> {
  await waitForHook(page, 'placeMediaLayer')
  const r = (await page.evaluate(
    (a) =>
      (window as any).__weftcutTest
        .placeMediaLayer(a)
        .then((x: unknown) => ({ ok: true, ...(x as object) }))
        .catch((e: unknown) => ({ ok: false, error: String(e) })),
    args,
  )) as { ok: boolean; error?: string; layerId: string }
  if (!r.ok) throw new Error('placeMediaLayer failed: ' + r.error)
  return r
}

export interface DriveResult {
  done: { ok: boolean; error?: string }
  lastKind: string | null
  lastDetail: string | null
}

/// What the export is doing, seen from outside the app.
///
/// `pending` is the window before the pipeline announces itself: the export
/// HOOK's own setup (importMedia, addTrack, waitForMediaExportReady — see
/// e2eHook.ts), during which `__weftcutExportState` is either null or STILL
/// HOLDING THE PREVIOUS export's terminal state. That last part is why the
/// probe's terminal test reads `__e2eExportDone` and never the state kind: a
/// repeat-export spec would otherwise see run #1's `complete` and call run #2
/// finished before it started.
type ExportPhase = 'pending' | 'starting' | 'preparing' | 'progress' | 'finalizing'

/// The longest LEGITIMATE gap between two ticks of a phase's cursor — NOT a
/// share of the export's cost.
///
/// That distinction is the whole point of the stall probe. A deadline has to be
/// sized by total work times the slowest runner, which is how `opts.timeout`
/// below reached 170-580 s, and a quantity that large cannot double as a
/// failure detector: a wedged export is indistinguishable from a slow one until
/// it expires. A stall budget is sized by ONE tick, so it stays small however
/// long the export legitimately runs, and it fires within a tick of the wedge.
///
/// Both are kept — the stall probe is the detector, `opts.timeout` the backstop
/// for a wedge that somehow keeps ticking. Scale the whole table with
/// WEFTCUT_E2E_STALL_SCALE (a float) on a machine slower than the CI legs these
/// were measured against; WEFTCUT_E2E_NO_STALL_PROBE=1 disables the probe and
/// restores the old deadline-only wait.
const STALL_MS: Record<ExportPhase, number> = {
  /// Bounded by the hooks' own waits — importMedia plus the readiness wait
  /// (READY_MS). Nothing in here reports sub-progress, so this budget covers a
  /// genuinely blind window, and it must strictly CONTAIN READY_MS: the inner
  /// wait is the detector here, because "decodability/proxy decision never
  /// produced a playback path" names the stuck step and "phase pending stopped
  /// ticking" cannot. It did not contain it before — 120 s outer against a
  /// hardcoded 60 s inner — so the less informative half always won.
  pending: 180_000,
  /// Worker boot through the first encoded frame: no tick until frame 1.
  starting: 90_000,
  /// The readiness gate. `labels` re-ticks as each source resolves, so the gap
  /// to cover is one proxy transcode, not the whole gate.
  preparing: 120_000,
  /// One frame. 4K on a GPU-less leg is seconds, so this is 10x+ margin.
  progress: 60_000,
  /// Sink flush, audio render, mux — none report sub-progress, only the step
  /// name ticks (ExportPanel's FinalizeStep).
  finalizing: 180_000,
}

/// The export hook's own pre-export readiness wait, handed to `exportClip` as
/// `readyTimeoutMs` (see e2eHook.ts). It lives out here rather than in the
/// renderer for one reason: WEFTCUT_E2E_STALL_SCALE is a Node-side env var, and
/// a budget the scale knob cannot reach is a budget that fails first on every
/// machine slower than the CI legs — which is exactly what the hardcoded 60 s
/// did on a 4-worker macOS slice. Same value as `waitMediaExportReady`'s own
/// default for the identical wait; kept strictly under STALL_MS.pending.
const READY_MS = 120_000

/// How long one liveness sample may take before the renderer counts as
/// unresponsive, and how long it may stay that way before that IS the failure.
///
/// Sampling from Node with its own answer deadline — rather than handing the
/// predicate to `page.waitForFunction` — is what separates "renderer alive,
/// counter frozen" from "renderer main thread wedged". It also closes a real
/// hole in the old diagnostic: that `page.evaluate` had no timeout, so a wedged
/// main thread hung the very call meant to report where the export stopped, and
/// the failure degraded into a bare `Test timeout` carrying no state — the one
/// thing these gates exist to tell you (e2e/README.md, per-test timeout budgets).
const SAMPLE_ANSWER_MS = 10_000
const UNRESPONSIVE_MS = 30_000
const SAMPLE_INTERVAL_MS = 500

const stallScale = (): number => {
  const v = Number(process.env.WEFTCUT_E2E_STALL_SCALE)
  return Number.isFinite(v) && v > 0 ? v : 1
}

interface ExportCursor {
  phase: ExportPhase
  /// Anything that CHANGES while the phase is alive. Compared, never parsed.
  cursor: string
  done: { ok: boolean; error?: string } | null
}

/// One liveness sample, with its own answer deadline. Resolves 'no-answer'
/// rather than throwing when the renderer is too busy to reply; a closed page
/// is terminal and rethrows at once, since waiting out UNRESPONSIVE_MS on a
/// dead target would report the wrong cause.
async function sampleExport(page: Page): Promise<ExportCursor | 'no-answer'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      page.evaluate((): ExportCursor => {
        const w = window as unknown as {
          __e2eExportDone?: { ok: boolean; error?: string } | null
          __weftcutExportState?: ExportState | null
        }
        const done = w.__e2eExportDone ?? null
        if (done) return { phase: 'pending', cursor: 'done', done }
        const s = w.__weftcutExportState ?? null
        switch (s?.kind) {
          case 'starting':
            return { phase: 'starting', cursor: 'starting', done: null }
          case 'preparing':
            return { phase: 'preparing', cursor: s.labels.join('|'), done: null }
          case 'progress':
            return { phase: 'progress', cursor: 'f' + String(s.progress.frame), done: null }
          case 'finalizing':
            return { phase: 'finalizing', cursor: s.step, done: null }
          default:
            // null, or a PREVIOUS run's complete/error still on the mirror.
            return { phase: 'pending', cursor: 'pending', done: null }
        }
      }),
      new Promise<'no-answer'>((resolve) => {
        timer = setTimeout(() => resolve('no-answer'), SAMPLE_ANSWER_MS)
      }),
    ])
  } catch (e) {
    if (page.isClosed()) throw e
    return 'no-answer'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/// Best-effort "where did it stop" blob for a failure message. Races its own
/// evaluate so a wedged renderer degrades the diagnostic instead of hanging it.
async function exportDiagnostic(page: Page): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const [blob, resources] = await Promise.all([
      Promise.race([
        page.evaluate(() => {
          const w = window as unknown as {
            __weftcutExportState?: { kind?: string; detail?: string }
            __weftcutExportPerf?: unknown
          }
          return { state: w.__weftcutExportState ?? null, perf: w.__weftcutExportPerf ?? null }
        }).catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5_000) }),
      ]),
      resourceDiagnostics(page),
    ])
    return JSON.stringify({ export: blob ?? { unavailable: 'renderer did not answer within 5s' }, resources })
  } finally { if (timer) clearTimeout(timer) }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const secs = (ms: number) => Math.round(ms / 1000)

/// Fire-and-forget an export hook, then watch it to settlement with a per-phase
/// STALL probe (see STALL_MS) backed by `opts.timeout` as a hard deadline.
/// `hook` defaults to "exportClip"; pass "exportTimeline" for the timeline path.
export async function driveExport(
  page: Page,
  args: Record<string, unknown>,
  opts: { hook?: string; timeout?: number } = {},
): Promise<DriveResult> {
  const hook = opts.hook ?? 'exportClip'
  const timeout = opts.timeout ?? 170000
  // The hook's own pre-export readiness wait is the one budget that lives in
  // the RENDERER, where WEFTCUT_E2E_STALL_SCALE cannot be read — so it is
  // scaled here and passed in. Callers may still pin it explicitly.
  const args_ =
    hook === 'exportClip' && !('readyTimeoutMs' in args)
      ? { ...args, readyTimeoutMs: Math.round(READY_MS * stallScale()) }
      : args
  await waitForHook(page, hook)
  await page.evaluate(
    ({ h, a }) => {
      ;(window as any).__e2eExportDone = null
      ;(window as any).__weftcutTest[h](a)
        .then(() => {
          ;(window as any).__e2eExportDone = { ok: true }
        })
        .catch((e: unknown) => {
          ;(window as any).__e2eExportDone = { ok: false, error: String(e) }
        })
    },
    { h: hook, a: args_ },
  )
  const done =
    process.env.WEFTCUT_E2E_NO_STALL_PROBE === '1'
      ? await awaitExportByDeadline(page, timeout)
      : await awaitExportByLiveness(page, timeout)
  if (!done.ok) done.error = `${done.error ?? 'export failed'}; diag=${await exportDiagnostic(page)}`
  const st = (await page.evaluate(() => {
    const s = (window as any).__weftcutExportState
    return { kind: s?.kind ?? null, detail: s?.detail ?? null }
  })) as { kind: string | null; detail: string | null }
  // What each handle actually decoded (original vs proxy) — the readiness
  // gate's route-corrections are otherwise invisible from a green export.
  const sources = (await page.evaluate(
    () => (window as any).__weftcutExportPerf?.sources ?? null,
  )) as Array<{ mediaId: string; url: string }> | null
  if (sources) console.log(`[e2e] export sources: ${JSON.stringify(sources)}`)
  return { done, lastKind: st.kind, lastDetail: st.detail }
}

/// Poll the export's phase cursor from Node, failing the moment a phase stops
/// ticking rather than when the total budget expires. The three ways out are
/// deliberately distinct failures — stalled, renderer-wedged, and slow-but-
/// alive each want a different fix, and the old single message named none.
async function awaitExportByLiveness(
  page: Page,
  timeout: number,
): Promise<{ ok: boolean; error?: string }> {
  const scale = stallScale()
  const startedAt = Date.now()
  const hardDeadline = startedAt + timeout
  let phase: ExportPhase = 'pending'
  let cursor = 'pending'
  let tickAt = startedAt
  let observedProgress = false
  let unresponsiveSince: number | null = null

  for (;;) {
    const sample = await sampleExport(page)
    const now = Date.now()

    if (sample === 'no-answer') {
      unresponsiveSince ??= now
      if (now - unresponsiveSince >= UNRESPONSIVE_MS) {
        throw new Error(
          `export wedged the RENDERER: no liveness sample answered for ` +
            `${secs(now - unresponsiveSince)}s — the main thread is blocked, not ` +
            `the pipeline slow. Last seen in ${phase} at cursor="${cursor}", ` +
            `${secs(now - startedAt)}s into the export. ` +
            `diag=${await exportDiagnostic(page)}`,
        )
      }
    } else {
      unresponsiveSince = null
      if (sample.done) {
        if (process.env.WEFTCUT_E2E_EXPORT_TRACE === '1') {
          console.log(`[e2e] export ${sample.done.ok ? 'done' : 'FAILED'} at +${secs(now - startedAt)}s`)
        }
        return sample.done
      }
      if (sample.phase !== phase || sample.cursor !== cursor) {
        // Trace PHASE changes only — the cursor ticks once per encoded frame,
        // which would bury the timeline in its own noise.
        if (sample.phase !== phase && process.env.WEFTCUT_E2E_EXPORT_TRACE === '1') {
          console.log(`[e2e] export phase ${phase} -> ${sample.phase} at +${secs(now - startedAt)}s`)
        }
        phase = sample.phase
        cursor = sample.cursor
        tickAt = now
        observedProgress = true
      }
      const budget = Math.round(STALL_MS[phase] * scale)
      if (now - tickAt >= budget) {
        throw new Error(
          `export STALLED in ${phase} for ${secs(now - tickAt)}s (budget ` +
            `${secs(budget)}s) with its cursor frozen at "${cursor}", ` +
            `${secs(now - startedAt)}s into the export. ` +
            `diag=${await exportDiagnostic(page)}`,
        )
      }
    }

    if (now >= hardDeadline) {
      throw new Error(
        `export did not complete within ${timeout}ms ` +
          `(${phase} at cursor="${cursor}"); ` +
          `${observedProgress ? `last observed progress ${secs(now - tickAt)}s ago` : 'no progress observed'}. ` +
          `renderer=${sample === 'no-answer' ? 'unresponsive' : 'responsive'}. ` +
          `diag=${await exportDiagnostic(page)}`,
      )
    }
    await sleep(SAMPLE_INTERVAL_MS)
  }
}

/// The pre-probe wait, kept behind WEFTCUT_E2E_NO_STALL_PROBE=1: one deadline,
/// no liveness. Here so a suspected probe misfire can be ruled out in one run
/// instead of by reverting the helper.
async function awaitExportByDeadline(
  page: Page,
  timeout: number,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const handle = await page.waitForFunction(() => (window as any).__e2eExportDone, undefined, {
      timeout,
      polling: 1000,
    })
    return (await handle.jsonValue()) as { ok: boolean; error?: string }
  } catch (e) {
    throw new Error(`export did not complete within ${timeout}ms; diag=${await exportDiagnostic(page)}`, {
      cause: e,
    })
  }
}
