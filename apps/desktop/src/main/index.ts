import { ExportJobs, exportPathExists, suggestExportName } from "./exportJobs";
import path from 'node:path'
import { closeDiagnostics, diagnosticOwner, previousAppVersion, recordDiagnostic, recordDiagnosticFailure, recordProjectDiagnostic } from './diagnostics'
import { endSession } from './sessionEnd'
import { sourceSignature } from './state/mutations/textCorrection.js'
import { resolvePauseSubject } from './state/pauseSubject.js'
import fs from 'node:fs'
import os from 'node:os'
import { configureResources, backgroundResourcePause, onBackgroundResourceChange, retainRasterDirectories, resourceSnapshot } from './resources.js'
import { configureSkillBundle } from './mcp/skillResources.js'
import { setResourceHolders } from './mcp/faultText.js'
import { installResourceIpc, resolveExportFinalization } from './resourceIpc.js'
import { hydrateResourceAllocation, resourceAllocation } from '../shared/resource-policy.js'
import { MotifError, motifSuperseded } from '../shared/motifs/errors.js'
import { gpuBufferBudget } from './gpuBufferBudget.js'
import { MIB } from '../shared/performance-settings.js'
import type { PerformanceGpuHardware } from '../shared/performance-budgets.js'
import { createLinuxHardwareDiagnostics } from './hardwareDiagnostics.js'
import { createMacDecodeProbe } from './macDecodeProbe.js'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { MONITOR_ACTION_IDS, type ActionId } from '../shared/shortcutDefs.js'
import { RecordingShortcuts } from './systemShortcuts.js'
import { configureLinuxDesktop } from './fileAssociation/appImageRegistration.js'
import { app, globalShortcut, autoUpdater, BrowserWindow, dialog, ipcMain, MessageChannelMain, Menu, nativeImage, nativeTheme, net, Notification, protocol, screen, session, shell, utilityProcess } from 'electron'
import { createHash } from 'node:crypto'
import { MotifCovers } from './motif/covers.js'
import { BITMAP_CANVAS_RUNTIME_SOURCE } from './motif/bitmapCanvasRuntime.js'
import { builtinMotifs } from './motif/authoring.js'
import { loadAllKeys, setKey, onKeyringChecked } from './keys.js'
import electronUpdater from 'electron-updater'
import { createUpdates, macSelfUpdateBlocked } from './updates.js'
import { createUpdateResume } from './updateResume.js'
import { openRequests } from './fileAssociation/openRequests.js'
import { FILE_OPEN_REQUEST_EVENT } from '../shared/fileOpen.js'
import { mediaMimeForExt } from './mediaMime.js'
import { nodeAtomicWriteIo, renameWithRetry, writeFileAtomic } from './atomicWrite.js'
import { VLM_ENDPOINT_KEY_TAG, type VlmDescribeSettings } from '../shared/vlm-config.js'
import { PLAYHEAD_READ_EVENT, PLAYHEAD_REPORT } from '../shared/editorPlayhead.js'
import { EDITOR_UI_ANSWER, EDITOR_UI_ASK_EVENT } from '../shared/editorUi.js'
import { AGENT_CONNECTIONS_CHANNEL, AGENT_CONNECTIONS_EVENT } from '../shared/agent-activity.js'
import { stdioEntry } from '../shared/agentHosts.js'
import { motifProtocolHandler, registerMotifProtocol } from './motif/protocol.js'
import { installMotifCaptureSession } from './motif/captureSession.js'
import { installPerformanceCalibration } from './performanceCalibration.js'
import { MotifCapturer } from './motif/capture.js'
import { loadMotifNative, type MotifMarkerReader, type MotifTextureReader } from './motif/native.js'
import { resolveMotifTuning } from './motif/tuning.js'
import { motifTuningArgument } from '../shared/motifs/tuning.js'
import { setMotifMediaSource } from './motif/mediaProps.js'
import { rasterizeSvg } from './svgRaster.js'
import { MotifCaptureService, parseMotifCaptureControl, parseMotifCaptureRequest, parseMotifPresence } from './motif/captureService.js'
import { UserMotifStore } from './motif/store.js'
import { legacyDraftsNotice } from './motif/legacyResolve.js'
import { PackageRevisions } from './motif/packageRevisions.js'
import { MotifFrameStore } from './motif/frameStore.js'
import { createMotifConsumers } from './motif/consumers.js'
import { MotifReaderService } from './motif/readerService.js'
import { MOTIF_READER_CONNECT, isMotifReaderDiv } from '../shared/motifs/readerProtocol.js'
import type { MotifTextureReadRequest, MotifTextureReadResult } from '../shared/motifs/frameTransport.js'
import { isMotifFrameAddress } from './motif/frameAddress.js'
import { MotifBakeWorkspace, validateBakePlan } from './motif/bakeWorkspace.js'
import { motifColdStart } from './motif/coldStart.js'
import { MOTIF_BAKE_READY_EVENT, type MotifBakePlan } from '../shared/motifs/baking.js'
import { MotifGpuTransport } from './motif/gpuTransport.js'
import { spawnMotifWatcher, watchProjectMotifs, type MotifWatcher, type ProjectMotifWatcher } from './motif/watcher.js'
import { MotifResolver } from './motif/resolver.js'
import { libraryRevisions, MotifTrust, TRUST_FILE } from './motif/trust.js'
import { ProjectMotifStore, type MotifState } from './motif/projectStore.js'
import { builtinAssetDir } from './motif/builtinAssets.js'
import { createSecondary, actOnSecondary, secondaryExists, hardenWindow, restoreGeometry, rememberGeometry, quitWithEditor } from './windows.js'
import { QUIT_SAVE_CHOICES, quitSaveDialog, settleQuitSave } from './quitSave.js'
import { registerScreenPick } from './screenPick.js'
import { registerRecording } from './recording.js'
import type { SecondaryWinOpts } from './windowConfig.js'
import { taskbarProgressArgs } from './taskbarProgress.js'
import { shouldClearApplicationMenu } from './inputPolicy.js'
import { windowsAppIdentity } from './appIdentity.js'
import { installWindowsNotifications } from './windowsNotifications.js'
import { buildApplicationMenuTemplate, sanitizeMenuProjection } from './appMenu.js'
import type { MenuProjection } from '../shared/menu.js'
import type { AppNotice } from '../shared/ipc.js'
import { broadcastEvent } from './broadcast.js'
import { createDeferredLog } from './deferredLog.js'
import { createWorkspaceEventGate } from './workspaceEvents.js'
import type { McpLogEntryInput } from './mcp/withLog.js'
import { ImportDiagnostics } from './importDiagnostics'
import { recordDerivativeJob, recordDerivativePlan, resetDerivativeJobs } from './state/derivative-jobs'
import { IMPORT_DIAGNOSTIC_MILESTONE } from '../shared/import-diagnostics'
import { FontCatalog } from './fonts/catalog.js'
import { ProjectFontStore } from './fonts/projectFonts.js'
import { watchProjectFonts } from './fonts/watcher.js'
import { setMotifFontSource } from './motif/fontProps.js'
import { collectMetrics } from './metrics.js'
import { isAllowed } from './fsGuard.js'
import { pickOutsideInstallFolder, pickOutsideInstallFolderSync } from './installFolder.js'
import { appInstallFolder, refuseInstallFolder } from './installFolderDialog.js'
import { applyDerivativesEvent, applyWorkspacePathsEvent } from './state/jobs-writeback.js'
import { createImportCopies } from './state/importCopies.js'
import { ComputeCancelledError, ComputeJobs } from './compute/jobs.js'
import { COMPUTE_CANCELLED_FIELD, COMPUTE_JOB_CANCEL_CHANNEL, COMPUTE_JOBS_SNAPSHOT_CHANNEL, COMPUTE_REQUEST_ID_ARG } from '../shared/compute-jobs.js'
import { singleMediaForwardArgs, type SingleMediaSources } from './state/single-media-forward.js'
import { EXPORT_PROJECT_CHANNELS, injectProjectArgs } from './state/export-project-forward.js'
import { createAudioFxBaker, exportWindowFromArgs, type AudioFxBaker } from './audioFx/baker.js'
import { createFxCacheLayout, createNodeAudioFxFs, fxCacheRoot } from './audioFx/fxPaths.js'
import { fxWaveformKey } from '../shared/audioEffects/status.js'
import { installViewer } from './playback/viewer.js'
import { videoInspection } from './playback/inspection.js'
import { nativeWorker, videoPaths } from './playback/worker.js'
import { installPreviewGpuIpc } from './previewGpuIpc.js'
import { openPreviewDecode, type PreviewDecodeRequest } from './previewDecode.js'
import { installExportDecodeIpc } from './exportDecode.js'
import { installDecodeSessionIpc, ipcCarrierPort } from './frameCarrier/ipcCarrierPort.js'
import { serveSinkPort } from './exportSinkPort.js'
import { loadNativeDecode } from './native-decode.js'
import { mainWindowGeometryDefaults, MAIN_WINDOW_LABEL } from './mainWindowConfig.js'
import { DEFAULT_LAYOUT_THEME, layoutThemeArgument, readLayoutTheme } from '../shared/layout-theme.js'
import { openPathRobust, revealPathRobust } from './openPath.js'
import {
  planMigration, runCopy, verify, rollback,
  writeMarker, readMarker, clearMarker, deleteOldCopy,
  type MigrationFs,
} from './dataRootMigration.js'
import type { DataRootMigrateResult, DataRootProgress } from '../shared/data-root.js'
import { randomUUID } from 'node:crypto'
import { CONTENT_CATALOG } from '../shared/content-catalog.js'
import { contentPlatformKey } from '../shared/content-download.js'
import { downloadItem, itemStatus, speechAutofillPlan, vlmAutofillPlan, sweepStalePartials, type ContentDeps } from './contentDownload.js'
import { resignInvalidMachO, type ContentSignDeps } from './contentSign.js'
import { ContentQueue } from './contentQueue.js'
import { createModelFeature } from './model-feature.js'
import { createModelDownloads } from './model-downloads.js'
import { PROJECT_FILE } from '../shared/projectFile.js'
import { createExampleProjects, type ExampleProjects } from './exampleProjects.js'
import {
  EXAMPLE_PROJECTS_CANCEL, EXAMPLE_PROJECTS_CHANGED_EVENT, EXAMPLE_PROJECTS_OPEN, EXAMPLE_PROJECTS_REMOVE_DOWNLOAD,
  EXAMPLE_PROJECTS_STATUS, EXAMPLE_PROJECTS_WALKTHROUGH,
} from '../shared/exampleProjects.js'
import { ModelManager } from './model-manager.js'
import { MODEL_EVENTS, isCloudBackend, speechModelLanguages, type ModelUseRequest, type ModelFamily } from '../shared/inference-models.js'
import { stalledEncoderLimitMs } from './exportE2EStall.js'
import { requireNativeAddon } from './nativeAddonLoad.js'

const require_ = createRequire(import.meta.url)
const { Backend, jobsConfigureQuickProxies, guardProcess, releaseProcess } = requireNativeAddon<typeof import('@weftcut/core')>(require_, '@weftcut/core')

let backend: import('@weftcut/core').Backend | null = null
// E2E builds only (exportE2EStall.ts). A production build folds the flag to
// '0', so this is null and the native sink never sees the stand-in request.
const e2eStalledEncoderMs = process.env.WEFTCUT_E2E_BUILD === '1'
  ? stalledEncoderLimitMs(process.env.WEFTCUT_E2E_STALLED_ENCODER_MS) : null
// E2E builds only: a hardware encoder that fails, for the software retry
// (`e2e_failing_hardware_encoder` in native/src/export/videosink.rs).
const e2eFailingHardwareEncoder = process.env.WEFTCUT_E2E_BUILD === '1' && process.env.WEFTCUT_E2E_FAILING_HARDWARE_ENCODER === '1'
const useNativeViewer = !app.isPackaged && ['viewer', 'copy'].includes(process.env.WEFTCUT_NATIVE_VIDEO ?? '')
const sharedViewer = process.platform === 'win32' && process.env.WEFTCUT_NATIVE_VIDEO === 'viewer'
let mainWindow: BrowserWindow | null = null
let layoutTheme = DEFAULT_LAYOUT_THEME
// The one read of WEFTCUT_MOTIF_TUNING (docs/motifs.md#tuning). Every Motif
// module, renderer window and the reader utility gets its values from here.
const motifTuning = resolveMotifTuning(process.env)

/// Forward an `evt:*` event to the renderer, guarding against a native/backend
/// callback firing during teardown. `mainWindow?.` only catches null — a window
/// that has been DESTROYED (app closing) is still a non-null reference, and
/// `.webContents.send()` on it (or even reading `.webContents`) throws
/// "Object has been destroyed". For the async backend / native-decode event
/// relays that throw is uncaught and surfaces as a main-process error dialog —
/// especially visible in e2e, which launches and closes the app rapidly. No-op
/// once the window (or its webContents) is gone.
function emitToRenderer(event: string, payload: unknown): void {
  // Ahead of the guard: an export or an agent call goes on while the window is
  // gone, and an open companion page still shows it.
  companionHub?.observe(event, payload)
  const w = mainWindow
  if (!w || w.isDestroyed()) return
  const wc = w.webContents
  if (wc.isDestroyed()) return
  wc.send('evt:' + event, payload)
}

/// A second launch on this profile (entry.ts holds the single-instance lock)
/// and a notification click both land here. Before the main window exists
/// there is nothing to raise: it opens in front on its own.
function bringMainWindowForward(): void {
  const w = mainWindow
  if (!w || w.isDestroyed()) return
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
}
app.on('second-instance', bringMainWindowForward)
// A file the OS asks to open waits in the inbox until the window takes it
// (ADR 0181); before the window exists there is no one to tell, and it takes
// the request once it starts.
openRequests.subscribe(() => {
  bringMainWindowForward()
  emitToRenderer(FILE_OPEN_REQUEST_EVENT, null)
})
// The MCP host is started after `backend.init()`, but the closures that reach
// it (the TS actor host's resource-list relay) are built BEFORE the host
// exists. Hold it module-scoped and set it right after `startMcpHost` resolves.
let mcpHostRef: import('./mcp/index.js').McpHost | null = null
// The companion page's state and the editor's bridge to it. Module-scoped for
// `emitToRenderer` and the main window's lifecycle, which both predate it.
let companionHub: import('./companion/hub.js').CompanionHub | null = null
let tsHost: import('./state/ts-actor-host.js').TsActorHost | null = null
// The clip-compute job registry (ADR 0121). Module-scoped for the `onEvent`
// closure's sake, like `tsHost`: native phase events route to it, and it is
// built after the Backend that emits them.
let computeJobs: ComputeJobs | null = null
// Audio-effect bake orchestrator (ADR 0063). Module-scoped for the same reason
// as `tsHost`: the `backend:invoke` handler and the before-quit hook both reach
// it, and it does not exist until whenReady has built the actor it subscribes to.
let audioFxBaker: AudioFxBaker | null = null
let motifWatcher: MotifWatcher | null = null
// The open project's `Motifs/` watch, attached again on every project switch.
let projectMotifWatcher: ProjectMotifWatcher | null = null
// Built in whenReady once the native readers exist; module-scoped for the MCP
// host, which starts before it, and for before-quit. `motifCaptureClosed`
// records a before-quit that ran first, so a capturer built after it is shut
// at once.
let motifCapturer: MotifCapturer | null = null
let motifCaptureClosed = false
let motifBakes: MotifBakeWorkspace | null = null
let workspaceAdmissionOpen = false
// Held at module scope so the before-quit handler can flush the debounced
// Workspace-layout write before the process exits.
let workspaceStore: import('./workspace.js').WorkspaceStore | null = null
// Same reason, plus createWindow() reads it — and createWindow is also invoked
// from `app.on('activate')` (macOS re-open) with no arguments, so the store
// cannot be threaded in as a parameter. Null until whenReady constructs it;
// window creation happens later in that same closure, so the main window always
// sees it. A null store degrades to "no geometry memory", never to a crash.
let windowGeometryStore: import('./windowGeometry.js').WindowGeometryStore | null = null
// The content download queue, module-scoped so before-quit can abort the
// in-flight transfer (its partial stays; the persisted queue resumes it next boot).
let contentQueue: ContentQueue | null = null

const isDev = !!process.env['ELECTRON_RENDERER_URL']

// App-level startup notices the renderer PULLS on mount via the `app:notices`
// IPC (see AppNotice in src/shared/ipc.ts). Collected here at startup, fetched
// when the renderer is ready — a pull model, because a push send loses any
// notice emitted before the renderer subscribes.
const startupNotices: AppNotice[] = []

// GPU identity for the HW capability lane: vendor/device/driver — a
// driver update or GPU swap invalidates every cached HW verdict. `getGPUInfo`
// payload shape varies by Electron version — the `catch -> 'gpu:unknown'`
// guard makes a shape change degrade to "cache never hits," not a crash.
async function hwEnvKey(): Promise<string> {
  try {
    const info = (await app.getGPUInfo('basic')) as {
      gpuDevice?: { vendorId?: number; deviceId?: number; driverVersion?: string }[]
    }
    const d = info.gpuDevice?.[0]
    return `gpu:${d?.vendorId ?? 0}:${d?.deviceId ?? 0}:${d?.driverVersion ?? 'unknown'}`
  } catch {
    return 'gpu:unknown'
  }
}

/// (Re)install the macOS application menu from the renderer's latest
/// projection — null before its first sync, i.e. the menu on show while the
/// window is still loading. Chosen items travel back as `menu:action`, which the
/// renderer runs through the same handler map `useShortcuts` dispatches into.
function installApplicationMenu(projection: MenuProjection | null): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildApplicationMenuTemplate({
        projection,
        appName: app.getName(),
        dispatch: (actionId, byAccelerator) => {
          // The menu's chords fire whichever window has focus. Cmd+W in the
          // Performance Monitor is not a request to close the project.
          const focused = BrowserWindow.getFocusedWindow()
          if (byAccelerator && focused && focused !== mainWindow) return
          emitToRenderer('menu:action', { actionId })
        },
      }),
    ),
  )
}

// An MCP `ToolResult` reduced to what the renderer channel promised: these tools
// answer with a single JSON text block, so the carrier is peeled off here and the
// wrapper in `renderer/ipc/index.ts` types the payload directly.
//
// Falls back rather than throws — a text block that is not JSON is handed over as
// the string it is, and an unrecognised envelope as itself. A tool whose result
// shape changes should surface as a type error at the wrapper, not as a parse
// crash in the dispatcher.
function toolResultPayload(result: unknown): unknown {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | null)?.content
  const first = content?.[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') return result
  try {
    return JSON.parse(first.text)
  } catch {
    return first.text
  }
}

// DRM render nodes (/dev/dri/renderD*) for VAAPI device enumeration (issue #5
// Block C, User Story 9): libva's default device selection picks the wrong GPU
// on a multi-GPU machine, so the resolver probes each node explicitly. Sorted
// for a stable probe order; [] off Linux or when the dir is absent (a
// non-VAAPI platform simply enumerates no devices, so the VAAPI lane is
// skipped even if somehow advertised).
function enumerateDrmRenderNodes(): string[] {
  try {
    return fs
      .readdirSync('/dev/dri')
      .filter((n) => n.startsWith('renderD'))
      .sort()
      .map((n) => `/dev/dri/${n}`)
  } catch {
    return []
  }
}

function syncMainWindowMinimumSize(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  const bounds = win.getBounds()
  const area = screen.getDisplayMatching(bounds).workArea
  const { minWidth, minHeight } = mainWindowGeometryDefaults(layoutTheme, area)
  const [oldWidth, oldHeight] = win.getMinimumSize()
  if (oldWidth !== minWidth || oldHeight !== minHeight) {
    win.setMinimumSize(minWidth, minHeight)
  }
  // Larger presets may require growth; smaller presets only release the floor.
  // Maximized/fullscreen windows keep their state and are checked on restore.
  if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return
  const current = win.getBounds()
  if (bounds.width >= minWidth && bounds.height >= minHeight
    && current.width >= minWidth && current.height >= minHeight) return
  const width = Math.max(current.width, minWidth)
  const height = Math.max(current.height, minHeight)
  win.setBounds({
    x: Math.max(area.x, Math.min(current.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(current.y, area.y + area.height - height)),
    width, height,
  })
}

async function createWindow(): Promise<BrowserWindow> {
  // Last session's position/size, validated against the monitors attached RIGHT
  // NOW (windowGeometry.ts). Spread into the constructor rather than applied
  // after — `show: true` below means a post-construction setBounds() would be a
  // visible jump. Unusable saved geometry falls back to the selected preset,
  // bounded by the primary display's logical work area.
  const savedBounds = windowGeometryStore?.get(MAIN_WINDOW_LABEL)?.bounds
  const display = savedBounds ? screen.getDisplayMatching(savedBounds) : screen.getPrimaryDisplay()
  const defaults = mainWindowGeometryDefaults(layoutTheme, display.workArea)
  const geometry = restoreGeometry(windowGeometryStore, MAIN_WINDOW_LABEL, defaults)
  const win = new BrowserWindow({
    x: geometry.x,
    y: geometry.y,
    width: geometry.width,
    height: geometry.height,
    // Restored only on macOS, where the green traffic light can also LEAVE
    // fullscreen; see sanitizeGeometry on why Win/Linux never restores it.
    // LANDMINE: spread in only when actually TRUE. Passing `fullscreen: false`
    // (the value on every normal launch) makes Electron DISABLE the window's
    // fullscreen capability outright — isFullScreenable() goes false and the
    // green stoplight degrades to a plain zoom, silently losing native
    // fullscreen. Verified on Electron 42: omitting the key gives a
    // fullscreenable window, passing `false` or even `undefined` does not.
    ...(geometry.fullScreen ? { fullscreen: true as const } : {}),
    // Restates the default, so the trap above can't creep back in via another
    // option; the e2e window-chrome spec guards the resulting capability.
    fullscreenable: true,
    minWidth: defaults.minWidth,
    minHeight: defaults.minHeight,
    // Every UNPACKAGED run — `electron-vite dev`, `npm run preview`, Playwright
    // e2e and the perf scripts launching out/main/index.js — executes the bare
    // electron.exe, whose window/Alt-Tab icon is Electron's default. The PACKAGED
    // app gets its icon from electron-builder (embedded in the exe + installer —
    // see electron-builder.yml), and build/ is not bundled into the app, so point
    // at the raster master whenever we are not packaged: the repo tree is on disk
    // in all of those cases. Gated on app.isPackaged rather than the dev-server
    // env var (isDev), which only `electron-vite dev` sets — the e2e/perf launches
    // used to fall through and show the Electron atom.
    // NOTE (Windows): this decides the window/Alt-Tab icon. The TASKBAR button
    // may ignore it — once the AppUserModelID set below matches a Start Menu
    // shortcut, the shell draws that app record's cached icon instead.
    ...(app.isPackaged ? {} : { icon: path.join(import.meta.dirname, '../../build/icon.png') }),
    // Show immediately. A frameless (`frame:false`) window combined with
    // `show:false` + a deferred `ready-to-show` show does NOT reliably surface
    // on Windows (ready-to-show may not fire) — the window stays hidden. With a
    // set backgroundColor there's no white flash, so show on create.
    show: true,
    // Titlebar strategy is platform-split so the green stoplight behaves like a
    // native app on macOS:
    //   • macOS — `titleBarStyle: 'hidden'` hides the bar but KEEPS the native
    //     traffic lights (red/amber/green) in the top-left. With `fullscreenable`
    //     left at its default (true), the green button enters the native
    //     fullscreen Space ("its own screen") with the system animation, exactly
    //     like a native app — no custom wiring needed. The renderer suppresses
    //     its own caption glyphs on macOS (see WindowControls / platform.ts) and
    //     insets its titlebars to clear the traffic lights.
    //   • Windows / Linux — a fully frameless window; the renderer draws its own
    //     titlebar (app-header / startup-titlebar / agent-titlebar) + caption
    //     buttons, since those platforms have no traffic-light equivalent.
    // trafficLightPosition centres the buttons in our slim caption bars instead
    // of the taller macOS default. The buttons occupy a 14px-tall band whose TOP
    // is `y` (measured on Electron 42; fractional values round to whole points),
    // so centring in a bar of height H means y = (H - 14) / 2. H here is the
    // renderer's shared chrome band, --app-chrome-height in app.css — 42.5px,
    // .app-header's content-driven height, which the startup strip and the
    // agent-mode row take too — giving y = 14. Chromium then reports
    // env(titlebar-area-height) as 2y + 14 = 42px, and the band's centre is
    // always exactly half of that, so the invariant is simply "bar height ==
    // env(titlebar-area-height)". One number for all three bars, so this y has
    // to match it. The e2e window-chrome spec fails if they drift apart.
    // titleBarOverlay exposes the button geometry to CSS as
    // env(titlebar-area-*), which is how the renderer insets its titlebars —
    // Chromium updates those in lockstep with the native frame, including at the
    // START of the leave-fullscreen animation (~500ms before Electron's
    // 'leave-full-screen' fires), so the title never overlaps the reappearing
    // buttons. macOS ONLY: on Windows the same flag makes the OS draw its own
    // caption buttons on top of our <WindowControls/>.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 13, y: 14 }, titleBarOverlay: true }
      : { frame: false }),
    backgroundColor: '#0a0a0a',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.js'),
      // Theme the splash's first frame; settings hydration lands after it.
      additionalArguments: [layoutThemeArgument(layoutTheme), motifTuningArgument(motifTuning), ...(useNativeViewer ? ['--native-video-viewer'] : [])],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })

  // BrowserWindow has no `maximized` constructor option, so this is the one
  // restored field that must be applied after the fact. Kept in the SAME tick as
  // the constructor (nothing below awaits before the content loads) so Chromium
  // has not painted a frame at the un-maximized size yet — no visible snap.
  if (geometry.maximized) win.maximize()

  mainWindow = win
  hardenWindow(win)
  // Start tracking moves/resizes. Wired after the restore above so the initial
  // maximize() doesn't bounce straight back into the store. `geometry` is passed
  // back in as the deadband baseline — without it the window grows a few pixels
  // on every launch (windowGeometry.ts, BOUNDS_DEADBAND_PX).
  rememberGeometry(win, MAIN_WINDOW_LABEL, windowGeometryStore, geometry)
  win.on('move', syncMainWindowMinimumSize)
  win.on('unmaximize', syncMainWindowMinimumSize)
  win.on('leave-full-screen', syncMainWindowMinimumSize)
  win.on('restore', syncMainWindowMinimumSize)
  screen.on('display-metrics-changed', syncMainWindowMinimumSize)
  screen.on('display-added', syncMainWindowMinimumSize)
  screen.on('display-removed', syncMainWindowMinimumSize)
  win.on('closed', () => {
    screen.removeListener('display-metrics-changed', syncMainWindowMinimumSize)
    screen.removeListener('display-added', syncMainWindowMinimumSize)
    screen.removeListener('display-removed', syncMainWindowMinimumSize)
  })

  // The renderer draws its own caption buttons (frameless window); their
  // maximize/restore glyph cares only about maximize-STATE transitions, not
  // every resize tick. Emit on maximize/unmaximize only — the external paths
  // (drag-region double-click, Win+arrow, drag-to-top) all funnel through these
  // — and carry the state so the renderer needn't round-trip back to read it.
  const sendMaximizeState = () =>
    win.webContents.send('evt:window:maximize-changed', { isMaximized: win.isMaximized() })
  win.on('maximize', sendMaximizeState)
  win.on('unmaximize', sendMaximizeState)

  // The titlebar ✕ (window:close IPC), Alt+F4, the macOS red button and the
  // taskbar all land here, and this — not `window-all-closed` below — is what
  // quits.
  quitWithEditor(win)
  // Back from elsewhere, where the user may have changed a pool file or a
  // derivative: the summary says so if they did (ADR 0153).
  win.on('focus', () => { void tsHost?.poolFiles.refresh() })

  // Forward the fullscreen state so the renderer can drop its self-drawn window
  // edge (base.css .app-window-fullscreen) while the window owns the screen.
  // NOT used for the macOS traffic-light inset: these events land only AFTER the
  // fullscreen animation finishes, so driving the inset off them left the title
  // overlapping the reappearing buttons for the length of the exit animation.
  // That inset now reads env(titlebar-area-x) instead (titleBarOverlay above).
  const sendFullscreenState = () =>
    win.webContents.send('evt:window:fullscreen-changed', { isFullscreen: win.isFullScreen() })
  win.on('enter-full-screen', sendFullscreenState)
  win.on('leave-full-screen', sendFullscreenState)

  // Capture renderer console messages to stdout for diagnostics
  diagnosticOwner(win.webContents.id)
  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    console.log(`[renderer:${level}] ${message} (${sourceId}:${lineNumber})`)
  })
  // Log the primary failure before transport teardown: otherwise a black
  // window only leaves secondary disposed-frame/texture-release errors.
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[renderer:gone] reason=${details.reason} exitCode=${details.exitCode}`)
    companionHub?.editorGone()
  })
  // A reload replaces the document, and the companion bridge with it, without
  // a detach. Same-document and subframe navigations leave it in place.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) companionHub?.editorGone()
  })
  win.on('closed', () => companionHub?.editorGone())
  // A minimized editor paints about once a second, and so does the companion
  // picture; the page says so rather than look frozen.
  win.on('minimize', () => companionHub?.windowChanged())
  win.on('restore', () => companionHub?.windowChanged())
  win.on('hide', () => companionHub?.windowChanged())
  win.on('show', () => companionHub?.windowChanged())

  if (isDev) {
    await win.loadURL(process.env['ELECTRON_RENDERER_URL']!)
  } else {
    await win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'))
  }

  void warnIfElevatedWindows(win)

  return win
}

/// Whether THIS process runs at Windows High integrity (i.e. "Run as
/// administrator"). The High Mandatory Level integrity SID (S-1-16-12288) appears
/// in the token's group list only when elevated, and the SID — unlike the group's
/// display name — is locale-independent. Uses `whoami` (always on PATH) rather
/// than a native Win32 dependency.
function isElevatedWindows(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('whoami', ['/groups'], { windowsHide: true }, (err, stdout) => {
      resolve(!err && stdout.includes('S-1-16-12288'))
    })
  })
}

/// One-shot startup notice: when WeftCut runs elevated on Windows, Windows UIPI
/// blocks file drag-drop from the (Medium-integrity) Explorer into this
/// (High-integrity) process — the drag never reaches the renderer, so drop-import
/// silently dies. Surface it instead of leaving a confusing no-op. The dialog is
/// suppressed under e2e/CI (which often run elevated) so it can't block automation.
async function warnIfElevatedWindows(win: BrowserWindow): Promise<void> {
  if (process.platform !== 'win32') return
  if (process.env['WEFTCUT_SUPPRESS_ELEVATION_NOTICE']) return
  if (!(await isElevatedWindows())) return
  if (win.isDestroyed()) return
  const zh = app.getLocale().toLowerCase().startsWith('zh')
  await dialog.showMessageBox(win, {
    type: 'info',
    noLink: true,
    buttons: ['OK'],
    title: zh ? '正在以管理员身份运行' : 'Running as administrator',
    message: zh ? '拖放导入已被禁用' : 'Drag-and-drop import is disabled',
    detail: zh
      ? 'Windows 会阻止把文件从资源管理器拖放到以管理员身份运行的应用。要启用拖放,请以普通方式(不要"以管理员身份运行")重新启动 WeftCut。你仍可使用"导入媒体…"按钮导入。'
      : 'Windows blocks dragging files from File Explorer into an app that runs as administrator. To enable drag-and-drop, relaunch WeftCut normally (not "Run as administrator"). You can still import with the "Import media…" button.',
  })
}

if (process.platform === 'linux' && app.isPackaged) {
  void configureLinuxDesktop(app, process.env)
    ?.catch((error: unknown) => console.warn('[file-association] AppImage registration failed', error))
}

if (process.platform === 'darwin') {
  // Electron 44's CoreAudio Tap can return a dead track and prompt at Start.
  // ScreenCaptureKit shares the screen grant requested when the dialog opens.
  // LANDMINE — Electron 45 drops this flag upstream: system audio then always
  // goes through the Tap, behind its own "System Audio Recording" permission,
  // and a denied grant is an ended track with no error.
  const disabled = app.commandLine.getSwitchValue('disable-features')
  app.commandLine.appendSwitch('disable-features', [disabled, 'MacCatapLoopbackAudioForScreenShare'].filter(Boolean).join(','))
}

void app.whenReady().then(async () => {
  // Windows taskbar identity and notification clicks (ADR 0163). Without an
  // explicit AUMID a run groups under generic "electron.exe" and won't adopt
  // our window icon.
  if (process.platform === 'win32') {
    const stamp = installWindowsNotifications({
      setAppUserModelId: (id) => app.setAppUserModelId(id),
      setToastActivatorCLSID: (id) => app.setToastActivatorCLSID(id),
      shortcutExists: (lnk) => fs.existsSync(lnk),
      readShortcutLink: (lnk) => shell.readShortcutLink(lnk),
      updateShortcutLink: (lnk, details) => shell.writeShortcutLink(lnk, 'update', details),
      handleActivation: (callback) => Notification.handleActivation(() => callback()),
      registerActivator: () => { Notification.isSupported() },
    }, {
      identity: windowsAppIdentity(app.isPackaged),
      // The path Electron's own toast shortcut takes, and the one NSIS writes
      // for a per-user install: <Programs>\<productName>.lnk.
      installerShortcut: app.isPackaged
        ? path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${app.getName()}.lnk`)
        : null,
      onActivation: bringMainWindowForward,
    })
    if (stamp === 'failed') recordDiagnostic('windows-notifications', 'could not stamp the toast activator CLSID on the Start Menu shortcut')
  }

  // WeftCut's UI is dark-only (base.css pins `color-scheme: dark`), so declare
  // that to the OS instead of inheriting the system appearance. macOS draws the
  // traffic lights through the WINDOW's appearance, and its light-chrome
  // INACTIVE state is a dark grey disc meant for a light titlebar — invisible
  // against our #0a0a0a caption, so an unfocused window looked like it had no
  // buttons at all on a light-mode host. `color-scheme` can't reach them: it
  // only governs what Chromium paints, not NSWindow's own controls. Set before
  // the first window (and before any native menu/dialog) so nothing paints
  // light first; it also carries the dark appearance into native menus, sheets,
  // and the file picker.
  nativeTheme.themeSource = 'dark'

  // App-global (not per-window): Electron's DEFAULT application menu never goes
  // live on any platform — Windows/Linux get no menu at all, macOS the explicit
  // one from ./appMenu. Either way dev reload/DevTools/fullscreen come from
  // hardenWindow's before-input-event seam, so dev and prod share one code path.
  if (shouldClearApplicationMenu(process.platform)) Menu.setApplicationMenu(null)
  else installApplicationMenu(null)

  // Bundled ffmpeg: ffmpeg-sidecar resolves "ffmpeg" via PATH when no binary sits
  // adjacent to the exe (ffmpeg_sidecar::paths::ffmpeg_path). Prepend the packaged dir so the
  // in-process addon spawns OUR static build, not a system one. Dev (unpackaged)
  // has no bundled dir → falls back to system/auto-download as before.
  const ffmpegDir = app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg')
    : path.join(import.meta.dirname, '../../resources/ffmpeg', process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux')
  const ffmpegBin = path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  if (fs.existsSync(ffmpegBin)) {
    process.env.PATH = ffmpegDir + path.delimiter + (process.env.PATH ?? '')
    console.log(`[main] bundled ffmpeg on PATH: ${ffmpegBin}`)
    // ffmpeg-sidecar's ffmpeg_path() prefers a binary ADJACENT to the Electron
    // exe over anything on PATH (paths.rs sidecar_path), so a stale sidecar
    // auto-download dropped there used to silently shadow the controlled build
    // above — the "sidecar version uncontrolled" trap (issue #5 / issue #7
    // boundary #7). The native resolver (native/src/ffmpeg) now REFUSES an
    // exe-adjacent binary whenever a PATH build is reachable, so the shadow can
    // no longer win a spawn. Still warn: it means the machine is misconfigured,
    // and anything resolving ffmpeg outside that owner would trip on it.
    const adjacent = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    if (fs.existsSync(adjacent)) {
      console.warn(`[main] WARNING: ${adjacent} sits beside the Electron binary; it is REFUSED in favour of the version-pinned sidecar (${ffmpegBin}), but remove it — it should not be there.`)
    }
  }

  // Fs adapter shared by every TS-owned config store. The stores save with one
  // writeFile call and no temp+rename of their own, so that call must be the
  // atomic write. Constructed here (ahead of its later consumers) because the
  // app-settings store and the data-root resolver both need it BEFORE the
  // Backend cache dir and UserMotifStore are built below.
  const atomicFs = {
    exists: (p: string) => fs.existsSync(p),
    readFile: (p: string) => fs.readFileSync(p, 'utf8'),
    writeFile: (p: string, t: string) => writeFileAtomic(nodeAtomicWriteIo, p, t),
    mkdirp: (d: string) => { fs.mkdirSync(d, { recursive: true }) },
  }
  // App-level prefs store — persists <userData>/app_settings.json. This is the
  // SINGLE owner of app_settings.json (the resolver and every later consumer
  // reuse this instance; no second parse anywhere).
  const { createAppSettingsStore } = await import('./app-settings.js')
  const { hydratePerformanceSettings } = await import('../shared/performance-settings.js')
  let performanceGpu: PerformanceGpuHardware | null = null
  try {
    const probe = (require_('@weftcut/core') as { gpuHardwareInfo?: () => PerformanceGpuHardware }).gpuHardwareInfo
    performanceGpu = probe?.() ?? null
  } catch (error) { console.warn('[performance] GPU capacity unavailable:', error) }
  // Machine/build provenance is local-only. A driver/device change invalidates
  // the old test's applicability without deleting its report or manual budgets.
  const gpuIdentity = await app.getGPUInfo('basic').then(info => {
    const gpu = info as { gpuDevice?: unknown; auxAttributes?: { driverVendor?: unknown; driverVersion?: unknown } }
    return { devices: gpu.gpuDevice, driverVendor: gpu.auxAttributes?.driverVendor, driverVersion: gpu.auxAttributes?.driverVersion }
  }).catch(() => null)
  const performanceMachineId = createHash('sha256').update(JSON.stringify({
    platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model,
    memory: os.totalmem(), gpu: gpuIdentity, previewGpu: performanceGpu && { name: performanceGpu.name, memory: performanceGpu.dedicatedMemoryMib }, electron: process.versions.electron,
  })).digest('hex')
  let updatePreferenceChanged = () => {}
  // Automatic temporary cache space follows the size of the open Workspace's
  // disk, whose Cache/ it governs; before one opens, the profile disk stands in.
  const diskMiB = (stats: fs.StatsFs) => Math.floor(stats.blocks * stats.bsize / MIB)
  let cacheDiskMiB: number | undefined
  try { cacheDiskMiB = diskMiB(fs.statfsSync(app.getPath('userData'))) } catch { /* unknown: automatic floor */ }
  const appSettings = createAppSettingsStore({
    fs: atomicFs,
    path: path.join(app.getPath('userData'), 'app_settings.json'),
    dir: app.getPath('userData'),
    totalMemoryMiB: Math.floor(os.totalmem() / MIB),
    cores: os.availableParallelism(),
    diskMiB: () => cacheDiskMiB,
    gpuMemoryMiB: performanceGpu?.dedicatedMemoryMib,
    machineId: performanceMachineId, appVersion: app.getVersion(),
    onCommitted: settings => {
      updatePreferenceChanged()
      layoutTheme = readLayoutTheme(settings.layout_theme)
      syncMainWindowMinimumSize()
      hydrateResourceAllocation(settings.resource_allocation)
      configureResources(settings.resource_allocation!)
      jobsConfigureQuickProxies(settings.build_quick_proxies_on_import)
      hydratePerformanceSettings(settings.performance,
      !settings.performance_policy || settings.performance_policy.decode === 'tested' && settings.performance_test_compatible
        ? settings.performance_calibration : null, !!settings.performance_policy)
    },
  })
  const initialAppSettings = appSettings.get()
  layoutTheme = readLayoutTheme(initialAppSettings.layout_theme)
  hydrateResourceAllocation(initialAppSettings.resource_allocation)
  configureResources(initialAppSettings.resource_allocation!)
  jobsConfigureQuickProxies(initialAppSettings.build_quick_proxies_on_import)
  // A busy refusal said as a sentence names its holders from the live ledger.
  setResourceHolders(() => resourceSnapshot().holders ?? [])
  const measureCacheDisk = (workspace: string) => void fs.promises.statfs(workspace).then(stats => {
    // A later Workspace measures its own disk; the same disk changes nothing.
    if (wsCache !== workspace || diskMiB(stats) === cacheDiskMiB) return
    cacheDiskMiB = diskMiB(stats)
    const settings = appSettings.get()
    hydrateResourceAllocation(settings.resource_allocation)
    configureResources(settings.resource_allocation!)
    emitToRenderer('app_settings:changed', settings)
  }).catch(error => console.warn('[resources] disk size unavailable:', error))
  installResourceIpc((status) => recordDiagnostic('resources', JSON.stringify(status)), {
    prepare: owner => motifGpu?.close(owner),
    retire: (owner, id) => motifGpu?.closeExport(owner, id),
  })
  hydratePerformanceSettings(initialAppSettings.performance,
    !initialAppSettings.performance_policy || initialAppSettings.performance_policy.decode === 'tested' && initialAppSettings.performance_test_compatible
      ? initialAppSettings.performance_calibration : null, !!initialAppSettings.performance_policy)

  // Speech-backend config store — persists <userData>/speech_config.json (NON-
  // secret: preferred engine + each local engine's binary/model/device/threads).
  // The OpenAI API key stays in safeStorage (keys.ts); this is its non-secret
  // sibling (ADR 0036). Single owner — `getSpeech`'s per-call snapshot and the
  // Settings IPC intercepts below reuse this instance.
  const { createSpeechConfigStore, toSpeechBackendSnapshot, toVoiceoverArgs } = await import('./speech-config.js')
  const speechConfig = createSpeechConfigStore({ fs: atomicFs, path: path.join(app.getPath('userData'), 'speech_config.json'), dir: app.getPath('userData') })
  let models: ModelManager | undefined
  let exampleProjects: ExampleProjects | undefined

  // Video-understanding (VLM) backend config store — <userData>/vlm_config.json,
  // the non-secret sibling of the endpoint key. Like speech's (ADR 0036), VLM
  // config is injected per-call into describe_clip / media://{id}/description
  // (stateless, ADR 0024) via the provider passed to startMcpHost below.
  const { createVlmConfigStore, modelProfileToVlmSnapshot } = await import('./vlm-config.js')
  const vlmConfig = createVlmConfigStore({ fs: atomicFs, path: path.join(app.getPath('userData'), 'vlm_config.json'), dir: app.getPath('userData') })

  // Resolve the user-configurable data root BEFORE the Backend cache dir
  // (`new Backend(...)` below) and UserMotifStore are constructed — both take
  // their paths from it. A configured-but-unavailable root surfaces a blocking
  // native dialog here (no main window yet), so the sync Electron
  // dialog/picker are used.
  const { resolveDataRoot } = await import('./dataRoot.js')
  const dataRoot = resolveDataRoot({
    userDataDir: app.getPath('userData'),
    settings: appSettings,
    fs: {
      mkdirp: (d: string) => { fs.mkdirSync(d, { recursive: true }) },
      writeFile: (p: string, t: string) => fs.writeFileSync(p, t, 'utf8'),
      rm: (p: string) => { fs.rmSync(p, { force: true }) },
    },
    join: path.join,
    showUnavailableDialog: (unavailableRoot) => {
      const zh = app.getLocale().toLowerCase().startsWith('zh')
      const idx = dialog.showMessageBoxSync({
        type: 'error',
        noLink: true,
        buttons: zh ? ['重新选择…', '退出'] : ['Re-set…', 'Quit'],
        defaultId: 0,
        cancelId: 1,
        title: zh ? '数据文件夹不可用' : 'Data folder unavailable',
        message: zh ? 'WeftCut 无法访问已配置的数据文件夹' : "WeftCut can't reach its data folder",
        detail: zh
          ? `路径:\n${unavailableRoot}\n\n该磁盘可能未挂载、被删除或权限被撤销。请重新选择一个位置,或退出。`
          : `Path:\n${unavailableRoot}\n\nThe drive may be unmounted, deleted, or its permission revoked. Choose a new location, or quit.`,
      })
      return idx === 0 ? 'reset' : 'quit'
    },
    pickDirectory: () => {
      const zh = app.getLocale().toLowerCase().startsWith('zh')
      return pickOutsideInstallFolderSync(appInstallFolder, () => {
        const picked = dialog.showOpenDialogSync({
          title: zh ? '选择数据文件夹' : 'Choose a data folder',
          properties: ['openDirectory', 'createDirectory'],
        })
        return picked && picked.length > 0 ? picked[0] : null
      }, () => refuseInstallFolder(null))
    },
    exit: () => app.exit(0),
  })
  console.log(`[main] data root: ${dataRoot.dataRoot} (motifs=${dataRoot.motifsDir}, cache=${dataRoot.cacheDir}, downloads=${dataRoot.downloadsDir})`)

  // Construct + init the Backend before creating the window
  const workspaceEvents = createWorkspaceEventGate()
  let importDiagnostics: ImportDiagnostics | undefined
  const importCopies = createImportCopies(async () => {
    const entries = JSON.parse(await backend!.invoke('import_queue_list', '{}')) as unknown
    return Array.isArray(entries) ? entries : []
  })
  backend = new Backend(
    app.getPath('userData'),
    dataRoot.cacheDir,
    (_err: Error | null, msg: string) => {
      if (!msg) return
      const message = JSON.parse(msg)
      const { event } = message
      if (!workspaceEvents.accept(message.payload)) return
      const payload = event === 'import:queue' && message.payload?.entries
        ? message.payload.entries : message.payload
      if (event === 'import:queue' && Array.isArray(payload)) importCopies.observe(payload)
      if (event === 'import:diagnostic' || event === 'import:diagnostic-plan') {
        importDiagnostics?.native(event, payload)
        // A media card reads the plan too: a quick proxy it leaves out is not coming.
        if (event === 'import:diagnostic-plan') recordDerivativePlan(payload)
        return
      }
      if (event === 'media:job_complete' || event === 'media:job_error' || event === 'import:complete' || event === 'import:error') {
        importDiagnostics?.native(event, payload)
      }
      // What an agent reads of the derivative jobs (media cards, refusals):
      // the job events reach no MCP session themselves.
      if (event === 'media:job_started' || event === 'media:job_complete' || event === 'media:job_error') recordDerivativeJob(event, payload)
      // A failed job may have removed the file its item's slot names, with no
      // write-back to say so: a stale conform is deleted before it is made
      // again, an output made from changed bytes is discarded (jobs/mod.rs).
      if (event === 'media:job_error' && typeof payload?.media_id === 'string') tsHost?.poolFiles.recheck(payload.media_id)
      // How a conform job ended answers the audio-fx baker's ask for it:
      // `ensure_conform` itself resolves once the job is queued.
      if ((event === 'media:job_complete' || event === 'media:job_error') && payload?.kind === 'conform' && typeof payload.media_id === 'string') {
        audioFxBaker?.conformJobEnded(payload.media_id, event === 'media:job_error' ? String(payload.error) : null)
      }
      if (event === 'log:entry') recordProjectDiagnostic(payload)
      // A clip-compute job's phase: the registry owns it and publishes its own
      // `compute_jobs:changed` to the renderer, so the raw event goes no further.
      if (event === 'compute:job_phase') {
        computeJobs?.phase(payload)
        return
      }
      // A pack or unpack's bytes: the packer owns the run and publishes its
      // own `project-pack:progress`, naming the file and the kind of run.
      if (event === 'project_pack:progress') {
        tsHost?.packer?.nativeProgress(payload)
        return
      }
      // `media:derivatives` write-back: apply the derivative patch to the TS
      // actor instead of forwarding to the renderer. tsHost is module-scoped
      // (set later); the closure captures it by reference.
      if (event === 'media:derivatives') {
        // Synchronous (jobs-writeback is statically imported — type-only deps, no
        // eager actor construction) so the TSFN callback stays sync and can't race
        // a concurrent handleInvoke via a deferred microtask. The apply fn logs (not
        // throws) on MediaNotFound; the try/catch guards any other throw so it can't
        // surface as an unhandled rejection.
        if (tsHost) {
          try { applyDerivativesEvent(tsHost.actor, payload as never) }
          catch (e) { console.warn('[main] media:derivatives write-back threw', e) }
          return
        }
        // tsHost not constructed yet (boot window) — fall through is defensive
      }
      // `media:workspace_paths` write-back: the background import-copy job's
      // path/hash result. Same seam shape as media:derivatives — apply to the
      // TS actor instead of forwarding to the renderer.
      if (event === 'media:workspace_paths') {
        if (tsHost) {
          try { applyWorkspacePathsEvent(tsHost.actor, payload as never, proof => emitToRenderer('media:source-relocated', proof), p => fs.rmSync(p, { force: true })) }
          catch (e) { console.warn('[main] media:workspace_paths write-back threw', e) }
          return
        }
        // tsHost not constructed yet (boot window) — fall through is defensive
      }
      emitToRenderer(event, payload)
    },
  )
  await backend.init()
  console.log('[main] backend init OK')

  // Optional native-decode component (level-0 gate). Every session's messages
  // go to the session's own port; the component emits no events.
  const nd = loadNativeDecode()
  if (!nd.backend) {
    console.warn('[main] native-decode component unavailable:', nd.reason)
    startupNotices.push({ level: 'info', code: 'native_decode_unavailable' })
  }
  const ndBackend = (): NonNullable<typeof nd.backend> => {
    if (!nd.backend) throw new Error('native-decode component unavailable')
    return nd.backend
  }

  // The keyring is checked where a key is encrypted or decrypted (keys.ts), so
  // its notice appears when the user first saves or uses a cloud key rather
  // than at launch. A dismissal of it lasts the session only: the startup prune
  // below forgets it whenever launch itself did not need the keyring.
  onKeyringChecked((available) => {
    const at = startupNotices.findIndex((n) => n.code === 'keyring_unavailable')
    const standing = at >= 0
    if (standing !== available) return // already in step
    if (available) startupNotices.splice(at, 1)
    else {
      console.warn('[main] OS keyring unavailable — cloud API keys cannot be saved or read.')
      startupNotices.push({ level: 'warn', code: 'keyring_unavailable' })
    }
    emitToRenderer('app:notices', startupNotices)
  })

  // One-shot: an endpoint key an older build wrote to vlm_config.json in
  // PLAINTEXT moves into safeStorage and is scrubbed from the file, ahead of
  // the first `getVlm()` / Settings read below. No-op on every launch after
  // the first, and on every profile that never had one. Without a keyring the
  // key cannot be kept; the user enters it again once one is available.
  const legacyVlmKey = vlmConfig.takeLegacyEndpointKey()
  if (legacyVlmKey) {
    try { setKey(VLM_ENDPOINT_KEY_TAG, legacyVlmKey) } catch (error) { console.warn('[main] legacy VLM endpoint key not moved:', error) }
  }

  // Nothing to push into the backend: speech keys and local paths travel with
  // each call, merged by `getSpeech` below (ADR 0036).

  // Construct the motif store + resolve the built-in dir once at boot.
  // Both are passed to the protocol handler and the capturer so neither
  // needs the backend.
  const motifStore = new UserMotifStore(dataRoot.motifsDir, {
    revisions: new PackageRevisions(path.join(dataRoot.cacheDir, 'motif-revisions.json'), app.getVersion()),
    trash: (target) => shell.trashItem(target),
  })
  // Before anything lists or hashes a package: a legacy `target` file is a
  // package file once the store no longer hides it, and an installed Motif
  // is read only from its version folders.
  motifStore.upgrade()
  // An older release's drafts stay where they were, listed nowhere: one
  // notice says so and how to bring one into a project.
  const draftsNotice = legacyDraftsNotice(motifStore)
  if (draftsNotice) startupNotices.push(draftsNotice)
  const motifBuiltinDir = builtinAssetDir()
  // Built-in Motif sources, loaded once (manifest, page and files).
  const motifBuiltins = builtinMotifs(motifBuiltinDir)
  // Which project Motif revisions may run here (spec § Trust): every revision
  // a project store sees is judged as it is seen, and the resolver serves no
  // other.
  const motifTrust = new MotifTrust(path.join(dataRoot.motifsDir, TRUST_FILE), () => libraryRevisions(motifStore, motifBuiltins))
  app.once('will-quit', () => motifTrust.flush())
  // What every `motif://` host serves; its project follows the open workspace
  // (`setMotifProject`).
  const motifResolver = new MotifResolver(motifStore, motifBuiltins, motifTrust)
  // One `motif:` handler for the editor's session and the capture hosts' own.
  const motifHandler = motifProtocolHandler(motifResolver)
  motifResolver.onRevisionSeen((_id, revision, cause, base) => motifTrust.seen(revision, cause, base))
  let motifProjectDir: string | null = null
  /** A project Motif's folder changed on disk: a new revision of one the
   *  project records is a recorded edit; anything else is its status alone. */
  const projectMotifChanged = (id: string, state: MotifState): void => {
    tsHost?.motifFolderChanged(id, state)
    emitToRenderer('motifs:changed', {})
  }
  /** Points the resolver and the `Motifs/` watch at the workspace in `dir`. */
  const setMotifProject = (dir: string | null): void => {
    if (dir === motifProjectDir) return
    motifProjectDir = dir
    projectMotifWatcher?.close()
    projectMotifWatcher = null
    const project = dir === null ? null : new ProjectMotifStore(dir, { revisions: motifStore.revisions })
    motifResolver.setProject(project)
    if (project) projectMotifWatcher = watchProjectMotifs(project, projectMotifChanged)
  }
  // `media` props resolve against the open project's pool; video frames are kept here.
  setMotifMediaSource(() => (tsHost?.actor.snapshot().media_pool ?? null) as never, path.join(dataRoot.cacheDir, 'motif-media'))
  // One face catalog for the app: the open project's `Fonts/` and the system
  // fonts (ADR 0176). Motif hosts are served its faces.
  const fontCatalog = new FontCatalog({ recordFile: path.join(dataRoot.cacheDir, 'font-records.json'), generation: app.getVersion() })
  setMotifFontSource({ catalog: fontCatalog })

  // TS actor host: constructed unconditionally; must start BEFORE startMcpHost so
  // the actor (the sole owner of project state — it serves every MCP state view and
  // injects the slice each Rust compute call needs) is ready before any MCP read can
  // run. mcpResourcesChanged uses mcpHostRef (optional), so the host wires up
  // cleanly before the MCP host exists.
  const [{ createTsActorHost }, { initEval }] = await Promise.all([
    import('./state/ts-actor-host.js'),
    import('./state/snap.js'),
  ])

  // The TS actor snaps frame edges via the wasm eval leaf (snap.ts → renderer/eval).
  // Main MUST initialize it once at boot before the actor handles any command
  // (snap.ts contract).
  await initEval()

  // Node fs adapter — satisfies both OrchestratorFs and AutosaveFs. Their
  // `writeFile` replaces the project file whole, so it is the atomic write.
  const nodeFs = {
    exists: (p: string) => fs.existsSync(p),
    readFile: (p: string) => fs.readFileSync(p, 'utf8'),
    writeFile: (p: string, t: string) => writeFileAtomic(nodeAtomicWriteIo, p, t),
    mkdirp: (d: string) => { fs.mkdirSync(d, { recursive: true }) },
    copyFile: (s: string, d: string) => fs.copyFileSync(s, d),
    readdir: (d: string) => fs.readdirSync(d) as string[],
    rm: (p: string) => { fs.rmSync(p, { force: true }) },
    rename: (from: string, to: string) => renameWithRetry(nodeAtomicWriteIo, from, to),
  }

  // A regular file's size and whole-second mtime, null when none is there.
  // No-throw for a missing path: cheaper than a thrown ENOENT everywhere, and
  // than existsSync on Windows.
  const fileStat = (s: fs.Stats | undefined) => (s?.isFile() ? { size: s.size, mtimeSecs: Math.floor(s.mtimeMs / 1000) } : null)
  const statFile = (p: string) => { try { return fileStat(fs.statSync(p, { throwIfNoEntry: false })) } catch { return null } }
  const poolFs = {
    stat: statFile,
    // The callback form: fs.promises.stat costs the main thread several times
    // as much per call, which a focus refresh pays once per pool path.
    statAsync: (p: string) => new Promise<ReturnType<typeof fileStat>>((resolve) => fs.stat(p, (error, s) => resolve(error ? null : fileStat(s)))),
  }

  // Directory-scan/stat/rename shell for the open-time media relink self-heal.
  const relinkFs = {
    exists: (p: string) => fs.existsSync(p),
    walk: (root: string) => {
      const found: { segments: string[]; abs: string; size: number }[] = []
      const visit = (d: string, segments: string[]) => {
        let entries: fs.Dirent[]
        try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (e.name.startsWith('.') || e.name.endsWith('.tmp')) continue
          const abs = path.join(d, e.name)
          // Dirent types come from lstat: a symlink is neither a file nor a
          // folder here, so the walk never leaves Media/.
          if (e.isDirectory()) visit(abs, [...segments, e.name])
          else if (e.isFile()) {
            const s = statFile(abs)
            if (s) found.push({ segments: [...segments, e.name], abs, size: s.size })
          }
        }
      }
      visit(root, [])
      return found
    },
    statFile,
    rename: (from: string, to: string) => {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
    },
  }

  // Napi facade for workspace bookkeeping — delegates workspace/job ops to the
  // Backend instance; recents ops delegate to the TS recents store.
  const napiFacade = {
    commitWorkspace: (p: string) => backend!.commitWorkspace(p),
    pushRecent: (p: string, n: string) => recents.push(p, n),
    setLastNewProjectParent: (p: string) => recents.setLastNewProjectParent(p),
    enqueueJobsForMedia: (j: string) => backend!.enqueueJobsForMedia(j, workspaceEvents.requireCurrent()),
    hydrateDerivatives: (j: string) => backend!.hydrateDerivatives(j, workspaceEvents.requireCurrent()),
  }

  // Workspace dir cache — seeded once at boot; refreshed after each persistence call
  // (the orchestrator calls commitWorkspace itself before replaceState, so by the time
  // open/saveAs/newWorkspace resolves wsCache must reflect the NEW workspace so that
  // autosave sees the right dir).
  let wsCache: string | null = null
  // The Motif reader utility follows the same generation and root as
  // `currentMotifStore()`; it is created with the Motif services below.
  let motifReader: MotifReaderService | null = null
  try {
    wsCache = JSON.parse(await backend!.invoke('workspace_dir', '{}')) as string | null
  } catch { /* no workspace at cold boot */ }
  if (wsCache) measureCacheDisk(wsCache)
  setMotifProject(wsCache)

  // Holds MCP LogBus rows produced before a workspace exists — chiefly the host's
  // `listening` row, emitted at app.whenReady(). See ./deferredLog.ts.
  const deferredLog = createDeferredLog()

  /** Direct LogBus emit. NOT the ts-actor-host `emitLog` seam: its type carries
   *  no op_id/op_state, which is why the content-download producer invokes
   *  log_emit directly too (`docs/status-log.md`). Swallows — a logging
   *  failure must never fail the call that produced the row. */
  const emitLogEntry = (entry: Omit<McpLogEntryInput, 'category'> & { category: { kind: 'Mcp' | 'Import' } }): void => {
    const generation = entry.category.kind === 'Import' ? workspaceEvents.current() : undefined
    if (generation === null) return
    try { void backend!.invoke('log_emit', JSON.stringify({ input: entry, expectedGeneration: generation })).catch(() => {}) } catch { /* no bus */ }
  }
  importDiagnostics = new ImportDiagnostics({ emit: emitLogEntry, send: emitToRenderer, version: process.env.WEFTCUT_BUILD_VERSION ?? app.getVersion() })

  // Wrap napiFacade.commitWorkspace to also refresh wsCache as a side effect —
  // the orchestrator calls it before replaceState, so by the time any post-open
  // handler runs, wsCache already holds the new path.
  const napiFacadeWithCache = {
    ...napiFacade,
    commitWorkspace: async (p: string) => {
      const previous = workspaceEvents.current()
      workspaceEvents.beginTransition()
      motifReader?.workspaceChanged()
      motifBakes?.reset()
      // Native commit can schedule a sweep before the incoming actor/catalog
      // is ready. Protect its existing cache until main has accepted a plan.
      retainRasterDirectories([path.join(p, 'Cache', 'raster')])
      try {
        const generation = await napiFacade.commitWorkspace(p)
        workspaceEvents.activate(generation)
        importCopies.reset()
        emitToRenderer('import:queue', [])
      } catch (error) {
        if (previous !== null) workspaceEvents.activate(previous)
        motifReader?.workspaceChanged()
        throw error
      }
      wsCache = p
      setMotifProject(p)
      motifReader?.workspaceChanged()
      measureCacheDisk(p)
      // Replay AFTER wsCache is set, so every replayed row takes the direct path
      // and cannot re-queue itself, and after the commit resolves, because that
      // is the call that installs this workspace's LogBus.
      deferredLog.flush(emitLogEntry)
    },
    endWorkspace: async () => {
      workspaceEvents.beginTransition()
      motifReader?.workspaceChanged()
      motifBakes?.reset()
      const generation = await backend!.endWorkspace()
      workspaceEvents.activate(generation)
      importCopies.reset()
      wsCache = null
      setMotifProject(null)
      motifReader?.workspaceChanged()
      emitToRenderer('import:queue', [])
    },
  }

  /** The peaks file `detect_pauses` reads for one subject Audio layer: the
   *  effect chain's baked sibling when that bake is the one the mixer is
   *  playing and its waveform has landed on disk, else `null` for the media's
   *  own (spec Decision 11) — the same rule the timeline waveform follows, so
   *  the bands can never disagree with the picture under them.
   *
   *  `resolveWaveformKey` rather than `ready.peaks_path` straight: it is the
   *  baker's own answer to "is this artifact still on disk", so an evicted
   *  sibling falls back here exactly as it does for a tile fetch. The
   *  `ready.sig === desired_sig` gate is what keeps a stale bake out — its
   *  peaks describe audio the user is no longer hearing. */
  const peaksPathFor = (subjectLayerId: string): string | null => {
    const state = audioFxBaker?.snapshot()[subjectLayerId]
    const ready = state?.ready
    if (!ready || ready.sig !== state.desired_sig || ready.peaks_path === null) return null
    return audioFxBaker?.resolveWaveformKey(fxWaveformKey(ready.media_hash, ready.sig.slice(0, 16))) ?? null
  }

  // Rust compute facade for the native-compute → TS-write hybrids:
  // Rust probes/hashes/parses (no actor write); the TS host applies the write.
  const computeFacade = {
    probeMedia: (p: string, importId?: string) => backend!.probeMedia(p, workspaceEvents.requireCurrent(), importId),
    hashMediaSource: (p: string, importId?: string) => backend!.hashMediaSource(p, workspaceEvents.requireCurrent(), importId),
    parseSubtitles: (body: string, format: string | null) => backend!.parseSubtitles(body, format),
    // The selected voiceover provider and its key, injected here, the one
    // place every synthesis passes (the dialog's and the agent's).
    synthesizeSpeechCompute: (argsJson: string) => backend!.synthesizeSpeechCompute(
      JSON.stringify({ ...(JSON.parse(argsJson) as Record<string, unknown>), ...getVoiceover() })),
    analyzeShotsFloor: (mediaJson: string) => backend!.analyzeShotsFloor(mediaJson),
    reduceShotReport: (reportJson: string, sensitivity: number, minShotUs: number, inUs: number, outUs: number) =>
      backend!.reduceShotReport(reportJson, sensitivity, minShotUs, inUs, outUs),
    shotFloorReportCached: (mediaJson: string) => backend!.shotFloorReportCached(mediaJson),
    shotFloorSensitivity: () => backend!.shotFloorSensitivity(),
    shotDefaultOpts: () =>
      JSON.parse(backend!.shotDefaultOpts()) as import('./state/hybrids.js').ShotDefaultOpts,
    // Not a bare napi method like the shot entries above: `detect_pauses` is
    // a clip-compute TOOL, and its subject + media + peaks slice is resolved by
    // `callClipComputeTool` — the very function the agent's call and the
    // renderer's read channel go through. One call site is the point: a second
    // resolution here would be a second answer to "which clip plays this", and
    // the waveform-not-ready refusal has to read identically on every path.
    //
    // `tsHost` is resolved LAZILY because this facade is built before the host
    // exists; by the time a hybrid can run, it does. The import is local for
    // the same chunking reason the renderer's dispatch states below — a
    // top-level one would pull the MCP SDK into the entry chunk.
    detectPauses: async (args: { layer_id: string; threshold_db?: number; min_pause_us?: number }) => {
      if (!tsHost) throw new Error('detect_pauses: the project actor is not started yet')
      const { callClipComputeTool } = await import('./mcp/server.js')
      // The two engine seams belong to transcribe/describe; a peaks read picks
      // no model, so they take their defaults and only the peaks one is passed.
      const result = await callClipComputeTool(
        backend!, tsHost, 'detect_pauses', { ...args }, undefined, undefined, peaksPathFor,
      )
      return toolResultPayload(result) as import('./state/hybrids.js').DetectPausesResult
    },
  }

  // Per-workspace view state — resolves the workspace dir per call; no-op pre-workspace.
  const { createViewStateStore } = await import('./view-state.js')
  const viewState = createViewStateStore({ fs: atomicFs, join: path.join })
  // Per-workspace export settings — opaque JSON, renderer owns the schema.
  const { createExportSettingsStore } = await import('./export-settings.js')
  const exportSettings = createExportSettingsStore({ fs: atomicFs, join: path.join })
  // Per-user keybinding overrides — persists <userData>/keybindings.json.
  const { createKeybindingsStore } = await import('./keybindings.js')
  const recordingShortcuts = new RecordingShortcuts(globalShortcut)
  const keybindings = createKeybindingsStore({
    change: (keys, write) => recordingShortcuts.change(keys, write),
    onChanged: keys => {
      broadcastEvent(BrowserWindow.getAllWindows(), 'keybindings:changed', keys)
      emitToRenderer('recording:shortcut', recordingShortcuts.confirmed())
    },
    fs: atomicFs,
    path: path.join(app.getPath('userData'), 'keybindings.json'),
    dir: app.getPath('userData'),
  })
  // App-level Workspace document (Dock arrangement) — persists
  // <userData>/workspaces.json. Debounced writes; flushed on quit (below).
  const { createWorkspaceStore } = await import('./workspace.js')
  const workspace = createWorkspaceStore({ fs: atomicFs, path: path.join(app.getPath('userData'), 'workspaces.json'), dir: app.getPath('userData') })
  workspaceStore = workspace
  // Window position/size memory — persists <userData>/window_geometry.json.
  // Must be constructed BEFORE createWindow() below (it reads the saved rect to
  // build the BrowserWindow options). Debounced writes; flushed on window close
  // and on quit. e2e launches mint a fresh userData dir per app (see
  // e2e/electron/helpers/driver.ts), so specs always get the centered default.
  const { createWindowGeometryStore } = await import('./windowGeometry.js')
  windowGeometryStore = createWindowGeometryStore({
    fs: atomicFs,
    path: path.join(app.getPath('userData'), 'window_geometry.json'),
    dir: app.getPath('userData'),
  })
  // Recent-projects list + startup prefs — persists <userData>/recents.json.
  const { createRecentsStore } = await import('./recents.js')
  const recents = createRecentsStore({
    fs: atomicFs,
    path: path.join(app.getPath('userData'), 'recents.json'),
    dir: app.getPath('userData'),
    installFolder: appInstallFolder,
  })
  // Machine capability cache (ADR 0030; docs/preview.md §Decode engine) —
  // persists <userData>/decode_capability.json. Keyed by (lane, format class),
  // invalidated per-lane when its envKey changes (SW: ffmpeg version).
  const { createDecodeCapabilityStore, classKeyOf, resolveHwLane, coalesceHwLaneResolution } = await import('./decode-capability.js')
  const decodeCapability = createDecodeCapabilityStore({
    fs: atomicFs,
    path: path.join(app.getPath('userData'), 'decode_capability.json'),
    dir: app.getPath('userData'),
  })

  const exportJobs = new ExportJobs({ host: () => tsHost, send: emitToRenderer,
    exportPreferences: () => appSettings.get(),
    generation: () => workspaceEvents.requireCurrent(),
    native: async (channel, args) => JSON.parse(await backend!.invoke(channel, JSON.stringify(args))),
  });
  computeJobs = new ComputeJobs({
    call: (name, argsJson) => backend!.mcpCallTool(name, argsJson),
    cancel: (jobId) => backend!.cancelComputeJob(jobId),
    send: emitToRenderer,
  })
  // The open project's `Fonts/`: what it draws with is copied in. Edits reach
  // it through the host (`fonts`); the exclusion list is written back through
  // the actor's unrecorded settings op.
  const fontStore = new ProjectFontStore({
    catalog: fontCatalog,
    fs: fs.promises,
    join: path.join,
    basename: path.basename,
    trash: (file) => shell.trashItem(file),
    recordExcluded: (list) => tsHost!.actor.setExcludedFonts(list),
    emitLog: (entry) => { void backend!.invoke('log_emit', JSON.stringify({ input: entry })).catch(() => {}) },
    changed: () => broadcastEvent(BrowserWindow.getAllWindows(), 'project-fonts:changed', {}),
    indexChanged: () => broadcastEvent(BrowserWindow.getAllWindows(), 'fonts:index', fontCatalog.index()),
    progress: (progress) => emitToRenderer('project-fonts:progress', progress),
    watch: watchProjectFonts,
    systemScan: () => fontCatalog.scanSystem(),
  })
  // The system scan runs once, in the background. Until it lands no font is
  // reported missing and the taste view resolves no style font slot.
  void fontCatalog.scanSystem().then(() => fontStore.systemScanned()).catch((err) => console.warn('[fonts] system font scan failed', err))
  let fontFamilies: { revision: number; families: ReadonlySet<string> } | null = null
  const catalogFamilies = (): ReadonlySet<string> | null => {
    const { revision, complete } = fontCatalog.index()
    if (!complete) return null
    if (fontFamilies?.revision !== revision) fontFamilies = { revision, families: new Set(fontCatalog.listFamilies().map((f) => f.toLowerCase())) }
    return fontFamilies.families
  }
  // `project://playhead`: asked of the editor window per read, never pushed.
  const { PlayheadReader } = await import('./mcp/playheadView.js')
  const playheadReader = new PlayheadReader({
    ask: (message) => {
      const w = mainWindow
      if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return false
      w.webContents.send('evt:' + PLAYHEAD_READ_EVENT, message)
      return true
    },
  })
  // `project://ui` and `show_walkthrough`: asked of the editor window too.
  const { EditorUi } = await import('./mcp/editorUi.js')
  const editorUi = new EditorUi({
    ask: (message) => {
      const w = mainWindow
      if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return false
      w.webContents.send('evt:' + EDITOR_UI_ASK_EVENT, message)
      return true
    },
  })
  let viewer: ReturnType<typeof installViewer> | undefined
  let inspection: ReturnType<typeof videoInspection> | undefined
  tsHost = createTsActorHost({
    exportJobs,
    installFolder: appInstallFolder,
    trash: (target) => shell.trashItem(target),
    readEditorPlayhead: () => playheadReader.read(),
    editorUi: { read: () => editorUi.read(), walkthrough: (client, steps) => editorUi.walkthrough(client, steps) },
    fontFamilies: catalogFamilies,
    fonts: fontStore,
    // Built-in style packages ride beside the built-in Motifs (electron-builder
    // extraResources); user packages live in the data root.
    styleDirs: {
      builtin: app.isPackaged ? path.join(process.resourcesPath, 'styles', 'builtin') : path.join(import.meta.dirname, '../../src/shared/styles/builtin'),
      user: path.join(dataRoot.dataRoot, 'taste', 'styles'),
    },
    computeJobs,
    onWorkspaceChanging: () => {
      viewer?.stop()
      void inspection?.suspend()
      exportJobs.forgetRenderer();
      workspaceAdmissionOpen = false
      emitToRenderer('project:workspace-changing', {})
      importDiagnostics?.reset()
      resetDerivativeJobs()
      audioFxBaker?.suspend()
      motifBakes?.reset()
    },
    beginImport: () => importDiagnostics!.begin(),
    onWorkspaceOpened: () => {
      audioFxBaker?.reset()
      // commitWorkspace precedes async media relinking and actor replacement.
      // Do not pair the new directory/generation with the outgoing project.
      workspaceAdmissionOpen = tsHost?.openedProject()?.dir === wsCache
      if (workspaceAdmissionOpen) {
        void inspection?.resume()
        motifBakes?.sync()
        // Opening can fail before actor replacement, restoring the same
        // project/generation without a project:changed notification. A ready
        // event redeclares demand into the freshly reset preparation module.
        emitToRenderer(MOTIF_BAKE_READY_EVENT, {
          generation: workspaceEvents.requireCurrent(), projectId: tsHost!.actor.snapshot().project_id,
        })
      }
    },
    send: (event, payload) => emitToRenderer(event, payload),
    mcpResourcesChanged: () => mcpHostRef?.notifyResourceListChanged(),
    poolFs,
    fs: nodeFs,
    relinkFs,
    contentFs: fs.promises,
    join: path.join,
    packNative: {
      invoke: (cmd, argsJson) => backend!.invoke(cmd, argsJson),
      cancelComputeJob: (jobId) => backend!.cancelComputeJob(jobId),
    },
    freeBytes: async (dir) => { const st = await fs.promises.statfs(dir); return st.bavail * st.bsize },
    appVersion: app.getVersion(),
    napi: napiFacadeWithCache,
    compute: computeFacade,
    enqueueWorkspaceCopy: (id, p) => backend!.enqueueWorkspaceCopy(id, p, workspaceEvents.requireCurrent()),
    importCopies,
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    rasterizeSvg: (p) => rasterizeSvg(p, path.join(dataRoot.cacheDir, 'svg-import')),
    statPath: (p) => {
      try {
        const st = fs.statSync(p)
        const kind = st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other'
        // Opened, not `access`ed: on Windows `accessSync(R_OK)` reads the
        // read-only ATTRIBUTE and never the ACL, so a file the process may not
        // read would pass and fail later inside the probe with the OS's own
        // locale text. Directories are not opened for read.
        let readable = true
        if (kind === 'file') {
          let fd: number | undefined
          try { fd = fs.openSync(p, 'r') } catch { readable = false } finally { if (fd !== undefined) fs.closeSync(fd) }
        }
        return { kind, readable }
      } catch { return null }
    },
    realPath: (p) => { try { return fs.realpathSync.native(p) } catch { return p } },
    // Volume + file number, so the volume decides which spellings are one
    // file. A file system that reports no file number (some network shares
    // answer 0) is compared by its real path instead.
    fileKey: (p) => {
      try {
        const s = fs.statSync(p, { bigint: true })
        return s.ino === 0n ? `path:${fs.realpathSync.native(p)}` : `${s.dev}:${s.ino}`
      } catch { return null }
    },
    workspaceDir: () => wsCache,
    emitLog: (entry) => { void backend!.invoke('log_emit', JSON.stringify({ input: entry })) },
    motifResolver,
    motifTrust,
    // The capturer is made later; untrusting before it exists has no host to retire.
    onTrustRevoked: () => motifCapturer?.trustRevoked(),
    rewatchProjectMotif: (id) => projectMotifWatcher?.forget(id),
    motifStore,
    motifBuiltins,
    appSettings,
    viewState,
    exportSettings,
    keybindings,
    recents,
    workspace,
  })
  const videoDeps = {
    actor: tsHost.actor,
    ...videoPaths(path.join(import.meta.dirname, '../..')),
    probe: async (file: string) => {
      const item: import('./state/model.js').MediaItem = JSON.parse(await backend!.probeMedia(file, workspaceEvents.requireCurrent()))
      return item.metadata.video ?? null
    },
  }
  if (!app.isPackaged && process.env.WEFTCUT_NATIVE_VIDEO === '1') {
    inspection = videoInspection({
      ...videoDeps, open: nativeWorker(videoDeps.binary, videoDeps.dlls), playhead: () => playheadReader.read(),
      report: frame => console.log('[native-video]', frame ?? 'unsupported snapshot'),
    })
    app.once('will-quit', () => { void inspection?.dispose() })
  }
  tsHost.start()
  console.log('[main] TS state actor authoritative; MCP host starting')

  // One JSON round trip to a stateless Rust bake primitive. `args` is `unknown`
  // rather than a record so each call site's own wire shape (snake_case, as the
  // four bake channels deserialize) types itself.
  const audioFxCall = async <T>(channel: string, args: unknown): Promise<T> =>
    JSON.parse(await backend!.invoke(channel, JSON.stringify(args))) as T

  // Audio-effect bakes (ADR 0063). Constructed after the host because it
  // subscribes to the actor immediately; the cache root is resolved PER CALL
  // because it moves with the workspace, so a layout captured here would name
  // files in the previous project's cache.
  audioFxBaker = createAudioFxBaker({
    actor: tsHost.actor,
    backend: {
      measureConformRms: (a) => audioFxCall('measure_conform_rms', a),
      bakeAudioFx: (a) => audioFxCall('bake_audio_fx', a),
      cancelAudioFx: (a) => audioFxCall('cancel_audio_fx', a),
      buildPeaksForVconf: (a) => audioFxCall('build_peaks_for_vconf', a),
      ensureConform: async (item) => { await audioFxCall('ensure_conform', { item }) },
    },
    cacheLayout: createFxCacheLayout({
      cacheRoot: () => fxCacheRoot(wsCache, dataRoot.cacheDir, path.join),
      join: path.join,
    }),
    fs: createNodeAudioFxFs(),
    emit: (event, payload) => emitToRenderer(event, payload),
  })

  // Library file watch: on any disk change under <dataRoot>/motifs/, emit
  // motifs:changed (renderer resync → ?v= host buster). Placement reads the
  // library from disk, so nothing else needs refreshing.
  // The MCP file-transfer tools are gone; releases up to 0.5.6 left their
  // temporary uploads (up to 512 MiB) under `.transfers/`. Nothing reads it.
  fs.rm(path.join(motifStore.root(), '.transfers'), { recursive: true, force: true }, () => {})
  motifWatcher = spawnMotifWatcher(dataRoot.motifsDir, () => {
    motifTrust.libraryChanged()
    emitToRenderer('motifs:changed', {})
  })

  // The two engine-selection closures the clip-compute tools resolve against.
  // Defined once and shared by the MCP host below and the renderer's
  // `clipCompute` dispatch in `backend:invoke`: the injection is what decides
  // which engine serves a call, so two definitions of it would be two answers
  // to the same question depending on who asked.
  const getSpeech = (): { config: Record<string, unknown>; preferred: string | null; languages?: Record<string, readonly string[]> } => {
    // Read at call time, every time: the model store owns the selection and
    // safeStorage the keys, so a snapshot is never staler than the call.
    const profile = models?.active('speech')
    const keys = loadAllKeys()
    return {
      config: toSpeechBackendSnapshot({
        // The active local profile is already projected into the store
        // (model-feature `applyActive`), beside any engine set up by hand.
        local: speechConfig.get().local,
        // Each provider's own key, which an agent's explicit `backend` reaches;
        // the selected cloud profile's key, a custom one's included, for its
        // provider.
        apiKeys: {
          openai: keys.openai, elevenlabs: keys.elevenlabs,
          ...(profile && isCloudBackend(profile.backend) ? { [profile.backend]: keys[profile.keyTag ?? ''] } : {}),
        },
        endpoint: profile?.endpoint ?? null,
        endpointKey: profile?.endpoint ? keys[profile.keyTag ?? ''] : null,
      }),
      preferred: profile?.backend ?? null,
      // The selected model's catalog languages: a monolingual model refuses a
      // clip in another language instead of returning garbage (R1 NEW-9).
      languages: (() => {
        const langs = profile ? speechModelLanguages(profile.id) : null
        return langs && profile ? { [profile.backend]: langs } : undefined
      })(),
    }
  }
  // Read at call time, like the two above. No profile → no keyring read.
  const getVoiceover = () => {
    const profile = models?.active('voiceover') ?? null
    return toVoiceoverArgs(profile, profile ? loadAllKeys() : {})
  }
  const getVlm = (): {
    config: Record<string, unknown>
    preferred: string | null
    language: string | null
    fps: number | null
    focus: string | null
  } => {
    // Merge non-secret store config + the endpoint's own safeStorage key into
    // the snapshot the stateless describe_clip resolver reads; empty until the
    // user configures an engine → "no backend available".
    const cfg = vlmConfig.get()
    const profile = models?.active('vlm')
    return {
      config: profile ? modelProfileToVlmSnapshot(profile, loadAllKeys()[profile.keyTag ?? '']) : {},
      preferred: profile?.backend ?? null,
      // The app's UI language, because the model writes its prose in it and the
      // description cache is keyed by it. Read live off app_settings — the
      // single source of truth the renderer's `setLocale` writes, and which the
      // renderer pins on a first launch precisely so this read has an answer
      // (`renderer/settings/appSettingsStore.ts` `pinDetectedLocale`).
      //
      // Still nullable: a build that has never reached that wire-up (or a
      // hand-edited file) leaves it unset, and Rust's own default is a better
      // answer than a guess made here.
      language: appSettings.get().language ?? null,
      // The other two cache-key axes, from the same store as `preferred` — the
      // Video-understanding panel owns all three of the run's parameters. Never
      // null in practice: the store backfills its own defaults, so there is
      // always a view to name.
      fps: cfg.describe_fps,
      focus: cfg.describe_focus,
    }
  }

  // Start the MCP host (streamable HTTP + bearer) and expose its info IPC.
  // Started AFTER tsHost.start() so the actor is ready before any MCP read can run
  // (the host serves state views from the actor and injects compute slices).
  const { startMcpHost } = await import('./mcp/index.js')
  const skillsSource = {
    resourcesSkills: path.join(process.resourcesPath, 'skills'),
    devSkills: path.join(import.meta.dirname, '../skills'),
    isPackaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
  }
  // MCP serves the shipped skill from the bundle itself, so what it reads is
  // this version's whatever became of the userData mirror.
  configureSkillBundle(skillsSource.isPackaged ? skillsSource.resourcesSkills : skillsSource.devSkills)
  const { CompanionHub } = await import('./companion/hub.js')
  const { mountCompanionRoutes } = await import('./companion/routes.js')
  const { loadOrCreatePageKey } = await import('./companion/pageKey.js')
  const hub = companionHub = new CompanionHub({
    getTsHost: () => tsHost,
    sendToEditor: (event, payload) => emitToRenderer(event, payload),
    focusEditor: bringMainWindowForward,
    language: () => appSettings.get().language ?? null,
    windowState: () => {
      const w = mainWindow
      if (!w || w.isDestroyed()) return 'hidden'
      return w.isMinimized() ? 'minimized' : w.isVisible() ? 'normal' : 'hidden'
    },
    // LANDMINE: the picture is a capture of the editor's canvas, and Chromium
    // stops painting a hidden window while background throttling is on: the
    // picture froze exactly when the user looked at the agent instead. Off only
    // while the picture runs, so a page without it costs nothing. A minimized
    // window still paints about once a second either way.
    pictureRunning: (running) => {
      const w = mainWindow
      if (w && !w.isDestroyed()) w.webContents.setBackgroundThrottling(!running)
    },
  })
  const pageKey = loadOrCreatePageKey(app.getPath('userData'))
  const mcpHost = await startMcpHost(backend, {
    companion: {
      mount: (appExpress, deps) => mountCompanionRoutes(appExpress, hub, pageKey, deps),
      link: (mcpUrl) => `${mcpUrl.replace(/\/mcp$/, '/companion')}#k=${pageKey}`,
    },
    onConnectionsChanged: (snapshot) => emitToRenderer(AGENT_CONNECTIONS_EVENT, snapshot),
    getTsHost: () => tsHost,
    getSpeech,
    getVlm,
    getVoiceover,
    // `detect_pauses` reads the same peaks file the timeline draws, so the
    // agent's bands and the person's are the same bands.
    peaksPathFor,
    captureMotifPng: (args, options) => motifCapturer
      ? motifCapturer.capturePng(args, options)
      : Promise.reject(new MotifError('closed', 'Motif capture is not ready yet')),
    // Every MCP request and transport lifecycle event → a LogBus row
    // (docs/status-log.md § Producers).
    log: {
      emit: (entry) => {
        // No workspace means no LogBus: Rust `log_emit` is a silent no-op
        // without one (`native/src/logs/bus.rs`), and the host's own `listening`
        // row is emitted before any workspace can exist. Queue instead; the
        // commitWorkspace wrapper above replays. `wsCache` mirrors the very slot
        // `commit_workspace` sets alongside `log_slot.install`, so it is a sound
        // proxy for "a bus exists" — and were they ever to diverge the cost is
        // one dropped row, the behaviour before this queue, not a regression.
        if (wsCache === null) {
          deferredLog.push(entry)
          return
        }
        emitLogEntry(entry)
      },
      currentWorkspace: () => wsCache,
    },
  })
  mcpHostRef = mcpHost
  tsHost?.agent.attachMcpHost({ connected: (id) => mcpHost.connected(id), tacksChanged: () => mcpHost.tacksChanged() })

  // Refresh <userData>/cli/: the `weftcut` binary a client config names, and
  // the record of how to start this app again (ADR 0165, docs/mcp.md).
  const { cliBinaryName, installCli, launchRecord, shippedCliDir } = await import('./mcp/cliInstall.js')
  const cliPath = installCli({
    source: path.join(
      shippedCliDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, mainDir: import.meta.dirname }),
      cliBinaryName(process.platform),
    ),
    userDataDir: app.getPath('userData'),
    platform: process.platform,
    launch: launchRecord({
      execPath: process.execPath,
      appImage: process.env.APPIMAGE,
      platform: process.platform,
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      userDataDir: app.getPath('userData'),
      userDataSwitch: app.commandLine.hasSwitch('user-data-dir'),
      version: app.getVersion(),
    }),
  })
  // Refresh <userData>/dsh-plugin/ and <userData>/claude-desktop/weftcut.mcpb:
  // the DeepSeek Harness plugin and the Claude Desktop extension whose entries
  // run the binary above (ADRs 0183, 0187). Without a binary they would name
  // nothing.
  if (cliPath !== null) {
    const { installDshPlugin } = await import('./mcp/dshPluginInstall.js')
    installDshPlugin({ cliPath, version: app.getVersion() })
    const { installClaudeExtension } = await import('./mcp/claudeExtensionInstall.js')
    installClaudeExtension({ cliPath })
  }
  // Refresh <userData>/skills/ from the bundle so the folder the Settings panel
  // points the user at always matches this app version. Unlike the binary
  // above it is not used in place: it exists to be copied into an agent
  // client's own skills directory.
  const { installSkills } = await import('./mcp/skillsInstall.js')
  let skills = installSkills(skillsSource)
  /// Bring `startupNotices` in line with the latest install attempt: at most one
  /// agent-skill row, and none once the app's copy is current.
  ///
  /// A dev tree before `npm run build:skills` never raises one — the Agent panel
  /// names that command itself, and a standing notice would be noise in every
  /// dev session. In a packaged build both gates that make this unreachable have
  /// failed, so it is an error the user needs surfaced whether or not they ever
  /// open that panel.
  const syncSkillNotice = () => {
    const at = startupNotices.findIndex((n) => n.code.startsWith('agent_skill_'))
    if (at >= 0) startupNotices.splice(at, 1)
    if (skills.state === 'current') return
    console.warn(`[mcp] agent skill ${skills.state} (${skills.fault})`)
    if (!app.isPackaged) return
    startupNotices.push(
      skills.state === 'stale'
        ? { level: 'warn', code: 'agent_skill_stale' }
        : { level: 'error', code: 'agent_skill_unavailable' },
    )
  }
  syncSkillNotice()
  /// Forget dismissals whose notice no longer stands, so a notice that comes
  /// back later shows again. Runs wherever the notice set settles: here at
  /// startup, before the first window exists, and after each skill reinstall.
  /// The startup call must stay below every `startupNotices.push`: a notice
  /// pushed after it would lose its dismissal on every launch.
  const pruneDismissedNotices = () => {
    try {
      const pruned = appSettings.pruneDismissedNotices(startupNotices.map((n) => n.code))
      if (pruned) emitToRenderer('app_settings:changed', pruned)
    } catch (error) {
      // A failed write only keeps a stale dismissal; it must not stop startup.
      console.warn('[app-settings] prune dismissed notices:', error)
    }
  }
  pruneDismissedNotices()
  const connectInfo = () => ({ cli_path: cliPath, skills })
  if (!app.isPackaged && cliPath) {
    console.log(`[mcp] stdio connect: ${JSON.stringify({ mcpServers: { weftcut: stdioEntry(cliPath) } })}`)
  }

  ipcMain.handle('get_mcp_info', () => ({ ...mcpHost.getInfo(), ...connectInfo() }))
  ipcMain.handle('reset_mcp_token', () => mcpHost.resetToken())
  // Re-run the startup refresh on demand, from the Agent panel. Every fault
  // that can reach a packaged user is one an outside actor can clear without
  // touching WeftCut — a full disk emptied, an antivirus quarantine undone, a
  // file handle released, a repaired install — and a recovery that cost an app
  // restart would be one the user has no reason to trust worked.
  ipcMain.handle('reinstall_skills', () => {
    skills = installSkills(skillsSource)
    syncSkillNotice()
    pruneDismissedNotices()
    // The renderer pulled its notice list once, on mount. Without this it would
    // keep listing a fault that no longer exists in its notification center.
    emitToRenderer('app:notices', startupNotices)
    return skills
  })
  ipcMain.handle('app:notices', () => startupNotices)
  // macOS application menu: the renderer resolves labels (i18next) and
  // effective accelerators (catalogue defaults ⊕ keybindings.json) and pushes
  // them here on mount and whenever either changes, so the native menu can
  // never show a stale label or a rebound chord. Payload is renderer-authored,
  // hence sanitised before it reaches Menu.buildFromTemplate.
  ipcMain.handle('menu:sync', (_e, projection: unknown) => {
    installApplicationMenu(sanitizeMenuProjection(projection))
  })
  // About-dialog identity: app version + runtime tags, pulled by the renderer
  // (Help → About) since the bundle has no package.json access.
  ipcMain.handle('app:versions', () => ({
    app: app.getVersion(),
    previousApp: previousAppVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    platform: process.platform,
    arch: process.arch,
  }))
  // Unpackaged dev/E2E runs never contact the release provider. On macOS
  // Squirrel.Mac installs only an update whose signature satisfies the running
  // app's designated requirement: Developer ID releases accept their team's
  // next release, while an ad-hoc local or PR package (its own code hash) can
  // never be updated and reports the failure (docs/releases.md).
  const resumePath = path.join(app.getPath('userData'), 'update-resume.json')
  const updateResume = createUpdateResume({
    version: app.getVersion(),
    read: () => fs.existsSync(resumePath) ? fs.readFileSync(resumePath, 'utf8') : null,
    write: body => writeFileAtomic(nodeAtomicWriteIo, resumePath, body),
    clear: () => fs.rmSync(resumePath, { force: true }),
  })
  const resumeAfterUpdate = updateResume.take()
  const updates = createUpdates(app.isPackaged ? electronUpdater.autoUpdater : null, {
    installOnQuit: () => appSettings.get().auto_install_updates_on_quit !== false,
    skippedVersion: () => appSettings.get().skipped_update_version,
    prepareRestart: async version => {
      try {
        // Persist the exact current project, including an intentionally empty
        // start screen. Do not change recents' reopen-on-launch preference.
        updateResume.save(version, tsHost?.openedProject()?.dir ?? null)
        workspaceStore?.flush()
        windowGeometryStore?.flush()
        if (!await confirmQuit()) throw new Error("Update restart cancelled while work is active");
        // The quit's own final save: a failure with edits at stake asks the
        // same question a quit asks, and Cancel keeps the project open.
        if (!await finishQuitSave()) throw new Error("Update restart cancelled to keep unsaved edits");
      } catch (error) {
        updateResume.clear()
        throw error
      }
    },
    quit: () => app.quit(),
    exit: () => app.exit(0),
  }, process.platform === 'darwin'
    ? { squirrel: autoUpdater, blocked: () => macSelfUpdateBlocked(app.getPath('exe')) }
    : undefined)
  ipcMain.handle('updates:status', () => updates.status())
  updatePreferenceChanged = () => updates.preferenceChanged()
  ipcMain.handle('updates:check', () => {
    void updates.check()
    return updates.status()
  })
  ipcMain.handle('updates:restart', () => updates.restart())
  ipcMain.handle('updates:download', () => updates.download())
  ipcMain.handle('updates:resume', () => resumeAfterUpdate)
  // Only the editor window takes a file the OS asked to open.
  ipcMain.handle('fileOpen:pending', (e) => {
    if (e.sender !== mainWindow?.webContents) throw new Error('A file to open is for the editor window')
    return openRequests.pending()
  })
  ipcMain.handle('fileOpen:take', (e) => {
    if (e.sender !== mainWindow?.webContents) throw new Error('A file to open is for the editor window')
    return openRequests.take()
  })
  app.on('will-quit', event => updates.handOffQuit(event))
  app.once('quit', (_event, exitCode) => updates.installOnQuit(exitCode))
  app.once('will-quit', () => updates.stop())

  // Clip compute for the renderer: the MCP host's own tool function plus the
  // channel set that selects for it. Awaited here beside the host rather than
  // imported at module top so `backend:invoke` closes over both without pulling
  // the MCP SDK into the entry chunk.
  const { callClipComputeTool, readMediaFrameDataUrl, readMediaDescription } = await import('./mcp/server.js')
  const { AUDIO_FX_CHANNELS, CLIP_COMPUTE_CHANNELS } = await import('./state/router.js')

  const motifNative = loadMotifNative(motifTuning)
  const motifFrames = new MotifFrameStore(async () => JSON.parse(await backend!.invoke('workspace_dir', '{}')) as string | null)
  const motifGpuNative = motifNative.gpu
  if (useNativeViewer && (!sharedViewer || motifGpuNative)) {
    viewer = installViewer({
      ...videoDeps, gpu: sharedViewer ? motifGpuNative : null,
      editor: () => workspaceAdmissionOpen ? mainWindow?.webContents : undefined,
    })
    app.once('will-quit', () => viewer?.dispose())
  }
  const motifGpu = motifGpuNative ? new MotifGpuTransport(spec => motifGpuNative.openPool(spec), motifTuning) : null
  // A texture host needs both readers; without them the host takes bitmaps.
  // Each opens a D3D11 device, so on its first read.
  let markers: MotifMarkerReader | null = null
  let pngs: MotifTextureReader | null = null
  const markerReader = motifGpuNative && {
    read: async (handle: Buffer, pixels: number) => (markers ??= motifGpuNative.openMarkerReader()).read(handle, pixels),
  }
  const textureReader = motifGpuNative && {
    read: async (handle: Buffer, height: number) => (pngs ??= motifGpuNative.openTextureReader()).read(handle, height),
  }
  // The renderer registers the clock-takeover runtime once at boot
  // (`motif_register_runtime` below).
  let motifRuntime: string | null = null
  const capturer = new MotifCapturer({
    tuning: motifTuning, store: motifResolver, runtimeSource: () => motifRuntime,
    session: installMotifCaptureSession(motifHandler), markerReader, textureReader,
  })
  if (motifCaptureClosed) capturer.shutdown()
  motifCapturer = capturer
  const motifCapture = new MotifCaptureService({
    store: motifFrames, frame: (args, consume, options) => capturer.captureFrame(args, consume, options),
    copy: motifGpu ? (owner, texture, parent) => motifGpu.copy(owner, texture, parent) : null,
    openTextureReader: motifGpuNative ? () => motifGpuNative.openTextureReader() : null,
    convert: motifNative.convert,
    setTextureEnabled: enabled => capturer.setTextureEnabled(enabled),
    writeSlots: motifTuning.writeSlots,
  }, process.env.WEFTCUT_MOTIF_CAPTURE !== 'bitmap')
  motifBakes = new MotifBakeWorkspace({
    session: () => {
      const generation = workspaceEvents.current()
      return workspaceAdmissionOpen && generation !== null && wsCache ? { generation, root: wsCache } : null
    },
    capture: motifCapture,
    pause: backgroundResourcePause,
    diskBytes: () => resourceAllocation().disk_cache_mib * MIB,
    retain: retainRasterDirectories,
    publish: snapshot => emitToRenderer('motif:bake', snapshot),
    framesInFlight: motifTuning.framesInFlight,
  })
  const offBakeResources = onBackgroundResourceChange(() => motifBakes?.wake())
  app.once('will-quit', () => { offBakeResources(); motifBakes?.dispose(); motifBakes = null })
  app.once('will-quit', () => motifCapture.dispose())
  // A restarted GPU process gives the offscreen capture host a new, unproven
  // compositor surface: its next shared-texture lease must fence again.
  const currentMotifStore = () => wsCache ? motifBakes!.store() : motifFrames
  motifReader = new MotifReaderService({
    fork: () => utilityProcess.fork(path.join(import.meta.dirname, 'motifReader.js'), [motifTuningArgument(motifTuning)], {
      serviceName: 'WeftCut Motif reader', stdio: 'ignore',
    }),
    channel: () => new MessageChannelMain(),
    workspace: () => {
      const generation = workspaceEvents.current()
      return { generation, root: generation === null ? null : wsCache }
    },
    reportMiss: (hash, frame) => currentMotifStore().reportMiss(hash, frame),
    guard: guardProcess,
    release: releaseProcess,
    log: line => console.warn(line),
  })
  const reader = motifReader
  app.once('will-quit', () => reader.stop())
  const trackMotifConsumer = createMotifConsumers(owner => {
    motifGpu?.close(owner)
    reader.retire(owner)
    // The document's Motifs are no longer on screen.
    try { capturer.setPresence(owner.id, null) } catch { /* already destroyed */ }
  })
  // Texture-only (ADR 0154): without shared textures the renderer reads
  // through the Motif reader utility, never through main.
  ipcMain.handle('motif:read', async (event, args: MotifTextureReadRequest): Promise<MotifTextureReadResult> => {
    if (!isMotifFrameAddress(args?.hash, args?.frame) || !isMotifReaderDiv(args.div)) throw new Error('Invalid Motif read request')
    if (!motifGpu) return { kind: 'unavailable', reason: 'lane', generation: 0 }
    const owner = event.sender
    const isCurrent = trackMotifConsumer(owner, event.senderFrame)
    const parent = resolveExportFinalization(owner.id, args.finalizationToken)
    return currentMotifStore().readTexture(args.hash, args.frame, args.div, {
      generation: motifGpu.generation(owner),
      available: motifGpu.available(owner),
      upload: (file, w, h, div) => {
        if (!isCurrent()) return Promise.reject(new MotifError('closed', 'Motif consumer closed'))
        return motifGpu.read(owner, file, w, h, div, parent)
      },
    })
  })
  ipcMain.on(MOTIF_READER_CONNECT, event => {
    // Registers the document's retirement before it holds a port.
    trackMotifConsumer(event.sender, event.senderFrame)
    if (event.senderFrame && !event.senderFrame.detached) reader.connect(event.sender)
  })
  ipcMain.on('motif:ack', (event, { token, failed }: { token: string; failed?: boolean }) => motifGpu?.release(event.sender, token, failed))
  // One sender's IPC arrives in order, so a control finds the request it follows.
  ipcMain.on('motif:capture-control', (event, payload: unknown) => {
    const control = parseMotifCaptureControl(payload)
    if (control) motifCapture.control(event.sender.id, control)
  })
  ipcMain.on('motif:presence', (event, payload: unknown) => {
    const presence = parseMotifPresence(payload)
    // Registers the document's retirement, which withdraws its presence.
    trackMotifConsumer(event.sender, event.senderFrame)
    if (presence) capturer.setPresence(event.sender.id, presence)
  })
  ipcMain.handle('motif:capture', (event, payload: unknown) => {
    const request = parseMotifCaptureRequest(payload)
    const isCurrent = trackMotifConsumer(event.sender, event.senderFrame)
    const generation = workspaceEvents.current()
    return motifCapture.capture(event.sender, request, () => isCurrent() && workspaceEvents.current() === generation,
      resolveExportFinalization(event.sender.id, request.finalizationToken), currentMotifStore())
  })
  // Dev menu › Motif cold start. Only `electron-vite dev` sets the renderer URL,
  // so release, E2E and perf launches never register the channel.
  if (isDev) {
    ipcMain.handle('dev:motifColdStart', (_event, dir: unknown) => motifColdStart(dir, {
      enabled: !app.isPackaged,
      openFolders: () => [wsCache, tsHost?.openedProject()?.dir],
      transitioning: () => !!tsHost?.projectOperationPending?.(),
      retireHosts: () => capturer.retireHosts(),
      log: line => console.log(line),
    }))
  }

  let coverRuntimeVersion = ''
  const motifCovers = new MotifCovers(path.join(dataRoot.cacheDir, 'motif-covers'), {
    resolve: host => {
      const { manifest, revision } = motifResolver.gate(host)
      return { manifest, contentHash: revision }
    },
    renderVersion: () => `${process.versions.chrome}:${coverRuntimeVersion}`,
    capture: async args => Buffer.from(await capturer.capturePng(args, { priority: 'background' }), 'base64'),
    valid: png => !nativeImage.createFromBuffer(png).isEmpty(),
    thumbnail: png => {
      const image = nativeImage.createFromBuffer(png)
      if (image.isEmpty()) throw new Error('Invalid Motif cover capture')
      const { width, height } = image.getSize()
      const scale = Math.min(1, 480 / width, 270 / height)
      return image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'best' }).toPNG()
    },
  })
  await motifCovers.prune(motifResolver.hosts())
  // Read only after the gate below has checked `tsHost`.
  const singleMediaSources: SingleMediaSources = {
    pool: () => tsHost!.actor.snapshot().media_pool as Record<string, import('./state/model.js').MediaItem>,
    resolveFxKey: (key) => audioFxBaker?.resolveWaveformKey(key) ?? null,
  }
  const invokeBackend = async (_e: Electron.IpcMainInvokeEvent, { channel, args }: { channel: string; args?: any }): Promise<unknown> => {
    if (channel.startsWith('export_job_')) {
      if (_e.sender !== mainWindow?.webContents) throw new Error('Export jobs require the editor window');
      const a = args ?? {};
      switch (channel) {
        case 'export_job_start': return exportJobs.start(a, false);
        case 'export_job_ready': return exportJobs.rendererReady(a.renderer_token, a.root_id, a.generation);
        case 'export_job_session': return exportJobs.rendererSession();
        case 'export_job_stills': return exportJobs.stillsResult(a as Parameters<ExportJobs['stillsResult']>[0]);
        case 'export_job_detaching': return exportJobs.rendererGone(a.renderer_token);
        case 'export_job_update': return exportJobs.update(a.job_id, a.renderer_token, a.update);
        case 'export_job_publish': return exportJobs.publish(a.job_id, a.renderer_token);
        case 'export_job_status': return exportJobs.status(a.job_id);
        case 'export_job_cancel': return exportJobs.cancel(a.job_id, { kind: 'user' });
        case 'export_job_retry': return exportJobs.retry(a.job_id, a.filename);
        case 'export_job_path_exists': return exportPathExists(a.path);
        case 'export_job_suggest_name': return suggestExportName(a.path);
      }
    }
    // Before any await: the attach and the detach of one bridge must reach the
    // hub in the order the renderer sent them.
    if (channel.startsWith('companion_')) {
      if (_e.sender !== mainWindow?.webContents) throw new Error('The companion bridge requires the editor window');
      return companionHub!.handleInvoke(channel, args);
    }
    if (channel === PLAYHEAD_REPORT) {
      if (_e.sender !== mainWindow?.webContents) throw new Error('The playhead report requires the editor window');
      return playheadReader.answer(args);
    }
    if (channel === EDITOR_UI_ANSWER) {
      if (_e.sender !== mainWindow?.webContents) throw new Error('The interface answer requires the editor window');
      return editorUi.answer(args);
    }
    if (channel === 'project_open_state') return tsHost!.openedProject();
    if (channel === 'project_startup_open') {
      if (!tsHost!.openedProject() && !tsHost!.projectOperationPending?.()) await tsHost!.handleInvoke('project_open', {path:args.dir});
      return tsHost!.openedProject();
    }
    if (channel === IMPORT_DIAGNOSTIC_MILESTONE) { importDiagnostics?.milestone(args); return null }
    if (['export_begin','export_cancel','export_prepare_output','export_publish_output'].includes(channel)) throw new Error('Native export lifecycle is main-owned');
    if (channel === 'export_video_sink_start') {
      // The stand-in encoders are main's to request, never the renderer's.
      const { finalizationToken, finalizationId: _id, finalization_id: _alias, e2eStalledEncoderMs: _stall, e2eFailingHardwareEncoder: _failing, ...rest } = args?.args ?? {};
      const parent = resolveExportFinalization(_e.sender.id, finalizationToken);
      if (parent === undefined) throw new Error('The video sink needs an admitted export plan');
      args = { ...args, args: { ...rest, finalizationId: parent,
        ...(e2eStalledEncoderMs === null ? {} : { e2eStalledEncoderMs }),
        ...(e2eFailingHardwareEncoder ? { e2eFailingHardwareEncoder } : {}) } };
    }
    if (channel === 'mux_export') {
      // Never accept a renderer-supplied native lease number (including the
      // snake-case alias). Only this sender's live continuation token qualifies.
      const { finalizationToken, finalizationId: _id, finalization_id: _alias, ...rest } = args ?? {};
      const parent = resolveExportFinalization(_e.sender.id, finalizationToken);
      if (parent === undefined) throw new Error('The mux needs an admitted export plan');
      motifGpu?.closeExport(_e.sender, parent);
      args = { ...rest, finalizationId: parent };
    }
    if (channel === 'export_project_audio_only') {
      // The mix borrows from its export's admitted plan: only this sender's
      // live token names it, never a renderer-supplied lease number.
      const { finalizationToken, finalizationId: _id, finalization_id: _alias, ...rest } = args ?? {};
      const parent = resolveExportFinalization(_e.sender.id, finalizationToken);
      if (parent === undefined) throw new Error('The audio mix needs an admitted export plan');
      args = { ...rest, finalizationId: parent };
    }
    if (channel === 'motif_get_cover') return motifCovers.get(args.id, args.contentHash)
    if (channel === 'motif_bake_session') {
      if (!workspaceAdmissionOpen && wsCache) throw new Error('Project is changing; retry after it opens')
      motifBakes!.sync()
      return { generation: workspaceEvents.requireCurrent(), projectId: wsCache ? tsHost!.actor.snapshot().project_id : null }
    }
    if (channel === 'motif_bake_reconcile') {
      const plan = args.plan as MotifBakePlan
      validateBakePlan(plan)
      if (!workspaceAdmissionOpen || plan.generation !== workspaceEvents.requireCurrent()) throw motifSuperseded()
      // Deliberate retries reopen only the requested content revisions, not
      // other failed Motifs. Normal project/playhead updates never reset them.
      if (Array.isArray(plan?.retryKeys)) for (const content of plan.contents ?? []) {
        if (plan.retryKeys.includes(content.cacheKey)) capturer.resetFailure(content.capture.motifId, content.capture.contentHash)
      }
      return motifBakes!.reconcile(plan)
    }
    if (channel === 'motif_bake_snapshot') return motifBakes!.snapshot()
    if (channel === 'motif_capture_diagnostics') return capturer.diagnostics(args?.reset === true)
    if (channel === AGENT_CONNECTIONS_CHANNEL) return mcpHost.connectionSnapshot()
    if (channel === COMPUTE_JOBS_SNAPSHOT_CHANNEL) return computeJobs!.snapshot()
    if (channel === COMPUTE_JOB_CANCEL_CHANNEL) return computeJobs!.cancel(String((args as { job_id?: unknown })?.job_id ?? ''))
    if (channel === 'agent_activity_snapshot' || channel === 'agent_unlock_history') {
      return tsHost!.handleInvoke(channel, args ?? {})
    }
    // Motif runtime registration: renderer sends its clock-takeover source once
    // at boot; main injects it into the offscreen capture host via CDP.
    if (channel === 'motif_register_runtime') {
      motifRuntime = (args as { source: string }).source
      coverRuntimeVersion = createHash('sha256').update(BITMAP_CANVAS_RUNTIME_SOURCE).update((args as { source: string }).source).digest('hex')
      return null
    }
    // Motif frame capture: offscreen CDP path — never falls through to Rust.
    if (channel === 'motif_capture_frame') {
      const a = args as {
        motifId: string; tSec: number; propsJson: string
        width: number; height: number; contentHash: string
        fpsNum: number | null; fpsDen: number | null
      }
      const { fpsNum, fpsDen, ...captureArgs } = a
      const b64 = await capturer.capturePng(
        { ...captureArgs, fpsNum: fpsNum ?? undefined, fpsDen: fpsDen ?? undefined },
        { priority: 'background' },
      )
      // Decode ONCE at the boundary: IPC structured clone carries a Uint8Array
      // natively, so the renderer skips the 33%-larger base64 string plus its
      // atob + byte-copy decode. capturePng keeps returning base64
      // internally (CDP speaks base64; the MCP image content type needs it).
      const buf = Buffer.from(b64, 'base64')
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    if (channel === 'models_unselect') { models!.unselect((args as { family: ModelFamily }).family); return null }
    if (channel === 'models_clear_downloads') { models!.clearDownloads((args as { id: string }).id); return null }
    if (channel === 'models_list') return models!.view()
    if (channel === 'models_use') { models!.use(args as ModelUseRequest); return null }
    if (channel === 'models_cancel') { models!.cancel((args as { id: string }).id); return null }
    if (channel === 'models_install_components') { await models!.installComponents((args as { id: string }).id); return null }
    if (channel === 'models_remove_custom') { models!.removeCustom((args as { id: string }).id); return null }
    if (channel === EXAMPLE_PROJECTS_STATUS) return exampleProjects!.status()
    if (channel === EXAMPLE_PROJECTS_OPEN) {
      if (_e.sender !== mainWindow?.webContents) throw new Error('Example projects open in the editor window')
      return exampleProjects!.open(args?.id, args?.fresh === true)
    }
    if (channel === EXAMPLE_PROJECTS_CANCEL) { exampleProjects!.cancel(args?.id); return null }
    if (channel === EXAMPLE_PROJECTS_REMOVE_DOWNLOAD) { exampleProjects!.removeDownload(args?.id); return null }
    if (channel === EXAMPLE_PROJECTS_WALKTHROUGH) { exampleProjects!.walkthrough(args?.id, args?.step, args?.closed); return null }
    // The describe run's two parameters. One channel for both because they are
    // one panel row group and the store applies a patch atomically; either field
    // may be omitted, and the store's own coercion clamps the sampling rate.
    if (channel === 'vlm_describe_get') {
      const { describe_fps, describe_focus } = vlmConfig.get()
      return { fps: describe_fps, focus: describe_focus } satisfies VlmDescribeSettings
    }
    if (channel === 'vlm_describe_set') {
      const a = (args ?? {}) as Partial<VlmDescribeSettings>
      vlmConfig.apply({
        ...(a.fps === undefined ? {} : { describe_fps: a.fps }),
        ...(a.focus === undefined ? {} : { describe_focus: a.focus }),
      })
      return null
    }
    // "Analyze shots" (media-pool drive-by): warm the floor scan for one media —
    // the SAME whole-source pass the review surface and both apply verbs read,
    // so opening the review surface on this clip afterwards is a cache hit
    // rather than a second decode. The count it reports comes from a reduce at
    // the detection defaults over the whole source — the threshold
    // `analyze_clips` reports at — so the number stays comparable with the
    // agent's. Handled here rather than via SINGLE_MEDIA_CHANNELS because it
    // calls direct napi methods rather than a Rust `invoke` arm; the TS actor
    // (sole state owner) resolves the MediaItem.
    if (tsHost && channel === 'analyze_shots') {
      const { mediaId } = (args ?? {}) as { mediaId?: string }
      const pool = tsHost.actor.snapshot().media_pool as Record<string, import('./state/model.js').MediaItem>
      const item = pool[mediaId ?? '']
      if (!item) throw new Error(`media ${mediaId ?? ''} not found`)
      const scanned = await backend!.analyzeShotsFloor(JSON.stringify(item))
      // Whole-source window. The scan above already refuses a source with no
      // probed duration, so the fallback is unreachable rather than a quiet zero.
      const durationUs = item.metadata.duration_us ?? 0
      const defaults = computeFacade.shotDefaultOpts()
      const reduced = JSON.parse(backend!.reduceShotReport(
        scanned, defaults.sensitivity, defaults.min_shot_us, 0, durationUs,
      )) as { shots?: unknown[] }
      return { shots: reduced.shots?.length ?? 0 }
    }
    // The review surface's reads. Each is read-only and thin by design: the
    // floor scan and its cache probe need the MediaItem the actor owns, the
    // sensitivity and the reduce need nothing at all, and the cover frame rides
    // the MCP resource path so one extraction convention serves both surfaces.
    if (tsHost && (channel === 'analyze_shots_floor' || channel === 'shot_floor_report_cached')) {
      const { media_id } = (args ?? {}) as { media_id?: string }
      const pool = tsHost.actor.snapshot().media_pool as Record<string, import('./state/model.js').MediaItem>
      const item = pool[media_id ?? '']
      if (!item) throw new Error(`media ${media_id ?? ''} not found`)
      const itemJson = JSON.stringify(item)
      // Rust guarantees this one only stats the sidecar — a selection change
      // must never be able to start a whole-source decode.
      if (channel === 'shot_floor_report_cached') return await backend!.shotFloorReportCached(itemJson)
      return JSON.parse(await backend!.analyzeShotsFloor(itemJson))
    }
    // The review surface's one deliberate measurement: brightness / motion /
    // sharpness and the event flags for the reduced spans a reviewer is looking
    // at. The floor scan is timing-only, so this is where those numbers come
    // from — and it spawns three ffmpeg extracts per span the sidecar has not
    // seen, which is why it rides a press and not a selection.
    if (tsHost && channel === 'attach_shot_stats') {
      const { media_id, spans } = (args ?? {}) as { media_id?: string; spans?: unknown }
      const pool = tsHost.actor.snapshot().media_pool as Record<string, import('./state/model.js').MediaItem>
      const item = pool[media_id ?? '']
      if (!item) throw new Error(`media ${media_id ?? ''} not found`)
      // The spans go over as JSON and Rust validates them by index — a second
      // copy of that validation here would be free to disagree about which span
      // is the bad one.
      return JSON.parse(
        await backend!.attachShotStats(JSON.stringify(item), JSON.stringify(spans ?? [])),
      )
    }
    if (tsHost && channel === 'get_media_frame') {
      const a = (args ?? {}) as { media_id?: string; t_us?: number }
      const host = tsHost
      return await readMediaFrameDataUrl(backend!, () => host, a.media_id ?? '', a.t_us ?? 0)
    }
    // The cached scene description for one source, for the shot rows' text
    // column. Read-only and it never computes: the resource reports a miss
    // rather than spawning a model, which is what lets the Panel ask on every
    // subject change — `describe_clip` is the only path that runs one, and only
    // a deliberate press reaches it.
    if (tsHost && channel === 'get_media_description') {
      const a = (args ?? {}) as { media_id?: string; purpose?: import('../shared/description').DescriptionPurpose }
      const host = tsHost
      return await readMediaDescription(backend!, () => host, a.media_id ?? '', getVlm, a.purpose)
    }
    if (channel === 'shot_floor_sensitivity') return backend!.shotFloorSensitivity()
    // The Voiceover dialog's provider facts and voices: the `list_voices` tool's
    // answer, from the same selection and key.
    if (channel === 'list_voices') return JSON.parse(await backend!.listVoicesCompute(JSON.stringify(getVoiceover())))
    // The detection defaults, straight off the addon. The review Panel seeds its
    // threshold from these rather than from a literal of its own, so a default
    // apply and the rows the user reviewed cannot name different cuts.
    if (channel === 'shot_default_opts') return computeFacade.shotDefaultOpts()
    if (channel === 'reduce_shot_report') {
      const a = (args ?? {}) as { report?: unknown; sensitivity?: number; min_shot_us?: number; in_us?: number; out_us?: number }
      // The window is refused rather than defaulted: an inverted or zero-length
      // one reduces to no shots at all, which would read as "this clip has a
      // single shot" instead of as the mistake it is.
      if (typeof a.in_us !== 'number' || typeof a.out_us !== 'number')
        throw new Error('reduce_shot_report: in_us and out_us are required')
      const defaults = computeFacade.shotDefaultOpts()
      return JSON.parse(backend!.reduceShotReport(
        JSON.stringify(a.report ?? {}),
        a.sensitivity ?? defaults.sensitivity,
        a.min_shot_us ?? defaults.min_shot_us,
        a.in_us,
        a.out_us,
      ))
    }
    // Clip compute (transcribe_clip / detect_pauses / describe_clip): the
    // renderer's half of the human entries, and it goes through the MCP host's
    // OWN function so the slice resolution and the engine injection are literally
    // the same code the agent's call takes. Intercepted here rather than folded
    // into the router block below because that block hands everything non-rust to
    // the TS host, which holds neither closure.
    //
    // The renderer gets the tool's PAYLOAD, not the MCP envelope: the channel's
    // contract is the tool's answer, and unwrapping in one place beats every
    // caller learning MCP's carrier shape.
    //
    // A human transcribe / describe is a registry caller of origin `user`
    // (ADR 0121). The renderer tags it with a `request_id` of its own — it
    // cannot know the job id up front, since a press may JOIN an agent's job —
    // and finds its job in the mirrored record by that tag. The tag is the
    // host's, so it is stripped before the slice, the key or Rust see it. A
    // cancelled job answers a marker rather than throwing: it is not a failure.
    if (tsHost && CLIP_COMPUTE_CHANNELS.has(channel)) {
      const { [COMPUTE_REQUEST_ID_ARG]: requestId, ...toolArgs } = (args ?? {}) as Record<string, unknown>
      const before = tsHost.actor.snapshot()
      // The layer the transcript was read from: a VideoClip's linked Audio
      // member, the same subject `callClipComputeTool` resolves.
      const heard = channel === 'transcribe_clip' ? resolvePauseSubject((toolArgs as { layer_id?: string }).layer_id ?? '', before) : null
      const source = heard?.ok ? { id: heard.subject.id, signature: sourceSignature(heard.subject), project_id: before.project_id, composition_id: heard.composition.id } : undefined
      let result: Awaited<ReturnType<typeof callClipComputeTool>>
      try {
        result = await callClipComputeTool(
          backend!, tsHost, channel, toolArgs, getSpeech, getVlm, peaksPathFor,
          typeof requestId === 'string' ? { requestId } : {},
        )
      } catch (e) {
        if (e instanceof ComputeCancelledError) return { [COMPUTE_CANCELLED_FIELD]: { job_id: e.jobId } }
        throw e
      }
      const payload = toolResultPayload(result)
      return source && payload && typeof payload === 'object' ? { ...payload, source } : payload
    }
    // Audio-effect bake state (ADR 0063): three reads served by the baker, the
    // sole holder of that state — it is a derivation, never project state, so
    // there is nowhere else it could be answered from.
    if (channel === 'prepare_retimed_audio') {
      if (!tsHost || !audioFxBaker) throw new Error('Audio preparation is unavailable');
      let project = tsHost.actor.snapshot();
      const requestedLayer = (args as { layerId?: string })?.layerId;
      if (requestedLayer) {
        const comp = Object.values(project.compositions).find(c => c.tracks.some(t => t.layers.some(l => l.id === requestedLayer)));
        const layer = comp?.tracks.flatMap(t => t.layers).find(l => l.id === requestedLayer);
        if (!comp || !layer || layer.params.kind !== 'Audio') throw new Error('Audio layer not found');
        const duration = layer.t_end_us - layer.t_start_us;
        project = { ...project, root_id: comp.id, audio_roles: {}, compositions: { ...project.compositions,
          [comp.id]: { ...comp, duration_us: duration, tracks: comp.tracks.map(t => ({ ...t, enabled: true, muted: false, solo: false,
            layers: t.layers.filter(l => l.id === requestedLayer).map(l => ({ ...l, enabled: true, t_start_us: 0, t_end_us: duration })) })) } } };
      }
      const target = (args as { compositionId?: string })?.compositionId ?? project.root_id;
      if (target !== project.root_id) project = { ...project, root_id: target };
      const ready = await audioFxBaker.ensureExportAudioFx(null, project);
      if (ready.failed.length) throw new Error(ready.failed.map(f => f.error).join('; '));
      if (ready.waiting.length) return { waiting: true, stems: [] };
      const nativeArgs = injectProjectArgs({}, project);
      const conformWaiting = JSON.parse(await backend!.invoke('ensure_export_audio_conform', JSON.stringify(nativeArgs)));
      if (conformWaiting.length) return { waiting: true, stems: [] };
      const json = await backend!.invoke(channel, JSON.stringify({ ...nativeArgs,
        composition_id: target,
        layer_audio_sources: audioFxBaker.layerAudioSources(project),
      }));
      return { waiting: false, stems: JSON.parse(json) };
    }
    if (AUDIO_FX_CHANNELS.has(channel)) {
      if (!audioFxBaker) throw new Error(`${channel}: the audio-fx baker is not started yet`)
      const a = (args ?? {}) as Record<string, unknown>
      if (channel === 'audio_fx_snapshot') return audioFxBaker.snapshot()
      if (channel === 'ensure_export_audio_fx') return await audioFxBaker.ensureExportAudioFx(exportWindowFromArgs(a))
      const layerId = typeof a.layer_id === 'string' ? a.layer_id
        : typeof a.layerId === 'string' ? a.layerId : ''
      await audioFxBaker.reverify(layerId)
      return null
    }
    // Single-media compute: the TS actor owns state, so resolve the MediaItem
    // here and forward it — the Rust fns take it as a call argument.
    const singleMedia = tsHost ? singleMediaForwardArgs(channel, args, singleMediaSources) : null
    if (singleMedia) {
      const json = await backend!.invoke(channel, JSON.stringify(singleMedia))
      return JSON.parse(json)
    }
    // Audio export: the TS actor owns state, so inject the full project here
    // and forward it — the Rust fns take it as a call argument. The mix channel
    // also gets the baker's per-layer baked sources.
    if (tsHost && EXPORT_PROJECT_CHANNELS.has(channel)) {
      const merged = injectProjectArgs(
        (args ?? {}) as Record<string, unknown>, tsHost.actor.snapshot(), channel, audioFxBaker,
      )
      const json = await backend!.invoke(channel, JSON.stringify(merged))
      return JSON.parse(json)
    }
    // TS actor splitter: route non-Rust channels into the TS host.
    // Consulted AFTER main-only intercepts above, BEFORE the Rust fallthrough.
    if (tsHost) {
      const route = (await import('./state/router.js')).routeChannel(channel)
      if (route.kind !== 'rust') {
        const result = await tsHost.handleInvoke(channel, (args ?? {}) as Record<string, unknown>)
        return result
      }
    }
    const json = await backend!.invoke(channel, JSON.stringify(args ?? {}))
    return JSON.parse(json)
  }
  ipcMain.handle('backend:invoke', invokeBackend)
  ipcMain.handle('backend:invokePublished', (event, request) =>
    tsHost!.published(() => invokeBackend(event, request)))

  // Native GPU-decode preview (Windows): a decode session whose frames stay in
  // shared-texture slots (./previewGpu). Its commands and close travel the
  // decode-session channels installed below.
  installPreviewGpuIpc(ndBackend)
  installPerformanceCalibration(dataRoot.cacheDir)
  const hardwareDiagnostics = process.platform === 'linux' ? createLinuxHardwareDiagnostics(ffmpegBin) : null
  ipcMain.handle('performanceResources:info', async (_event, refresh?: boolean) => {
    return {
      total_memory_mib: Math.floor(os.totalmem() / MIB),
      cpu: { name: os.cpus()[0]?.model ?? '', logical_processors: os.availableParallelism() },
      gpu: performanceGpu,
      hardware: await hardwareDiagnostics?.read(refresh === true),
      gpu_buffer_transport: process.platform === 'win32' ? 'shared-texture' : 'copy-back',
      gpu_buffers: gpuBufferBudget.snapshot(),
    }
  })
  ipcMain.handle('performanceResources:probe', () => {
    if (!hardwareDiagnostics) throw new Error('Hardware probes are only available on Linux')
    return hardwareDiagnostics.probe()
  })

  // Availability of the optional native-decode component (level-0 gate). The
  // renderer pulls this once on mount to gray out the Native-engine setting +
  // surface the startup notice when the require failed.
  ipcMain.handle('decodeComponent:status', () => ({
    available: !!nd.backend,
    reason: nd.reason,
    version: nd.version,
  }))

  // Machine capability probe: runs the SW one-frame decode probe,
  // derives the format-class key from what it learned, and consults/updates the
  // per-machine cache above. KNOWN LIMITATION: previewSwProbe is SYNCHRONOUS and
  // UNINTERRUPTIBLE — it blocks the main thread until the one-frame decode
  // finishes. Acceptable because it only ever runs on import-vetted local media
  // (ffprobe'd at import time), so practical hang risk is low; no interrupt
  // callback exists.
  ipcMain.handle('decodeCap:probeSw', (_e, a: { path: string }) => {
    if (!nd.backend) return { ok: false, classKey: null, reason: 'component unavailable' }
    const envKey = nd.version ?? 'unknown'
    const probe = nd.backend.previewSwProbe(a.path)
    const classKey = probe.codec ? classKeyOf(probe.codec, probe.pixFmt ?? null, probe.width, probe.height) : null
    if (classKey) {
      const cached = decodeCapability.get('sw', classKey, envKey)
      if (cached === null) decodeCapability.put('sw', classKey, envKey, probe.ok)
      // Cache-first shortcut: a cached true for this class skips nothing here
      // (we already probed to LEARN the class from this file), but the verdict
      // below prefers the cache so a one-off file glitch can't poison a class.
      return { ok: cached ?? probe.ok, classKey, reason: probe.reason ?? null }
    }
    return { ok: probe.ok, classKey, reason: probe.reason ?? null }
  })

  // Machine capability probe: resolves the best HW decode lane for a
  // caller-supplied classKey. Unlike the SW probe, the HW probe doesn't derive
  // the class key itself — it's expensive enough that the renderer computes
  // classKey from MediaSummary BEFORE deciding to probe, so an already-cached
  // verdict never pays for a decode. envKey is GPU identity
  // (vendor/device/driver): a driver update or GPU swap invalidates every cached
  // HW verdict for this machine. `resolveHwLane` walks the component's ADVERTISED
  // lanes (`nd.lanes`) in HW_LANE_PRIORITY order (NVDEC > VAAPI > d3d11va >
  // videotoolbox — only one platform's lanes are ever advertised), per DRM node
  // for VAAPI, and falls back to software when none pass — so a build without a
  // HW lane (Linux SW-only) never reaches a native probe, no platform
  // special-casing.
  const macDecodeProbe = process.platform === 'darwin' ? createMacDecodeProbe() : null
  const resolveHardware = coalesceHwLaneResolution(async a => {
    // Session failure takes precedence even over a positive disk cache from a
    // different format class. Never repeatedly enter a wedged driver lane.
    if (macDecodeProbe?.unavailableReason) {
      return { ok: false, lane: null, device: null, reason: macDecodeProbe.unavailableReason,
        diagnostic: { kind: 'failed', reason: macDecodeProbe.unavailableReason } }
    }
    // E2E/bench lane pin: the lane-parameterized preview-hw conformance spec
    // sets WEFTCUT_FORCE_HW_LANE so ONE variant tests exactly one HW lane on a
    // multi-lane machine. When set, hide every advertised HW lane except the
    // forced one (keep `software` so the resolver's SW fallback is intact), which
    // pins `resolveHwLane` to that single lane instead of the normal NVDEC>VAAPI
    // priority walk. Forcing a lane the addon never advertised (e.g. `vaapi` on a
    // box whose libva can't copy-back) leaves no candidate → software fallback —
    // exactly the clean-skip the e2e wants. Absent = normal priority walk.
    const forcedHwLane = process.env.WEFTCUT_FORCE_HW_LANE
    const advertisedLanes = forcedHwLane
      ? nd.lanes.filter((l) => l === forcedHwLane || l === 'software')
      : nd.lanes
    const r = await resolveHwLane({
      lanes: advertisedLanes,
      store: decodeCapability,
      classKey: a.classKey,
      envKey: () => hwEnvKey(),
      devices: (lane) => (lane === 'vaapi' ? enumerateDrmRenderNodes() : [null]),
      unavailableReason: (lane) => lane === 'videotoolbox' ? macDecodeProbe?.unavailableReason ?? null : null,
      probe: (lane, device) => {
        // Each advertised lane routes to its native one-frame probe: d3d11va to
        // previewGpuProbe (Windows), the copy-back lanes — NVDEC/VAAPI (Linux)
        // and VideoToolbox (macOS, issue #10) — to previewHwProbe (which takes
        // the DRM node as `device` — null for NVDEC/videotoolbox). resolveHwLane
        // only probes ADVERTISED lanes, so `lane not built` is inert (an
        // unadvertised lane never reaches here).
        if (lane === 'd3d11va') {
          const v = ndBackend().previewGpuProbe(a.path, 4000)
          return { ok: v.ok, reason: v.reason ?? null }
        }
        if (lane === 'videotoolbox') {
          return macDecodeProbe?.probe({ path: a.path, lane, device })
            ?? { ok: false, reason: 'probe unavailable', cacheable: false }
        }
        if (lane === 'nvdec' || lane === 'vaapi') {
          const v = ndBackend().previewHwProbe(a.path, lane, device, 4000)
          return { ok: v.ok, reason: v.reason ?? null }
        }
        return { ok: false, reason: 'lane not built' }
      },
    })
    return { ok: r.ok, reason: r.reason, lane: r.lane, device: r.device, ...(r.diagnostic ? { diagnostic: r.diagnostic } : {}) }
  })
  ipcMain.handle('decodeCap:probeHw', (_e, a: { path: string; classKey: string }) => resolveHardware(a))

  // Native decode sessions, preview and export: each is served on a port the
  // sender's preload holds, whose other end the page keeps (preview) or hands
  // to the export Worker (docs/export-ipc-transport.md § Decode-in).
  installDecodeSessionIpc(ipcMain)
  ipcMain.handle('previewDecode:open', (event, a: PreviewDecodeRequest) =>
    openPreviewDecode(ndBackend(), event.sender, ipcCarrierPort, a))
  installExportDecodeIpc(ipcMain, ndBackend, resolveExportFinalization)

  // Secondary windows (Dev Performance Monitor etc.) via win:* IPC.
  ipcMain.handle('win:create', (_e, { label, options }: { label: string; options?: SecondaryWinOpts }) => createSecondary(label, options, layoutTheme, motifTuning))
  ipcMain.handle('win:act', (_e, { label, action }: { label: string; action: 'show' | 'hide' | 'close' | 'center' | 'focus' }) => actOnSecondary(label, action))
  ipcMain.handle('win:exists', (_e, { label }: { label: string }) => secondaryExists(label))

  // Drag-drop import: the renderer resolves real paths via webUtils and posts
  // them here; we re-emit the SAME `media:external-drop` event the renderer's
  // existing listener already handles.
  ipcMain.handle('media:dropped', (_e, paths: string[]) => {
    if (Array.isArray(paths) && paths.length > 0) {
      emitToRenderer('media:external-drop', paths)
    }
  })

  // Caption-button controls act on the SENDER's window, not always mainWindow:
  // secondary windows (the Performance Monitor) render the same <WindowControls/>, so
  // their close/min/max must target themselves — otherwise the monitor's close
  // button would close the main editor. fromWebContents resolves the window that
  // invoked the IPC; mainWindow is the fallback if it can't (shouldn't happen).
  const ctlWin = (e: Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(e.sender) ?? mainWindow
  ipcMain.handle('window:minimize', (e) => ctlWin(e)?.minimize())
  ipcMain.handle('window:toggleMaximize', (e) => {
    const w = ctlWin(e)
    if (w?.isMaximized()) w.unmaximize()
    else w?.maximize()
  })
  ipcMain.handle('window:close', (e) => ctlWin(e)?.close())
  ipcMain.handle('window:isMaximized', (e) => !!ctlWin(e)?.isMaximized())
  ipcMain.handle('window:isFocused', (e) => !!ctlWin(e)?.isFocused())
  // Taskbar progress for a long export (`useExportFlow.ts`); the mapping onto
  // Electron's fraction + mode is `taskbarProgress.ts`.
  ipcMain.handle('window:setProgressBar', (e, bar: unknown) => {
    const { progress, mode } = taskbarProgressArgs(bar)
    ctlWin(e)?.setProgressBar(progress, { mode })
  })
  ipcMain.handle('window:setTitle', (e, title: string) => ctlWin(e)?.setTitle(title))
  // Color picker: freeze the invoking window for in-app (non-canvas) sampling.
  // PNG keeps the IPC payload small; the renderer derives the CSS→device pixel
  // scale from the decoded bitmap size vs window.innerWidth (robust across
  // display scale factors).
  ipcMain.handle('window:captureSnapshot', async (e) => {
    const img = await e.sender.capturePage()
    return img.toPNG()
  })
  registerScreenPick(() => layoutTheme)
  registerRecording({
    shortcuts: recordingShortcuts,
    keybindings: keybindings.get,
    session: () => session.defaultSession,
    projectDir: async () => JSON.parse(await backend!.invoke('workspace_dir', '{}')) as string | null,
    ffmpeg: () => (fs.existsSync(ffmpegBin) ? ffmpegBin : 'ffmpeg'),
    guard: guardProcess,
    release: releaseProcess,
    log: line => console.warn(line),
    now: () => new Date(),
    layoutTheme: () => layoutTheme,
    excludedFromCapture: handles => {
      const read = (require_('@weftcut/core') as { windowsExcludedFromCapture?: (handles: number[]) => boolean[] }).windowsExcludedFromCapture
      return read?.(handles) ?? handles.map(() => false)
    },
  })
  // Explicit focus requests act on the caller's own window.
  ipcMain.handle('window:focus', (e) => ctlWin(e)?.focus())
  ipcMain.handle('path:documentDir', () => app.getPath('documents'))
  ipcMain.handle('path:join', (_e, payload: { parts?: string[]; paths?: string[] }) => path.join(...(payload.parts ?? payload.paths ?? [])))

  // Open a path or URL in the OS default handler. Files/folders → the file
  // manager; http(s) → the default browser (openExternal refuses non-web
  // schemes, so a compromised renderer can't launch arbitrary protocols).
  // Path opens go through openPathRobust (see openPath.ts: Electron's
  // shell.openPath can wedge the launched GTK app on Linux).
  ipcMain.handle('shell:open', async (_e, { target }: { target: string }) => {
    if (/^https?:\/\//i.test(target)) {
      await shell.openExternal(target)
    } else {
      const err = await openPathRobust(target)
      if (err) throw new Error(err)
    }
  })

  // Reveal a file in the OS file manager (selected in Explorer / Finder; Linux
  // opens the containing folder — see revealPathRobust). Filesystem paths
  // only: showItemInFolder never dispatches to a protocol handler, so unlike
  // shell:open there is no scheme allowlist to enforce here.
  ipcMain.handle('shell:reveal', async (_e, { target }: { target: string }) => {
    const err = await revealPathRobust(target)
    if (err) throw new Error(err)
  })

  // Best-effort desktop notification. Silently no-op where the OS reports no
  // notification support (matches the renderer's fire-and-forget contract).
  ipcMain.handle('notification:send', (_e, opts: { title?: string; body?: string }) => {
    if (!Notification.isSupported()) return
    new Notification({ title: opts?.title ?? '', body: opts?.body ?? '' }).show()
  })

  // Cross-window event broadcast: re-send to EVERY window (incl. the sender) as
  // `evt:<event>`. Backs the renderer's `emit()` → `listen()` path (e.g. the
  // main window streaming on-demand telemetry to the Performance Monitor).
  ipcMain.handle('app:emit', (e, { event, payload }: { event: string; payload?: unknown }) => {
    if (event === 'shortcuts:run') {
      const source = BrowserWindow.fromWebContents(e.sender)
      if (!source?.isFocused() || source === mainWindow || e.senderFrame !== e.sender.mainFrame ||
          new URL(e.sender.getURL()).searchParams.get('perfHud') !== '1') return
      const input = payload as { id?: ActionId; chord?: string } | undefined
      if (typeof input?.id !== 'string' || typeof input.chord !== 'string') return
      if (MONITOR_ACTION_IDS.has(input.id)) emitToRenderer(event, input)
      return
    }
    if (event === 'keybindings:changed' || event === 'recording:shortcut' || event === 'menu:action') return
    broadcastEvent(BrowserWindow.getAllWindows(), event, payload)
  })

  // Performance Monitor snapshot — see metrics.ts.
  ipcMain.handle('app:metrics', () => collectMetrics(app.getAppMetrics(), os.cpus().length))

  ipcMain.handle('dialog:open', async (_e, opts) => {
    const o = (opts ?? {}) as {
      title?: string
      multiple?: boolean
      directory?: boolean
      filters?: { name: string; extensions: string[] }[]
      defaultPath?: string
      projectLocation?: boolean
    }
    const properties: Array<'openFile' | 'openDirectory' | 'multiSelections'> = o.directory
      ? ['openDirectory']
      : ['openFile']
    if (o.multiple) properties.push('multiSelections')
    const show = () => dialog.showOpenDialog(mainWindow!, {
      title: o.title,
      defaultPath: o.defaultPath,
      // Filters are meaningless for a directory picker.
      filters: o.directory ? undefined : o.filters,
      properties,
    })
    if (o.projectLocation && !o.multiple) {
      return pickOutsideInstallFolder(appInstallFolder, async () => {
        const res = await show()
        return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
      }, async () => refuseInstallFolder(mainWindow))
    }
    const res = await show()
    if (res.canceled || res.filePaths.length === 0) return null
    return o.multiple ? res.filePaths : res.filePaths[0]
  })
  ipcMain.handle('dialog:save', async (_e, opts) => {
    const o = (opts ?? {}) as {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
      projectLocation?: boolean
    }
    const pick = async () => {
      const res = await dialog.showSaveDialog(mainWindow!, {
        title: o.title,
        defaultPath: o.defaultPath,
        filters: o.filters,
      })
      return res.canceled || !res.filePath ? null : res.filePath
    }
    return o.projectLocation ? pickOutsideInstallFolder(appInstallFolder, pick, async () => refuseInstallFolder(mainWindow)) : pick()
  })

  // dataRoot:* — user-managed data location. The migration COPY runs
  // here in main via node:fs directly (it does NOT pass through the fs:* guard),
  // so the copy destination needs no guard admission; the resolved dataRoot is
  // already an fsRoots() root. `migrationFs` is the node:fs adapter
  // for the pure, fs-injected core (dataRootMigration.ts).
  const migrationFs: MigrationFs = {
    exists: (p) => fs.existsSync(p),
    isDirectory: (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } },
    readDir: (p) => { try { return fs.readdirSync(p) } catch { return [] } },
    readFileText: (p) => fs.readFileSync(p, 'utf8'),
    readFileBytes: (p) => fs.readFileSync(p),
    fileSize: (p) => { try { return fs.statSync(p).size } catch { return 0 } },
    mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }) },
    copyFile: (s, d) => { fs.copyFileSync(s, d) },
    writeFile: (p, t) => { fs.writeFileSync(p, t, 'utf8') },
    rm: (p) => { fs.rmSync(p, { recursive: true, force: true }) },
  }
  // The delete-old marker lives in userData (NOT under any data root, so it
  // survives the root switch across the relaunch). The default data dir is the
  // resolver's `<userData>/data` — used to decide whether deleteOld removes the
  // whole old dir or just its buckets.
  const migrationMarkerPath = path.join(app.getPath('userData'), 'data-root-migration.json')
  const defaultDataDir = path.join(app.getPath('userData'), 'data')

  // Effective root + whether it's a fallback (configured but not honored). The
  // resolver never falls back silently today, so isFallback is effectively always
  // false; derived by comparing the resolved root to the configured `data_root`.
  ipcMain.handle('dataRoot:current', () => {
    const configured = appSettings.get().data_root?.trim()
    const isFallback = !!configured && path.resolve(configured) !== path.resolve(dataRoot.dataRoot)
    return { path: dataRoot.dataRoot, isFallback }
  })

  // Pick a new folder → plan → (copy+verify OR adopt), emitting progress. On
  // success: write data_root + the pending-delete marker, return ready-to-
  // relaunch (does NOT relaunch — the renderer times that via dataRoot:relaunch).
  // On failure: roll back the new root and return the error (data_root unchanged).
  ipcMain.handle('dataRoot:pickAndMigrate', async (): Promise<DataRootMigrateResult> => {
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const picked = pickOutsideInstallFolderSync(appInstallFolder, () => {
      const chosen = dialog.showOpenDialogSync(mainWindow!, {
        title: zh ? '选择新的数据文件夹' : 'Choose a new data folder',
        properties: ['openDirectory', 'createDirectory'],
      })
      return chosen && chosen.length > 0 ? chosen[0] : null
    }, () => refuseInstallFolder(mainWindow))
    if (picked === null) return { ok: false, cancelled: true }

    const oldRoot = dataRoot.dataRoot
    const newRoot = path.resolve(picked)
    const emit = (p: DataRootProgress): void => { emitToRenderer('dataRoot:progress', p) }

    try {
      const plan = planMigration(oldRoot, newRoot, migrationFs, path.join) // throws on nested/same
      if (plan.mode === 'copy') {
        const { createdPaths } = runCopy(oldRoot, newRoot, migrationFs, path.join, emit)
        const result = verify(oldRoot, newRoot, migrationFs, path.join)
        if (!result.ok) {
          rollback(newRoot, migrationFs, createdPaths)
          return { ok: false, error: `verify failed: ${result.mismatches.join('; ')}` }
        }
      }
      // Success — repoint data_root. (Order: settings first so a crash before
      // relaunch still boots onto the new root; the marker below is only a hint.)
      appSettings.apply({ data_root: newRoot })
      // Record the old copy for post-relaunch deletion ONLY in copy mode: there
      // the new root is a verified COPY of the old, so the old is a redundant
      // copy safe to offer for deletion. In ADOPT mode nothing was copied — the
      // old root is the user's separate, previous library, NOT a copy — so we do
      // NOT offer to delete it (that would be net data loss, not cleanup). They
      // can remove it manually if they want.
      if (plan.mode === 'copy') {
        writeMarker(migrationMarkerPath, { oldPath: oldRoot, newPath: newRoot, status: 'pending-delete' }, migrationFs)
      }
      emit({ phase: 'done', copiedFiles: 0, totalFiles: 0 })
      return { ok: true, mode: plan.mode, newPath: newRoot }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Apply a completed migration: relaunch onto the newly-written data root.
  // Separate channel so the renderer can show success first, then relaunch.
  ipcMain.handle('dataRoot:relaunch', () => {
    app.relaunch()
    app.exit(0)
  })

  // Reveal the effective data root in the OS file manager. Goes through
  // openPathRobust: Electron's shell.openPath can wedge the launched file
  // manager on Linux (see openPath.ts).
  ipcMain.handle('dataRoot:openFolder', async () => {
    const err = await openPathRobust(dataRoot.dataRoot)
    if (err) throw new Error(err)
  })

  // Post-relaunch: the old copy awaiting deletion — but ONLY when we actually
  // rebooted onto the marker's newPath (i.e. the migration succeeded and this
  // process is running on it). Otherwise the reboot didn't land on the new root
  // and nothing should be offered for deletion.
  ipcMain.handle('dataRoot:pendingCleanup', () => {
    const marker = readMarker(migrationMarkerPath, migrationFs)
    if (!marker) return null
    if (path.resolve(marker.newPath) !== path.resolve(dataRoot.dataRoot)) return null
    return { oldPath: marker.oldPath }
  })

  // Delete the old copy recorded by the marker, then clear it. NEVER auto-called
  // — only on explicit user confirm from the UI. Idempotent (a crash mid-delete
  // leaves the marker so this can be retried).
  ipcMain.handle('dataRoot:deleteOld', () => {
    const marker = readMarker(migrationMarkerPath, migrationFs)
    if (!marker) return
    deleteOldCopy(marker.oldPath, defaultDataDir, migrationFs, path.join)
    clearMarker(migrationMarkerPath, migrationFs)
  })

  // Dismiss the delete-old prompt WITHOUT deleting: the user keeps the old copy
  // on disk (to remove manually later). Clears the marker so this is a one-time
  // prompt rather than a nag on every launch. Non-destructive.
  ipcMain.handle('dataRoot:dismissCleanup', () => {
    clearMarker(migrationMarkerPath, migrationFs)
  })

  // App-managed content downloads (ADR 0039) — driven by the model
  // feature (models:* below), never by the renderer directly. The lifecycle
  // itself is pure + DI (contentDownload.ts); these deps bind it to node:fs,
  // fflate, and Electron net.fetch — Chromium's network stack, which honors the
  // system proxy configuration (incl. SOCKS) that the ureq-based sidecar
  // downloader documented in docs/setup.md cannot.
  const codesign = (args: string[]): Promise<void> => new Promise((resolve, reject) => {
    execFile('/usr/bin/codesign', args, (err, _stdout, stderr) => {
      if (err) reject(new Error(`codesign ${args.join(' ')}: ${String(stderr).trim() || err.message}`))
      else resolve()
    })
  })
  const macContentSignDeps: ContentSignDeps = {
    listFiles: (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      // Dirent types come from lstat: symlinks are skipped, never followed.
      .filter((d) => d.isFile())
      .map((d) => path.join(d.parentPath, d.name)),
    readHead: (p, n) => {
      const fd = fs.openSync(p, 'r')
      try {
        const buf = Buffer.alloc(n)
        const read = fs.readSync(fd, buf, 0, n, 0)
        return buf.subarray(0, read)
      } finally { fs.closeSync(fd) }
    },
    verify: (p) => codesign(['--verify', p]).then(() => true, () => false),
    sign: (paths) => codesign(['--force', '--sign', '-', ...paths]),
  }
  const contentDeps: ContentDeps = {
    fs: {
      mkdirp: (d) => { fs.mkdirSync(d, { recursive: true }) },
      rm: (p) => { fs.rmSync(p, { recursive: true, force: true }) },
      rename: (from, to) => { fs.renameSync(from, to) },
      statBytes: (p) => {
        try { const s = fs.statSync(p); return s.isFile() ? s.size : null } catch { return null }
      },
      listDir: (d) => {
        try { return fs.readdirSync(d) } catch { return [] }
      },
      readText: (p) => {
        try { return fs.readFileSync(p, 'utf8') } catch { return null }
      },
      writeText: (p, t) => { fs.writeFileSync(p, t, 'utf8') },
      writeBytes: (p, data) => { fs.writeFileSync(p, data) },
      // Large chunks: this is the resume prefix re-hash, a sequential pass over
      // up to a few GB that should be disk-bound, not call-bound.
      readChunks: (p) => fs.createReadStream(p, { highWaterMark: 4 << 20 }),
      openWrite: (p, mode) => {
        const fd = fs.openSync(p, mode === 'append' ? 'a' : 'w')
        return {
          write: (c: Uint8Array) => { fs.writeSync(fd, c) },
          close: () => { fs.closeSync(fd) },
        }
      },
    },
    http: {
      get: async (url, signal, opts) => {
        const headers: Record<string, string> = {}
        if (opts?.rangeStart) headers['Range'] = `bytes=${opts.rangeStart}-`
        const res = await net.fetch(url, { signal, headers })
        if (!res.ok || !res.body) {
          // A status the downloader rules on (416 → discard the partial,
          // anything else → transfer failure). Whatever body came with it is
          // irrelevant — release the connection and hand back the status.
          void res.body?.cancel().catch(() => {})
          return { status: res.status, stream: (async function* () {})() }
        }
        const reader = res.body.getReader()
        // Manual reader loop instead of relying on ReadableStream's async
        // iterability — Electron's fetch Response body is a web stream whose
        // @@asyncIterator support varies by version; getReader() does not.
        return {
          status: res.status,
          stream: {
            async *[Symbol.asyncIterator]() {
              for (;;) {
                const { done, value } = await reader.read()
                if (done) return
                yield value
              }
            },
          },
        }
      },
    },
    readZipEntries: async (archivePath) => {
      const { unzipSync } = await import('fflate')
      const raw = fs.readFileSync(archivePath)
      const entries = unzipSync(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
      return Object.entries(entries).map(([p, data]) => ({ path: p, data }))
    },
    // Rust stateless compute (ADR 0039) — native bzip2/gzip for archives up to
    // the 234 MB model one; the tar crate's unpack containment is the traversal
    // guard, and its unpack is what carries modes and symlinks across.
    extractTar: async (archivePath, destDir) => {
      await backend!.invoke('content_extract_archive', JSON.stringify({ archivePath, destDir }))
    },
    // macOS only (ADR 0039): Apple Silicon SIGKILLs code whose signature does
    // not cover its bytes, and the upstream sherpa-onnx osx-arm64 tarball
    // ships its libonnxruntime that way — re-sign what fails to verify, ad hoc,
    // before the install is marked complete.
    ...(process.platform === 'darwin' ? { sealInstall: async (dir: string) => {
      await resignInvalidMachO(macContentSignDeps, dir)
    } } : {}),
    join: path.join,
    downloadsDir: dataRoot.downloadsDir,
    partialDir: path.join(dataRoot.cacheDir, 'content-partial'),
    now: () => new Date().toISOString(),
  }
  const contentPlatform = contentPlatformKey(process.platform, process.arch)
  // Leftovers from a previous run: partials the catalog still vouches for stay
  // (they resume), everything else dies here, before any new stream opens.
  sweepStalePartials(contentDeps, CONTENT_CATALOG, contentPlatform)

  // Fill blank speech-config fields from installed managed content — the ADR
  // 0039 consumer. The only-if-blank / whole-pair rules live in the pure
  // speechAutofillPlan (unit-tested); this closure just applies the plan — the
  // next speech call's snapshot reads the store.
  const autofillSpeechFromContent = (): void => {
    const plan = speechAutofillPlan(
      CONTENT_CATALOG,
      contentPlatform,
      (item) => itemStatus(contentDeps, item, contentPlatform),
      speechConfig.get().local,
      path.join,
    )
    for (const { backend: tag, config } of plan) {
      speechConfig.apply({ local: { backend: tag, config } })
    }
  }
  // The VLM twin of the above: the VLM subsystem is stateless too
  // (ADR 0024), so persisting to the store IS the whole apply — the next
  // describe_clip reads it through the injected snapshot.
  const autofillVlmFromContent = (): void => {
    const plan = vlmAutofillPlan(
      CONTENT_CATALOG,
      contentPlatform,
      (item) => itemStatus(contentDeps, item, contentPlatform),
      vlmConfig.get().local,
      path.join,
    )
    for (const { backend: tag, config } of plan) {
      vlmConfig.apply({ local: { backend: tag, config } })
    }
  }
  // Content installed in an earlier run but never wired (e.g. the app quit
  // between install and apply) heals on the next boot.
  autofillSpeechFromContent()
  autofillVlmFromContent()

  // The download queue (contentQueue.ts) is the one owner of "what is on its
  // way", so the Settings model card is a projection that can unmount
  // mid-stream and a renderer reload changes nothing. Items run one at a time;
  // each run is a resumable downloadItem. Three sinks are bound here:
  //  - a `models:changed` ping to the renderer on every queue change, which is
  //    what re-reads the model view mid-download,
  //  - autofill after every install — each plan is a no-op for items it does
  //    not claim, so neither consumer needs to know which family just landed,
  //  - one LogBus op per item (Started → Progress at ≤1 Hz → Ok/Err under one
  //    op_id, so the console collapses it to one row; the message carries
  //    the percentage, which the log line shows OUTSIDE Settings),
  //  - the pending-id list persisted under cache/, which is what lets a quit
  //    mid-download pick up where it stopped at the next boot.
  const contentQueueFile = path.join(dataRoot.cacheDir, 'content-queue.json')
  const readPersistedQueue = (): string[] => {
    try {
      const raw = JSON.parse(fs.readFileSync(contentQueueFile, 'utf8')) as unknown
      return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
    } catch { return [] }
  }
  // Emitted through backend.invoke directly — the ts-actor-host emitLog seam
  // omits op_id/op_state — and swallowed on failure: pre-workspace there IS no
  // bus (docs/status-log.md), and a log failure must never touch a download.
  const emitContentOp = (
    opId: string,
    opState: { state: 'Started' | 'Ok' | 'Err' } | { state: 'Progress'; progress: number },
    message: string,
    level: 'info' | 'error' = 'info',
  ): void => {
    try {
      void backend!.invoke('log_emit', JSON.stringify({
        input: {
          level,
          category: { kind: 'Job' },
          source: { kind: 'User' },
          message,
          op_id: opId,
          op_state: opState,
        },
      })).catch(() => {})
    } catch { /* no bus yet */ }
  }
  const contentOpIds = new Map<string, string>()
  const contentLastLogAt = new Map<string, number>()

  const queue = new ContentQueue({
    catalog: CONTENT_CATALOG,
    isInstalled: (item) => itemStatus(contentDeps, item, contentPlatform).state === 'installed',
    totalBytesOf: (item) => (contentPlatform ? item.platforms[contentPlatform]?.bytes : undefined) ?? 0,
    download: (item, onProgress, signal) =>
      downloadItem(contentDeps, item, contentPlatform, onProgress, signal),
    onChange: (snapshot) => {
      emitToRenderer(MODEL_EVENTS.changed, {})
      exampleProjects?.queueChanged(snapshot)
    },
    onInstalled: () => {
      // Preparation does not mutate execution config. Activation owns that boundary.
    },
    onItemEvent: (item, ev) => {
      const opId = contentOpIds.get(item.id)
      switch (ev.kind) {
        case 'started': {
          const fresh = randomUUID()
          contentOpIds.set(item.id, fresh)
          contentLastLogAt.set(item.id, 0)
          emitContentOp(fresh, { state: 'Started' }, `Downloading ${item.id}`)
          break
        }
        case 'progress': {
          if (!opId) break
          const nowMs = Date.now()
          if (nowMs - (contentLastLogAt.get(item.id) ?? 0) < 1000) break
          contentLastLogAt.set(item.id, nowMs)
          emitContentOp(
            opId,
            { state: 'Progress', progress: ev.ratio },
            `Downloading ${item.id} ${Math.round(ev.ratio * 100)}%`,
          )
          break
        }
        case 'ok':
          if (opId) emitContentOp(opId, { state: 'Ok' }, `Downloaded ${item.id}`)
          contentOpIds.delete(item.id)
          break
        case 'cancelled':
          // Cancel keeps the partial, so to the log this is a pause, and it
          // closes the op cleanly — not an error.
          if (opId) emitContentOp(opId, { state: 'Ok' }, `Paused download of ${item.id}`)
          contentOpIds.delete(item.id)
          break
        case 'error':
          if (opId) emitContentOp(opId, { state: 'Err' }, `Download failed for ${item.id}: ${ev.message}`, 'error')
          contentOpIds.delete(item.id)
          break
      }
    },
    onPendingChanged: (ids) => {
      try { fs.writeFileSync(contentQueueFile, JSON.stringify(ids), 'utf8') } catch (e) {
        console.warn('[main] content queue persist failed', e)
      }
    },
    now: () => Date.now(),
  })
  contentQueue = queue
  models = createModelFeature({
    dir: app.getPath('userData'), cacheDir: dataRoot.cacheDir, atomicFs,
    content: contentDeps, platform: contentPlatform, queue,
    speech: speechConfig, vlm: vlmConfig, backend: backend!,
    changed: () => emitToRenderer(MODEL_EVENTS.changed, {}),
    activated: () => emitToRenderer(MODEL_EVENTS.activated, {}),
  })

  // The example projects (ADR 0204): their packs ride the same queue, so a
  // download cut off by a quit resumes with the rest below.
  const contentFiles = createModelDownloads(contentDeps)
  exampleProjects = createExampleProjects({
    catalog: CONTENT_CATALOG,
    platform: contentPlatform,
    queue,
    cachedPack: (item) => {
      const status = itemStatus(contentDeps, item, contentPlatform)
      return status.state === 'installed' ? status.entryPath : null
    },
    hashFile: (file) => new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256')
      fs.createReadStream(file, { highWaterMark: 4 << 20 })
        .on('data', (chunk) => hash.update(chunk))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex')))
    }),
    removeDownload: (item) => contentFiles.removeContent(item.id),
    unpack: (archive, parent, opts) => {
      const packer = tsHost?.packer
      if (!packer) throw new Error('Packing is not available')
      return packer.unpack(archive, parent, opts)
    },
    cancelUnpack: () => { tsHost?.packer?.cancel() },
    open: async (dir) => { await tsHost!.projects.open(dir) },
    records: () => appSettings.get().example_projects ?? {},
    setRecord: (id, record) => {
      emitToRenderer('app_settings:changed', appSettings.apply({ example_project_change: { id, record } }))
    },
    isProject: (dir) => fs.existsSync(path.join(dir, PROJECT_FILE)),
    occupied: async (target) => {
      try {
        const stat = await fs.promises.stat(target)
        return !stat.isDirectory() || (await fs.promises.readdir(target)).length > 0
      } catch (error) {
        // Only a missing path is free; one that cannot be read is never written into.
        return (error as NodeJS.ErrnoException).code !== 'ENOENT'
      }
    },
    defaultParent: async () => {
      const last = recents.lastNewProjectParent()
      if (last) {
        try { if ((await fs.promises.stat(last)).isDirectory()) return last } catch { /* gone: Documents */ }
      }
      return app.getPath('documents')
    },
    join: path.join,
    changed: (statuses) => emitToRenderer(EXAMPLE_PROJECTS_CHANGED_EVENT, statuses),
    warn: (message, error) => console.warn(message, error),
  })

  // Resume what the previous run left pending. Installed entries are skipped by
  // enqueue itself; ids the catalog no longer knows are dropped here rather
  // than thrown at — a catalog that retired an item must never wedge boot.
  const persisted = readPersistedQueue().filter((id) => CONTENT_CATALOG.some((i) => i.id === id))
  if (persisted.length > 0) {
    const restored = queue.enqueue(persisted)
    if (restored.entries.length === 0) {
      // Everything named was already installed — clear the stale list.
      try { fs.writeFileSync(contentQueueFile, '[]', 'utf8') } catch { /* cache only */ }
    }
  }

  // fs:* — direct main-process filesystem access for the renderer (write/append/
  // read/remove/readDir). Confined to APP-MANAGED roots: the OS temp dir (export
  // scratch), userData (small config/state), the data root (backend cache +
  // Motifs, possibly outside userData), and the active workspace. The
  // renderer is first-party (contextIsolation+sandbox, no remote content / no
  // <webview>) and the final export files + project saves go through Rust (not
  // this surface), so the whitelist breaks nothing — it just caps the blast
  // radius of an XSS/CSP breach: a compromised renderer can no longer read,
  // overwrite, or recursively delete arbitrary paths on disk. The workspace
  // path is fetched from the BACKEND (the authority), so a compromised renderer
  // can't widen its own scope by lying about which folder is "the workspace".
  //
  // NOTE: arbitrary user-imported MEDIA is served read-only by the separate
  // weftcut-media:// protocol below (those paths come from the import dialog and
  // can live anywhere), which is deliberately NOT confined here.
  let cachedWorkspace: string | null = null
  const refreshWorkspace = async (): Promise<void> => {
    try {
      cachedWorkspace = JSON.parse(await backend!.invoke('workspace_dir', '{}')) as string | null
    } catch {
      /* keep the last-known value on a query error */
    }
  }
  const fsRoots = (): string[] => {
    // `dataRoot` is resolved earlier in this same whenReady closure (before the
    // Backend/UserMotifStore), so it is in scope here. The backend media cache +
    // user Motifs now live under it (possibly outside userData), so it must be
    // an explicitly allowed root.
    const roots = [app.getPath('temp'), app.getPath('userData'), dataRoot.dataRoot]
    if (cachedWorkspace) roots.push(cachedWorkspace)
    return roots
  }
  // Resolve `p` and assert it sits under an allowed root, else throw. Static
  // roots (temp/userData/dataRoot) are checked first with no backend round-trip;
  // only a miss re-queries the workspace (it may have just opened) and retries —
  // so the hot path (export temp appends) never touches the backend.
  const guardFsPath = async (p: string): Promise<string> => {
    const abs = path.resolve(p)
    if (isAllowed(abs, fsRoots())) return abs
    await refreshWorkspace()
    if (isAllowed(abs, fsRoots())) return abs
    throw new Error(`fs access denied: ${abs} is outside the allowed roots (temp, userData, data root, workspace)`)
  }

  ipcMain.handle(
    'fs:writeFile',
    async (_e, { path: p, data, append }: { path: string; data: Uint8Array; append?: boolean }) => {
      const abs = await guardFsPath(p)
      const buf = Buffer.from(data)
      if (append) fs.appendFileSync(abs, buf)
      else fs.writeFileSync(abs, buf)
    },
  )
  ipcMain.handle('fs:writeTextFile', async (_e, { path: p, data }: { path: string; data: string }) => {
    fs.writeFileSync(await guardFsPath(p), data, 'utf8')
  })
  ipcMain.handle('fs:mkdir', async (_e, { path: p, recursive }: { path: string; recursive?: boolean }) => {
    fs.mkdirSync(await guardFsPath(p), { recursive: recursive ?? false })
  })
  ipcMain.handle('fs:readFile', async (_e, { path: p }: { path: string }) => fs.readFileSync(await guardFsPath(p)))
  const assertFontSender = (event: Electron.IpcMainInvokeEvent) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)
      throw new Error('Untrusted font request')
  }
  const fontFamilyArg = (args: unknown): string => {
    const family = (args as { family?: unknown } | null)?.family
    if (typeof family !== 'string' || !family.trim() || family.length > 512) throw new Error('Invalid font family')
    return family.trim()
  }
  ipcMain.handle('font:index', (event) => {
    assertFontSender(event)
    return fontCatalog.index()
  })
  ipcMain.handle('font:bytes', async (event, args: unknown) => {
    assertFontSender(event)
    const sha256 = (args as { sha256?: unknown } | null)?.sha256
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid font face')
    return fontCatalog.faceBytes(sha256)
  })
  // The whole list, so it waits for the system scan.
  ipcMain.handle('font:listFamilies', async (event) => {
    assertFontSender(event)
    await fontCatalog.scanSystem().catch(() => {})
    return fontCatalog.listFamilies()
  })
  ipcMain.handle('project-fonts:view', (event) => {
    assertFontSender(event)
    return fontStore.view()
  })
  ipcMain.handle('project-fonts:exclude', (event, args: unknown) => {
    assertFontSender(event)
    return fontStore.exclude(fontFamilyArg(args))
  })
  ipcMain.handle('project-fonts:allow', (event, args: unknown) => {
    assertFontSender(event)
    return fontStore.allow(fontFamilyArg(args))
  })

  // One frame port per native-sink export: the page passes it on to the
  // export's sender worker, and every frame it carries goes to ffmpeg's stdin.
  ipcMain.handle('export:videosink_port', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)
      throw new Error('Untrusted video sink port request')
    const { port1, port2 } = new MessageChannelMain()
    serveSinkPort(port1, frame => backend!.exportVideoSinkWrite(frame))
    event.sender.postMessage('export:videosink_port', null, [port2])
  })
  ipcMain.handle('fs:remove', async (_e, { path: p }: { path: string }) => {
    fs.rmSync(await guardFsPath(p), { force: true, recursive: true })
  })
  ipcMain.handle('fs:exists', async (_e, { path: p }: { path: string }) => fs.existsSync(await guardFsPath(p)))
  ipcMain.handle('fs:readDir', async (_e, { path: p }: { path: string }) =>
    fs.readdirSync(await guardFsPath(p), { withFileTypes: true }).map((d) => ({
      name: d.name,
      isDirectory: d.isDirectory(),
      isFile: d.isFile(),
      isSymlink: d.isSymbolicLink(),
    })),
  )

  registerMotifProtocol(motifHandler)

  protocol.handle('weftcut-media', async (request) => {
    // URL form: weftcut-media://localhost/<encodeURIComponent(absPath)>
    const u = new URL(request.url)
    const abs = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (!path.isAbsolute(abs)) {
      return new Response('bad path', { status: 403 })
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(abs)
    } catch {
      return new Response('not found', { status: 404 })
    }
    if (!stat.isFile()) return new Response('not a file', { status: 404 })

    const total = stat.size
    const range = request.headers.get('Range')
    const headersBase: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length',
      // A DEFINITE binary Content-Type is load-bearing for performance, not just
      // correctness. With this header absent, Chromium's loader for the
      // `standard`+`supportFetchAPI` scheme sniffs the body and runs a
      // `TextResourceDecoder` over the WHOLE range on the RENDERER MAIN THREAD —
      // measured at ~77 ms per 8 MiB mediabunny read on a 4K source (a
      // `contentTracing` capture named it: ResponseBodyLoader::DidFinishLoadingBody
      // → TextResourceDecoder::Decode {data_len: 8388608}), which is the periodic
      // ~0.9 s preview stutter on the WebCodecs 4K lane. Tagging the body binary
      // skips that decode entirely. `application/octet-stream` is the safe
      // default for containers; images need their real type (mediaMime.ts).
      'Content-Type': mediaMimeForExt(path.extname(abs)),
    }

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (!m) return new Response('bad range', { status: 416 })
      let start = m[1] === '' ? 0 : parseInt(m[1], 10)
      let end = m[2] === '' ? total - 1 : parseInt(m[2], 10)
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        return new Response('range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}` },
        })
      }
      if (end >= total) end = total - 1
      const stream = fs.createReadStream(abs, { start, end })
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
        status: 206,
        headers: {
          ...headersBase,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1),
        },
      })
    }

    const stream = fs.createReadStream(abs)
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 200,
      headers: { ...headersBase, 'Content-Length': String(total) },
    })
  })

  const win = await createWindow()
  win.webContents.on('render-process-gone', () => { void exportJobs.rendererGone().catch(console.error); });
  win.on('close', event => {
    if (quitNeedsConfirm()) {
      event.preventDefault();
      void confirmQuit().then(confirmed => { if (confirmed && !win.isDestroyed()) win.close(); }).catch(console.error);
      return;
    }
    // Closing the editor quits (quitWithEditor), whatever other window is
    // open: none of them can host the editing a Cancel returns to. Its final
    // save runs here, while the editor can still host the question and survive
    // a Cancel; by before-quit it would already be gone.
    if (quitFlushed || !tsHost) return;
    event.preventDefault();
    void finishQuitSave().then(quit => { if (quit && !win.isDestroyed()) win.close(); });
  });
  // A Windows shutdown, restart or sign-out reaches neither the handler above
  // nor `before-quit`: this is all the quit that session gets (sessionEnd.ts).
  win.on('session-end', event => endSession(event.reasons, {
    save: () => tsHost?.saveNow(),
    flush: [() => workspaceStore?.flush(), () => windowGeometryStore?.flush()],
    diagnostics: { record: recordDiagnostic, failure: recordDiagnosticFailure, close: closeDiagnostics },
  }));

  win.once('ready-to-show', () => win.show())
  updates.start()

  // LANDMINE: no `activate` handler re-creating a window on zero. The quit gate
  // (windows.ts) leaves no windowless app for one to serve, and a Dock click
  // inside the before-quit flush would have it resurrect a window the quit has
  // stopped waiting for — the hazard MotifCapturer.shutdown already guards.
})

// Backstop for a window opened outside createWindow/createSecondary. The real
// quit decision is quitWithEditor (windows.ts), which explains why this event
// cannot be trusted; a double quit is absorbed by quitFlushed below.
// No platform test, for the same reason the gate carries none — a windowless
// WeftCut is never a state to leave running.
app.on('window-all-closed', () => app.quit())

// Flush the TS actor's debounced autosave before the process exits — an edit the
// autosave timers have not written yet would otherwise be lost on quit
// (autosave.stop() drops the pending timers rather than firing them). Async-quit
// pattern: preventDefault, settle the save (finishQuitSave), then re-quit; the
// quitFlushed guard lets the re-entrant before-quit that app.quit() raises
// through to the teardown. A null tsHost skips the save: nothing to flush before
// whenReady constructs the host.
//
// LANDMINE: the save runs BEFORE the teardown below. A failed save can end in
// Cancel, and the app then keeps running: the capturer, baker and watchers must
// still be alive. A failed `shutdown` leaves the project and its services as
// they were (the update restart relies on the same).
let quitFlushed = false
app.on('before-quit', (event) => {
  if (quitNeedsConfirm()) {
    event.preventDefault();
    void confirmQuit().then(confirmed => { if (confirmed) app.quit(); }).catch(console.error);
    return;
  }
  if (!quitFlushed && tsHost) {
    event.preventDefault()
    void finishQuitSave().then(quit => { if (quit) app.quit() })
    return
  }
  motifWatcher?.close(); motifWatcher = null
  projectMotifWatcher?.close(); projectMotifWatcher = null
  // Abort an in-flight content download so its file handle closes at a chunk
  // boundary. The partial and the persisted queue both stay: the next boot
  // resumes exactly there. Idempotent, so the re-entrant before-quit is fine.
  contentQueue?.shutdown()
  // Abort in-flight bakes and stop watching the actor: an ffmpeg child that
  // outlives the quit holds the artifact's temp file open.
  audioFxBaker?.dispose(); audioFxBaker = null
  // Before Electron starts closing windows: a capture that outlives them rebuilds
  // the offscreen host and wedges the quit (see MotifCapturer.shutdown).
  motifCaptureClosed = true
  motifCapturer?.shutdown()
  // Flush the debounced Workspace-layout write synchronously — an arrangement
  // change made inside the debounce window would otherwise be dropped on quit.
  workspaceStore?.flush()
  // Same for window geometry. The window's own `close` handler also flushes
  // (covering macOS ⌘W, which never quits); this covers quitting via the app
  // menu / Cmd+Q, where before-quit precedes the window close.
  windowGeometryStore?.flush()
})

/** The quit's final save, asked once however many quit paths race to it:
 *  true to go on quitting. `shutdown`, not a plain save: it also shuts the MCP
 *  gate first, so an agent write racing the quit is refused rather than
 *  answered as success and then lost with the dropped autosave timer. On
 *  Cancel `shutdown` has already reopened the gate, and quitFlushed stays
 *  false so the next quit saves again. */
let quitSave: Promise<boolean> | undefined
function finishQuitSave(): Promise<boolean> {
  const host = tsHost
  if (!host) return Promise.resolve(true)
  quitSave ??= settleQuitSave({
    save: () => host.shutdown(),
    unsaved: () => host.hasUnsavedEdits(),
    ask: async (error) => {
      const options = quitSaveDialog(app.getLocale().toLowerCase().startsWith('zh'), error)
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
      const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
      return QUIT_SAVE_CHOICES[response] ?? 'cancel'
    },
    discard: () => host.abandon(),
  })
    .catch((error) => { console.warn('[main] quit save failed', error); return true })
    .then((quit) => { quitFlushed = quit; return quit })
    .finally(() => { quitSave = undefined })
  return quitSave
}

/** Something quitting would end without asking: an export (running, or
 *  waiting to retry its save) or a transcription / description job. */
function quitNeedsConfirm(): boolean {
  return !!tsHost?.exportJobs?.isActive() || (computeJobs?.running() ?? 0) > 0
}

/** The one question every way of quitting asks (window close, app quit, update
 *  restart). Each kind of work gets its own prompt, and NOTHING is ended until
 *  every prompt is confirmed — staying at the second must not have already
 *  discarded what the first was about. */
let quitPrompt: Promise<boolean> | undefined;
function confirmQuit(): Promise<boolean> {
  if (quitPrompt) return quitPrompt;
  const jobs = tsHost?.exportJobs;
  const exporting = !!jobs?.isActive();
  const computing = computeJobs?.running() ?? 0;
  if (!exporting && computing === 0) return Promise.resolve(true);
  quitPrompt = (async () => {
    const zh = app.getLocale().startsWith('zh');
    if (exporting) {
      const result = await dialog.showMessageBox({type:'question',
        message:zh ? '导出尚未完成，是否取消并退出？' : 'An export is unfinished. Cancel it and quit?',
        detail:zh ? '等待重试的导出也会被丢弃。' : 'Pending export results will be discarded.',
        buttons:zh ? ['留在应用','取消导出并退出'] : ['Stay','Cancel export and quit'], defaultId:0,cancelId:0});
      if (result.response !== 1) return false;
    }
    if (computing > 0) {
      const result = await dialog.showMessageBox({type:'question',
        message:zh ? '转写或描述仍在进行，是否中止并退出？' : 'A transcription or description is still running. Stop it and quit?',
        detail:zh ? `将取消 ${computing} 个任务，尚未返回的结果不会保留。` : `${computing} job(s) will be cancelled; results not returned yet are lost.`,
        buttons:zh ? ['留在应用','中止并退出'] : ['Stay','Stop and quit'], defaultId:0,cancelId:0});
      if (result.response !== 1) return false;
    }
    // Native children (ffmpeg, the engines) are reaped per job, not left to
    // the process exit.
    computeJobs?.cancelAll();
    // Bounded: an export whose cancel never settles is abandoned, not waited on.
    if (exporting) await jobs!.drainForQuit();
    return true;
  })().finally(() => { quitPrompt = undefined; });
  return quitPrompt;
}
