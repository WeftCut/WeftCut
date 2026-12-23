import { activePreviewAudioEngine } from "../render/audio/previewAudioSession";
import type { PlaybackSnapshot, AudioTransportStats } from "../render/audio/PreviewAudioEngine";
// Dev/E2E-only control surface. Installed ONLY when
// import.meta.env.VITE_WEFTCUT_E2E === "1" (set by the e2e build), so it is
// absent from normal production bundles (the dynamic import behind that static
// check is dead-code-eliminated). Lets the e2e spec drive a real
// new-project -> import -> place -> export through the SAME code paths the UI
// uses, in the real Electron renderer.
//
// Two-part because the editor (App, where the export lives) only mounts AFTER a
// project is open: main.tsx installs `newProjectAndEnter` (create workspace +
// flip Root to the editor stage); App installs `exportClip` once mounted.
import {
  importMedia,
  addTrack,
  addMediaLayer,
  addMotif,
  approveMotifProposal,
  listMotifProposals,
  rejectMotifProposal,
  type MotifProposal,
  projectNewWorkspace,
  projectOpen,
  projectClose,
  projectSummary,
  updateLayerParams,
  workspaceDir,
  type AudioPatch,
  type CanvasPreset,
  type LayerSummary,
  type MediaSummary,
  type ProjectSummary,
} from "../ipc";
import { layerRateNumber, sourceIn, sourceOut } from "../layerTiming";
import { approximateTime } from "../timeMapping";
import { layerFxState, readyPeaksKey } from "../state/audioFxStore";
import { captureMotifFrame } from "../render/motifs/host";
import { syncProjectMotifsFromBackend } from "../render/motifs/syncCatalog";
import { hashCacheKey } from "../render/motifs/frameCache";
import { sharedMotifFrameCache, sharedBakedKeyIndex } from "../render/motifs/motifFrameSource";
import { motifFrameDescriptor } from "../render/motifs/motifFrameDescriptor";
import {
  currentMotifFrameReader,
  idleMotifReaderStats,
  motifFrameReader,
  type MotifReaderStats,
} from "../render/motifs/MotifFrameReader";
import { getMotif } from "../render/motifs/catalog";
import { requestPrebake } from "../render/motifs/prebakeIntents";
import { mergeSettings, type ExportSettings } from "../render/exportSettings";
import { getGizmoProbe } from "../preview/gizmoProbeRegistry";
import { playheadTimeUs } from "../state/playheadStore";
import { settleProjectStore, rootCompositionOf, useProjectStore } from "../state/projectStore";
import {
  openComposition,
  useCompositionAnchorStore,
  type CompositionCrumb,
} from "../state/compositionAnchorStore";
import {
  currentSelection,
  gapOf,
  layerIdsOf,
  primaryLayerIdOf,
} from "../state/selectionStore";
import {
  setPreferProxies,
  setProxyOverride,
} from "../state/proxyPreferenceStore";
import {
  transportPause,
  transportPlay,
  transportSeek,
} from "../state/playbackStore";
import {
  resetStageTimers,
  setStageProfiling,
  stageSnapshot,
  type StageSnapshot,
} from "../render/perf/stageTimers";
import { resolveDecode } from "../render/decodeRoute";
import { exists, readDir } from "@/bridge/fs";
import { join as pathJoin } from "@/bridge/path";
import { MotifSprite } from "../render/sprite/MotifSprite";
import type { ResolvedMotifView } from "../render/resolveView";
import { ImageOverlaySprite } from "../render/sprite/ImageOverlaySprite";
import { decodeAnimatedImage } from "../render/sprite/animatedImageCache";
import type { ResolvedImageOverlayView } from "../render/resolveView";
import { convertFileSrc, invoke } from "@/bridge/ipc";
import { buildPanGraph, constantPanGains } from "../render/audio/panGraph";
import type { AudioRole } from "../ipc";
import type { MotifBakeSnapshot } from "../../shared/motifs/baking";
import {
  decodeBenchRun,
  decodeBenchPhase,
  decodeBenchOrderCheck,
  decodeBenchConcurrentOrderCheck,
  decodeBenchBudgetProbe,
  decodeBenchHwFallbackProbe,
  type BenchArgs,
  type BenchResult,
  type OrderCheckArgs,
  type OrderCheckResult,
  type ConcurrentOrderCheckArgs,
  type ConcurrentOrderCheckResult,
  type BudgetProbeResult,
  type HwFallbackProbeArgs,
  type HwFallbackProbeResult,
} from "../render/decoder/decodeBench";
import type { ActiveClipProbe, CompositorPerfSnapshot } from "../render/Compositor";
import { getPreviewGpuBudget, type PreviewGpuBudgetSnapshot } from "@/bridge/previewGpu";
import { useDerivativeJobsStore } from "../state/derivativeJobsStore";
import {
  ensureWaveformWindow,
  registerWaveformProducer,
  type WaveformSourceLike,
  type WaveformWindow,
} from "../timeline/tileEngine/WaveformTileProducer";

type RunExport = (
  settings: ExportSettings,
  outputPath: string,
  range?: { startUs: number; endUs: number },
  overwrite?: boolean,
) => Promise<void>;

export interface E2EHook {
  nativeVideoTicks?: (listener: (tick: import("../../shared/nativeViewer").Tick) => void) => () => void;
  nativeVideoStages?: typeof import("../render/native/page").pictureStages;
  nativeVideoScreen?: () => import("../../shared/nativeViewer").Screen | null;
  nativeVideoCaptureAt?: (us: number) => Promise<PreviewFrameCapture>;
  nativeVideoPicture?: import("../../shared/nativeViewer").ReadPicture;
  /** Exercise the renderer's real accepted-command/view barrier. */
  publishedCommand(args: { command: string; args?: Record<string, unknown>; afterMutation?: boolean }): Promise<{ value: unknown; summary: ProjectSummary | null }>;
  projectStoreSummary(): ProjectSummary | null;
  /// Create a blank workspace with `canvas` dims at `<parentFolder>/<name>/`,
  /// replacing the actor state, then flip Root to the editor stage (which
  /// mounts App + installs `exportClip`). Wait for `exportClip` to appear
  /// before calling it.
  newProjectAndEnter(args: {
    parentFolder: string;
    name: string;
    canvas: CanvasPreset;
  }): Promise<void>;
  /// Save, hop Root back to the StartupScreen (unmounting App), reopen the
  /// project at `path`, and re-enter the editor — the real close-and-reopen
  /// flow (the only in-session way to switch projects). Dev/e2e only.
  motifReopenProject(args: { path: string }): Promise<void>;
  /// Import `mediaAbsPath`, place it 1:1 at t=0 on a fresh video track, and
  /// export to `outputAbsPath`. `settings` overlays DEFAULT_EXPORT_SETTINGS
  /// (H.264/mp4, follow-composition res+fps). `range` trims the export to
  /// `[startUs, endUs)` (audio + video); omit for the whole composition.
  /// `audioPatches` drives the audio-engine conformance specs: N patches
  /// place N copies of the clip (each on its own track) and apply patch i to
  /// the i-th auto-paired Audio layer (gain/pan/fades/mute) before export.
  /// Rejects if no output is written.
  exportClip(args: {
    mediaAbsPath: string;
    outputAbsPath: string;
    settings?: Partial<ExportSettings>;
    range?: { startUs: number; endUs: number };
    audioPatches?: AudioPatch[];
    /// How long the pre-export readiness wait may take (see
    /// waitForMediaExportReady). Driven from the Node side so it can carry
    /// WEFTCUT_E2E_STALL_SCALE, which nothing inside the renderer can read.
    readyTimeoutMs?: number;
  }): Promise<void>;
  /// Import `mediaAbsPath` and place it 1:1 at `tStartUs` (default 0) on a
  /// fresh track — the same IPC chain the UI uses — WITHOUT exporting.
  /// Returns the new ids plus the media's classified kind as the project
  /// store sees it. Used by the media-support specs (still images /
  /// audio-only files) together with `weftcutSeekUs` +
  /// `weftcutSampleComposite` for preview-level assertions.
  importAndPlaceMedia(args: {
    mediaAbsPath: string;
    tStartUs?: number;
  }): Promise<{ mediaId: string; layerId: string; kind: string; compositionId: string }>;
  /// Place an ALREADY-imported media 1:1 at `tStartUs` (default 0) on a fresh
  /// track — the placement half of `importAndPlaceMedia`. Lets a spec put N
  /// copies of ONE mediaId on the timeline (the same-source overlap export
  /// scenarios); re-importing the file would mint a new mediaId and dodge the
  /// shared-source decoder path under test.
  placeMediaLayer(args: {
    mediaId: string;
    tStartUs?: number;
  }): Promise<{ layerId: string; compositionId: string }>;
  /// Resolve once `resolveDecode(media).exportPath` is non-null — for a
  /// Video source that means the proxy/bypass route has been decided AND any
  /// needed proxy has landed. The animated-gif spec uses this to prove the
  /// gif routes through the video pipeline to an export-ready state.
  waitMediaExportReady(args: { mediaId: string; timeoutMs?: number }): Promise<void>;
  /// Export the CURRENT timeline as-is (no import/placement) to
  /// `outputAbsPath`. Lets a spec compose a multi-media timeline via
  /// `importAndPlaceMedia` and then drive the REAL export path, including
  /// both readiness gates (video proxies + audio conform). Rejects if no
  /// output is written.
  exportTimeline(args: {
    outputAbsPath: string;
    settings?: Partial<ExportSettings>;
    range?: { startUs: number; endUs: number };
  }): Promise<void>;
  /// The media's conform cache path as the project store sees it (null until
  /// the conform job lands). Cache-surgery specs (conform invalidation) read
  /// the real absolute path here instead of reconstructing the cache layout.
  mediaConformPath(args: { mediaId: string }): string | null;
  /// Sample the renderer's real waveform tile path at source times. This goes
  /// through WaveformTileProducer + TileEngine (including not_ready/pending
  /// retries), exactly like TimelineWaveform, instead of reading the backend
  /// peaks file directly.
  sampleWaveformRms(args: {
    mediaId: string;
    timesUs: number[];
    pxPerSec?: number;
    windowMs?: number;
    timeoutMs?: number;
  }): Promise<{ peaksPerSecond: number; rms: number[] }>;
  /// The same tile path, sampled at COMPOSITION times on one Audio layer's
  /// strip: each time maps into the source window the strip spans
  /// (`sourceIn`..`sourceOut` laid across the layer, as TimelineVisualPreview
  /// hands it to TimelineWaveform), at the strip's LOD (`pxPerSec` over the
  /// layer's rate), from the peaks the strip reads (a ready effect bake, else
  /// the media). `sourceUs` echoes each mapped source time.
  sampleLayerWaveformRms(args: {
    layerId: string;
    timesUs: number[];
    pxPerSec?: number;
    windowMs?: number;
    timeoutMs?: number;
  }): Promise<{ peaksPerSecond: number; rms: number[]; sourceUs: number[] }>;
  /// Place a Motif (a library one is copied into the project) at t=0
  /// (default duration) and export to
  /// `outputAbsPath`. No video clip is needed — the export composites the
  /// motif-only timeline, driving the FULL real export path: main-thread
  /// `exportMotifSource` → bounded transfer → Worker `MotifSprite`.
  /// Proves motifs render in export. The caller (project + editor) must already
  /// be set up via `newProjectAndEnter`.
  exportMotifClip(args: {
    motifId: string;
    outputAbsPath: string;
    durationUs?: number;
    props?: Record<string, unknown>;
    settings?: Partial<ExportSettings>;
  }): Promise<void>;
  /// Drive the REAL `MotifSprite` over a Motif of the open project (place it
  /// first, e.g. `addMotifLayer`) at two
  /// layer-relative times and read back the interior pixel of each bound
  /// raster. Exercises the full sprite chain in real Electron renderer:
  /// `update(view, tInLayerUs, durationUs)` → frame index → `frameTimeSec` →
  /// `acquireMotifFrame` → `captureMotif` (offscreen capture host)
  /// → bound `Texture`. The spec asserts the two frames differ (the motif
  /// animated across the timeline). The spec's page.evaluate can't import the bundled `MotifSprite`,
  /// so it's constructed here and the result reduced to plain numbers.
  ///
  /// Returns, per requested time: the bound bitmap dims + a content checksum
  /// (sum of every RGBA byte, read via OffscreenCanvas + getImageData). The
  /// checksum differs whenever the rendered frame differs — the countdown's
  /// numeral + sweeping progress arc both change per frame, so two distinct
  /// times produce distinct checksums.
  renderMotifSpriteFrames(args: {
    motifId: string;
    fpsNum: number;
    fpsDen: number;
    durationUs: number;
    times: Array<{ tInLayerUs: number }>;
    props?: Record<string, unknown>;
  }): Promise<
    Array<{
      tInLayerUs: number;
      width: number;
      height: number;
      checksum: number;
    }>
  >;
  /// Drive a real ImageOverlaySprite over an imported animated image at several
  /// layer-local times and read back each bound frame's content checksum, plus
  /// the decoded total duration + frame count. Lets the spec prove the image
  /// ANIMATES (distinct checksums across frames) and LOOPS (checksum at t equals
  /// checksum at t + totalUs) through the exact sprite + cache code export uses.
  renderImageOverlaySpriteFrames(args: {
    mediaId: string;
    times: Array<{ tInLayerUs: number }>;
    durationUs: number;
    maxWidth: number;
    maxHeight: number;
  }): Promise<{
    totalUs: number;
    frameCount: number;
    samples: Array<{ tInLayerUs: number; width: number; height: number; checksum: number }>;
  }>;
  /// Trigger a persisted pre-bake of a motif layer (via Pre-bake now) and
  /// wait until main prepares its content and at least `expectedFrames` .wfrm
  /// files appear under
  /// `<workspace>/Cache/raster/<hash>/`. Returns the absolute path to the hash
  /// dir and the number of frames found. Rejects on timeout (default 60 s). The
  /// cacheKey is computed internally from the current project summary so the
  /// e2e spec doesn't need to import bundled modules.
  prebakeLayerAndWait(args: {
    layerId: string;
    expectedFrames: number;
    timeoutMs?: number;
  }): Promise<{ hashDir: string; hashName: string; frameCount: number }>;
  /// Compute the cacheKey for a motif layer by looking up its current state in
  /// the project summary. Returns null if the layer doesn't exist or isn't a Motif.
  cacheKeyForLayer(layerId: string): Promise<string | null>;
  /// Add a motif layer at t=0 with the given duration and return its layerId.
  /// Thin wrapper over the `add_motif` IPC so e2e specs don't need raw
  /// backend invoke access. Only available after the editor mounts.
  addMotifLayer(args: {
    motifId: string;
    durationUs: number;
    props?: Record<string, unknown>;
  }): Promise<string>;
  /// Reveal a layer's track AND select it — the same action as clicking a row
  /// in the Playhead Panel (App's `revealTrack`, driven here via the deferred
  /// `pendingRevealLayerId` so it fires once the summary contains the layer). In
  /// A/B Roll a role-null Overlay track stays COLLAPSED — its timeline
  /// LayerBlock, and the per-layer bake-status dot inside it, never mount — until
  /// revealed. Plain selection does NOT reveal (revealedTrackId is separate
  /// state), so the bake-status e2e must reveal before asserting `.motif-bake-dot`.
  /// Dev/e2e only.
  revealLayer(args: { layerId: string }): void;
  /// Patch a motif layer's props (merges field-wise). Used by the pre-bake
  /// e2e to change the `accent` prop and observe a new cacheKey / new hash dir.
  patchMotifLayerProps(args: {
    layerId: string;
    props: Record<string, unknown>;
  }): Promise<void>;
  /// Evict every L0 (in-RAM) frame for a cacheKey, so a subsequent resolve must
  /// come from disk (L2) or a fresh raster. Used to prove the disk read path.
  clearMotifCacheKey(cacheKey: string): void;
  /// One stored-frame read by hashed address through the document's
  /// `MotifFrameReader` (ADR 0154), on whichever lane it picks. Null is a miss.
  readMotifFrame(args: { hash: string; frame: number; div: 1 | 2 | 4 }): Promise<ImageBitmap | null>;
  /// The document's reader stats (`perf.motifReader` without the divisor),
  /// readable before any preview mounts. Zeros until the first read.
  motifReaderStats(): MotifReaderStats;
  /// Whether the in-RAM baked-key index currently marks this cacheKey baked.
  bakedIndexHas(cacheKey: string): boolean;
  /// Render a Motif frame via the Rust `motif_capture_frame` command and
  /// return the raw base64 PNG string (no `data:` prefix). Dev/e2e only:
  /// exposes the Motifs capture pipeline to e2e specs which cannot
  /// import bundled modules. Requires the Motif runtime to have been
  /// registered by the frontend (motif_register_runtime).
  captureMotifFrame(args: {
    motifId: string;
    tSec: number;
    props: Record<string, unknown>;
    width: number;
    height: number;
  }): Promise<string>;
  /// Add a `countdown` Motif layer at t=0 spanning [0, 5s) with default
  /// props (480×480, seconds/label/accent), via the real `add_motif` IPC.
  /// Returns the new layer id. Used by the live-preview e2e to put a countdown
  /// on the timeline so the compositor renders it through the Motif CDP path.
  /// Requires an open project + the editor mounted (call newProjectAndEnter
  /// first). Dev/e2e only.
  motifAddCountdown(): Promise<string>;
  /// The pending Motif publications the Motif panel's cards show (an agent's
  /// `install_motif` proposals), through the same channel the cards read.
  motifProposals(): Promise<MotifProposal[]>;
  /// Decide a pending proposal as the card's Approve / Reject buttons do, so
  /// an operator (or a spec) can approve without clicking. `motifId` is the
  /// project Motif it was proposed from; omit `proposalId` for its pending
  /// one. Approve returns the library id; reject returns null. Dev/e2e only.
  motifDecideProposal(args: { motifId: string; proposalId?: string; approve: boolean; note?: string }): Promise<string | null>;
  /// Drive the live preview to composition-time `us`. Delegates to the active
  /// PlaybackEngine's `seek`, which sets the clock + re-composites the frame
  /// (the same path the transport/scrubber uses). No-op until the Pixi preview
  /// has mounted (installPreviewBridge ran). Dev/e2e only.
  weftcutSeekUs(us: number): void;
  /** Stable Preview lifecycle token and presentation counters. Null while closed. */
  previewResourceProbe(): PreviewResourceProbe | null;
  previewRecovery(action: "evict-and-unload" | "throw-next-present"): Promise<{
    rendererType: number; sources: number; liveBitmaps: number;
  }>;
  /// Read one pixel back from the LIVE composited Pixi canvas at (x, y) in
  /// composition pixels. Uses the renderer's `extract` (reliable on
  /// WebGPU/WebGL regardless of preserveDrawingBuffer) and reads the pixel via
  /// a 2D canvas. Returns {r,g,b,a} in [0,255]. Rejects if the preview hasn't
  /// mounted. Dev/e2e only — this is what proves the countdown's CDP pixels
  /// reach the live compositor.
  weftcutSampleComposite(x: number, y: number): Promise<CompositeSample>;
  /// Preview-sw conformance: snapshot the active
  /// VideoClip's decode source + bound sprite off the LIVE Compositor. Proves
  /// the Compositor acquired a `FfmpegSource` on its software lane (native
  /// software decode) for a native-sw ProRes clip and that a decoded frame
  /// reached the sprite. Pass the clip's `layerId`; omit for the first live
  /// clip. Returns null until a clip is active. Delegates to the PixiPreview
  /// bridge (Dev/e2e only). `builtFromKey` additionally exposes the
  /// resolver's `${engine}:${source}:${target}` identity so the decode-engine
  /// e2e spec can assert the resolved ENGINE/SOURCE, not just the coarser
  /// `sourceKind`.
  activeClipProbe(layerId?: string): ActiveClipProbe | null;
  /// Source PTS of the picture currently visible in the preview. Dev/e2e only.
  visibleSourceTimeUs(layerId?: string): number | null;
  /// Preview-sw SSIM: base64 PNG (no `data:` prefix) of the current composited
  /// preview frame at composition resolution. The spec decodes this, produces
  /// an ffmpeg reference PNG of the same source frame, and SSIM-compares.
  capturePreviewFramePng(): Promise<string>;
  /// Atomically composite, render, and capture one preview frame together with
  /// the exact clip-frame identity that was bound for those pixels. This is the
  /// conformance-safe surface: ring readiness alone does not prove which held
  /// frame reached the framebuffer.
  capturePreviewFrame(layerId?: string): Promise<PreviewFrameCapture>;
  /// The persisted decode-route kind for `mediaId` as the renderer store sees
  /// it ("native-sw"/"proxied"/"bypass"/…), or null if the media isn't in the
  /// store yet. Lets the preview-sw spec wait for the async proxy-decision to
  /// commit `native-sw` before it seeks + asserts the software route. Dev/e2e.
  mediaDecodeRouteKind(mediaId: string): string | null;
  /// The full media summary for `mediaId` as the renderer project store sees
  /// it right now (path, kind, decode_route, …), or null if the media isn't
  /// in the store yet. Complements `mediaDecodeRouteKind` (which projects
  /// just the route tag): the Prefer-Proxies e2e needs the route's
  /// `quick_proxy` path alongside its tag to know an on-demand
  /// `generate_quick_proxy` build has landed. Dev/e2e only.
  mediaById(mediaId: string): MediaSummary | null;
  /// Drive the REAL Prefer-Proxies toggle — the wrapped renderer setter
  /// (`setPreferProxies`), NOT the raw `update_project_settings` backend
  /// command. `PixiPreview`'s `resolveSource` gates on `proxyIntent`, which
  /// reads the renderer's `useProxyPrefStore`; that store is updated only by
  /// this setter (IPC invoke, then optimistic `setState`) or by
  /// `wireProxyPrefStore`'s project_id-change rehydrate — a same-project
  /// settings patch made through the raw command alone never reaches it. The
  /// Prefer-Proxies e2e must go through this hook so the store (and therefore
  /// `proxyIntent`/`resolveSource`) actually flips. Returns the setter's
  /// promise so the caller can await the store update before proceeding.
  setPreferProxies(v: boolean): Promise<void>;
  /// Per-clip proxy override: `false` forces Original, `true` forces the proxy,
  /// `null` clears back to the global Prefer-Proxies toggle. LANDMINE — the same
  /// store-propagation trap as `setPreferProxies`: only the wrapped setter's
  /// optimistic `setState` reaches `useProxyPrefStore`, which is what
  /// `proxyIntent`/`resolveSource` read, so a raw `update_project_settings`
  /// patch would leave the clip decoding off its old source.
  setProxyOverride(mediaId: string, value: boolean | null): Promise<void>;
  /// Render the REAL buildPanGraph + constantPanGains in an OfflineAudioContext
  /// and return the mean L/R RMS energy. Drives the actual Web Audio graph
  /// wiring (splitter/4-gain/merger topology) that the headless math goldens
  /// cannot reach — a constant-1.0 input lets each case verify the equal-power
  /// matrix mix analytically. No media fixtures required. Dev/e2e only.
  panRenderProbe(args: {
    channels: number;
    pan: number;
    frames: number;
  }): Promise<{ l: number; r: number }>;
  /// What the session's preview audio engine folds for `role`, read off the
  /// engine itself (`PreviewAudioEngine.roleGainFolds`): per placed audio
  /// layer of that Role, the linear Role gain and the gain on its mixer's
  /// GainNode. Null while no engine is running. Read-only.
  previewRoleGainFolds(role: AudioRole): Array<{ layerId: string; roleGain: number; nodeGain: number | null }> | null;
  /// decode-bench (docs/decode-bench.md): run one benchmark scenario against
  /// a private decoder pool. Orchestrated by e2e/scripts/decode-bench.mjs.
  decodeBenchRun(args: BenchArgs): Promise<BenchResult>;
  /// Current decode-bench phase ('idle'|'setup'|'warmup'|'measuring');
  /// the orchestrator gates its resource samplers on 'measuring'.
  decodeBenchPhase(): string;
  /// Frame-CONTENT-order regression guard (native-hw reorder bug): drive
  /// continuous forward decode of an index-encoded clip and verify each
  /// delivered bitmap's barcode matches its pts-derived index. `mismatches`
  /// non-empty ⇒ the strategy presented frames out of order (pixels↔pts
  /// mispaired). See decodeBench.decodeBenchOrderCheck. Dev/e2e only.
  decodeBenchOrderCheck(args: OrderCheckArgs): Promise<OrderCheckResult>;
  /// The same content-order guard run on N CONCURRENT hardware sessions, which
  /// is the shipped case the single-session check above cannot speak for: the
  /// barrier's per-session slack collapses as sessions are added, so a strategy
  /// can order correctly alone and reorder in company. Reports each session
  /// separately — a merged count would bury one session's defect. Dev/e2e only.
  decodeBenchConcurrentOrderCheck(args: ConcurrentOrderCheckArgs): Promise<ConcurrentOrderCheckResult>;
  /// HW admission-budget runtime probe (smoke item b): open `count` native-hw
  /// sessions of the supplied coded size and report each outcome. The first
  /// request beyond either live currency must reject with
  /// `hw-budget-exceeded` and surface it via onFatalError. Dev/e2e only.
  decodeBenchBudgetProbe(args: {
    sourcePath: string;
    width: number;
    height: number;
    count: number;
  }): Promise<BudgetProbeResult>;
  /// HW→SW in-place fallback: a REAL (unforced) counterpart to
  /// `decodeBenchBudgetProbe` — opens `count` ffmpeg-engine sources on an
  /// HW-eligible clip WITHOUT forcing a lane, so `pickInitialLane`'s real
  /// probe fills the live session/area budget exactly as production does; the
  /// first refused open then engages
  /// `FfmpegSource`'s in-place HW→SW recovery instead of the forced path's
  /// hard fatal. Dev/e2e only. See decodeBench.ts's doc comment.
  decodeBenchHwFallbackProbe(args: HwFallbackProbeArgs): Promise<HwFallbackProbeResult>;
  /// Imperative read of the global playhead store (µs). Search-palette e2e
  /// uses this to prove a caption/clip jump (Enter on a result row) actually
  /// moved the playhead, without importing the bundled store module.
  getPlayheadUs(): number;
  /// Imperative read of the global layer selection's primary id (null = no
  /// layer selected). The history panel e2e uses it to prove a jump SELECTED
  /// what the entry touched; the timeline's LayerBlock carries no id attribute,
  /// so selection is not observable from the DOM at all.
  getSelectedLayerId(): string | null;
  /// The whole selection set, for a spec proving a gesture LEFT it alone —
  /// the hidden-member badge's reveal must not select.
  getSelectedLayerIds(): string[];
  /// The selected gap — its lane and half-open span — or null when the
  /// selection is of any other kind (docs/features.md#timeline-selection). The
  /// highlight carries the same three values as `data-*`, but a spec proving a
  /// click SELECTED the gap wants the store's answer, not the DOM's.
  getSelectedGap(): { trackId: string; s: number; e: number } | null;
  /// Open a composition by id — the anchor store's `openComposition` with no
  /// entry layer, for a spec that needs to stand INSIDE a composition without
  /// walking the pointer gestures that get there. False when the summary does
  /// not carry it.
  setOpenComposition(compositionId: string): boolean;
  /// The FOCUSED composition's id and the anchor path its Panel was opened
  /// along; the id is the root's while nothing else has focus. Null before a
  /// project is loaded.
  getOpenComposition(): { id: string; crumbs: CompositionCrumb[] } | null;
  /// What the renderer DID with a Text layer's box, straight off the live
  /// `GizmoProbe`. Null before a preview registers one.
  ///
  /// Both halves of ADR 0049 are derived in the sprite and never stored, so a
  /// spec that wants to know what reached the frame has nowhere else to read:
  /// the project carries the authored font size and the box, and the difference
  /// between "authored" and "rendered" only exists here.
  textBoxProbe(layerId: string): TextBoxProbe | null;
  /// Live Dock Workspace snapshot as plain JSON — open Panel kinds (sorted), the
  /// focused/active Panel, the maximized Panel, and whether the workspace is
  /// empty. WeftCut-owned observability so the Electron acceptance specs can
  /// assert focus cycling, maximize/restore, open/close, and empty recovery
  /// without reaching into Dockview's private DOM or serialized JSON. Null before
  /// the workspace controller mounts. Dev/e2e only.
  dockWorkspaceProbe(): DockWorkspaceProbe | null;
  /// Start REAL playback through the global transport (`playbackStore`), so the
  /// playback bench never has to click the DOM or press Space.
  audioTransportSnapshot(): (PlaybackSnapshot & AudioTransportStats & { positionUs: number; contextTime: number; rmsDb: number }) | null;
  audioPreCompressorSamples(): { positionUs: number; sampleRate: number; samples: number[] } | null;
  previewTickerEnabled(enabled: boolean): void;
  transportPlay(): void;
  /// Stop real playback through the global transport. Safe no-op with no preview.
  transportPause(): void;
  /// Seek the global transport to composition-time `us`. Deliberately separate
  /// from `weftcutSeekUs`, which bypasses the store to reach the preview
  /// bridge's `engine.seek`.
  transportSeekUs(us: number): void;
  /// The product's OWN per-frame preview accounting off the live Compositor:
  /// `underrun.droppedFrames`/`underrun.lateFrames`, per-clip
  /// `decodedFrameCount`/`ringSize`/
  /// `lookaheadFull`/`downgraded`, `compositeMsLast`/`compositeMsMax`, and the
  /// hardware lane's `handoff` barrier percentiles, per-Motif rows (`motifs`)
  /// and the Motif frame reader's lanes, divisor and stage medians
  /// (`motifReader`). Null until the preview mounts.
  compositorPerfSnapshot(): CompositorPerfSnapshot | null;
  /// Live concurrent-HW-session budget from main (`used`/`max`). The lane mix a
  /// perf snapshot reports says WHICH lane each clip took; this says whether
  /// hardware was even available at the moment it was asked. Sampling it around
  /// a teardown/reopen is how a stale-session race is told apart from a sticky
  /// per-media verdict — the two are indistinguishable from the lane alone.
  previewGpuBudget(): Promise<PreviewGpuBudgetSnapshot>;
  /// Turn the preview loop's per-stage timing on/off (`render/perf/stageTimers`).
  /// Off by default — production must not pay for it — and clears the window.
  stageProfilingSet(on: boolean): void;
  /// Drop the recorded stage window, so a bench phase's warm-up frames can't
  /// pollute the measured percentiles.
  stageProfilingReset(): void;
  /// Per-stage percentiles + time-share for the window recorded so far.
  stageProfilingSnapshot(): StageSnapshot;
  /// Derivative jobs running now (proxies, thumbnails, waveforms…), from the
  /// app-wide store and without the work pill's show delay: a bench that
  /// samples while they run is measuring them too.
  derivativeJobCount(): number;
}

/// JSON-serializable projection of DockWorkspaceSnapshot: Panels named by kind
/// rather than by Dock address (a spec cannot know the composition id a
/// timeline Panel is bound to), and the open set flattened to a sorted string[]
/// so it survives the page.evaluate boundary.
export interface DockWorkspaceProbe {
  openPanels: string[];
  activePanel: string | null;
  maximizedPanel: string | null;
  empty: boolean;
}

/// The two derived readings a text box has: what the shrink search did to the
/// font size, and the rectangle `x`/`y` anchors. Bundled into one call so a
/// spec cannot straddle two frames — `TextSprite` writes both from the same
/// `update`.
export interface TextBoxProbe {
  /// `GizmoProbe.textFitOf` — null on a kind with no box and before the layer
  /// is staged.
  fit: { authoredPx: number; effectivePx: number; overflowing: boolean } | null;
  /// `GizmoProbe.naturalSizeOf` — the BOX in Fixed, and the measured glyph
  /// block on either auto axis. So the height reported in Auto width and Auto
  /// height is the rendered block's, which is what makes a line count
  /// observable from a spec: at a fixed font size the block's height is its
  /// line count times its leading.
  natural: { w: number; h: number } | null;
}

/// Pixel + whole-frame diagnostics from the live composite readback. `r/g/b/a`
/// is the sampled pixel; `w/h` the extracted buffer dims; `nonTransparent` the
/// count of pixels with alpha > 0 and `maxA` the peak alpha — both localise a
/// "nothing composited" failure vs a "wrong spot" failure. `accentCount` is the
/// number of accent-colored opaque pixels (the countdown's #ff4d4d numeral +
/// arc) and `accentR/G/B` a representative such pixel — the spec asserts on
/// these (robust to which exact glyph stroke a single sample point hits).
export interface CompositeSample {
  r: number;
  g: number;
  b: number;
  a: number;
  w: number;
  h: number;
  nonTransparent: number;
  maxA: number;
  accentCount: number;
  accentR: number;
  accentG: number;
  accentB: number;
}

/// Live-preview handle onto the active renderer + engine: seek, pixel/frame
/// readback, and the Compositor's own probes. Registered via
/// `installPreviewBridge`.
interface PreviewBridge {
  setTickerEnabled(enabled: boolean): void;
  /// Seek the live preview to composition-time `us` (clock + re-composite).
  seekUs(us: number): void;
  /// Extract an (x,y) pixel from the live composited canvas as RGBA bytes,
  /// plus whole-frame diagnostics (see CompositeSample).
  sampleComposite(x: number, y: number): Promise<CompositeSample>;
  /// Active VideoClip decode-source + sprite snapshot off the live Compositor
  /// (see Compositor.activeClipProbe). Null when no live clip.
  activeClipProbe(layerId?: string): ActiveClipProbe | null;
  visibleSourceTimeUs(layerId?: string): number | null;
  /// Composite + capture PNG and presented-frame metadata in one operation.
  captureFrame(layerId?: string): Promise<PreviewFrameCapture>;
  resourceProbe(): PreviewResourceProbe;
  recovery: E2EHook["previewRecovery"];
  /// The live Compositor's own per-frame accounting (see
  /// `Compositor.getPerfSnapshot`) — dropped frames, per-clip decode/ring
  /// counters, composite ms, HW handoff barrier percentiles.
  perfSnapshot(): CompositorPerfSnapshot;
}

export interface PreviewFrameCapture {
  /// Base64 PNG, without a `data:` prefix.
  pngBase64: string;
  /// Composition time passed to the compositor for this capture.
  positionUs: number;
  /// Presentation counter after the captured composite completed.
  presentedCompositeCount: number;
  /// Snapshot taken after binding and before returning the encoded PNG.
  clip: ActiveClipProbe | null;
}

export interface PreviewResourceProbe {
  tickPositionUs: number | null;
  generation: number;
  playing: boolean;
  positionUs: number;
  visible: boolean;
  dirty: boolean;
  ownerCompositeCount: number;
  presentedCompositeCount: number;
}

function hookSlot(): Partial<E2EHook> {
  const w = window as unknown as { __weftcutTest?: Partial<E2EHook> };
  if (!w.__weftcutTest) w.__weftcutTest = {};
  return w.__weftcutTest;
}

const EDITOR_MOUNT_TIMEOUT_MS = 15_000;

/// `enterEditor()` only requests the stage flip — the editor mounts later:
/// during boot Root defers the App mount until the splash's launch motion has
/// finished (see Root in main.tsx). Specs call App-installed hooks right after
/// "entering the editor", so that promise settles only once the workspace
/// shell is actually committed to the DOM.
async function editorCommitted(): Promise<void> {
  const deadline = performance.now() + EDITOR_MOUNT_TIMEOUT_MS;
  while (!document.querySelector(".app")) {
    if (performance.now() > deadline) {
      throw new Error(
        `editor did not mount within ${EDITOR_MOUNT_TIMEOUT_MS}ms of enterEditor()`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/// Root-side: workspace creation + entering the editor. `enterEditor` is
/// Root's `setStage("editor")`; `exitToStartup` is `setStage("startup")`.
export function installBootstrapHook(
  enterEditor: () => void,
  exitToStartup: () => void,
): void {
  if (window.__weftcutClock?.summary) void import("../render/native/page").then(({ current, listen, snapshot, captureAt, pictureStages }) => {
    hookSlot().nativeVideoStages = pictureStages;
    hookSlot().nativeVideoScreen = snapshot;
    hookSlot().nativeVideoCaptureAt = us => captureAt(us, () => previewBridge!.captureFrame());
    hookSlot().nativeVideoTicks = listen;
    hookSlot().nativeVideoPicture = points => {
      const result = current();
      if (!result) return null;
      const { tick, selection } = result;
      if (selection.outcome === "none" || !points.length) return { ...tick, pixels: [] };
      const { bitmap } = selection.entry;
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      return { ...tick, pixels: points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data)) };
    };
  });
  hookSlot().publishedCommand = async ({ command, args, afterMutation }) => {
    const value = await invoke(command, args);
    if (afterMutation) await settleProjectStore();
    return { value, summary: useProjectStore.getState().summary };
  };
  hookSlot().projectStoreSummary = () => useProjectStore.getState().summary;
  hookSlot().newProjectAndEnter = async (args) => {
    await projectNewWorkspace(args);
    enterEditor();
    await editorCommitted();
  };
  hookSlot().motifReopenProject = async ({ path }) => {
    await projectClose();
    exitToStartup();
    // Let React commit the App unmount before swapping actor state under it.
    await new Promise((r) => setTimeout(r, 50));
    await projectOpen(path);
    enterEditor();
    await editorCommitted();
  };
  // ROOT time — the one moment, unprojected. A spec standing inside a Group
  // that wants that Group's reading projects it itself.
  hookSlot().getPlayheadUs = () => playheadTimeUs();
  hookSlot().getSelectedLayerId = () => primaryLayerIdOf(currentSelection());
  hookSlot().getSelectedLayerIds = () =>
    Array.from(layerIdsOf(currentSelection()));
  hookSlot().getSelectedGap = () => {
    const gap = gapOf(currentSelection());
    return gap === null ? null : { trackId: gap.trackId, s: gap.s, e: gap.e };
  };
  hookSlot().setOpenComposition = (compositionId) => openComposition(compositionId, null);
  hookSlot().getOpenComposition = () => {
    const { focusedId, anchors } = useCompositionAnchorStore.getState();
    if (focusedId === null) return null;
    return { id: focusedId, crumbs: [...(anchors.get(focusedId) ?? [])] };
  };
  // Read through the registry on every call rather than capturing the probe:
  // PixiPreview registers on mount and clears on unmount, and this hook is
  // installed at boot — before any preview exists.
  hookSlot().textBoxProbe = (layerId) => {
    const p = getGizmoProbe();
    return p ? { fit: p.textFitOf(layerId), natural: p.naturalSizeOf(layerId) } : null;
  };
}

/// App-side: expose the live Dock Workspace snapshot to Electron acceptance
/// specs. `read` returns the already-serialized probe (or null before the
/// controller mounts); App wires it to the controller's live getSnapshot so the
/// value is always current at call time. Installing null uninstalls (controller
/// unmounted). Guarded by the caller's static VITE_WEFTCUT_E2E check.
export function installDockWorkspaceProbe(
  read: () => DockWorkspaceProbe | null,
): void {
  hookSlot().dockWorkspaceProbe = read;
}

/// Root-side: install the decode-bench hooks (docs/decode-bench.md) plus the
/// preview-playback bench surface. No App/export state needed — the driver owns
/// its own private SourceDecoderPool. Called once on boot from main.tsx.
export function installDecodeBenchHooks(): void {
  if (import.meta.env.VITE_WEFTCUT_E2E !== "1") return;
  hookSlot().decodeBenchRun = decodeBenchRun;
  hookSlot().decodeBenchPhase = decodeBenchPhase;
  hookSlot().decodeBenchOrderCheck = decodeBenchOrderCheck;
  hookSlot().decodeBenchConcurrentOrderCheck = decodeBenchConcurrentOrderCheck;
  hookSlot().decodeBenchBudgetProbe = decodeBenchBudgetProbe;
  hookSlot().decodeBenchHwFallbackProbe = decodeBenchHwFallbackProbe;
  installPlaybackBenchHooks();
}

/// Root-side: install the preview-playback bench surface — transport control,
/// the Compositor's own perf snapshot, the per-stage profiler, and the per-clip
/// proxy override. Self-gated, and called from `installDecodeBenchHooks` (which
/// main.tsx already wires on boot) so nothing lands on `window` in prod.
export function installPlaybackBenchHooks(): void {
  if (import.meta.env.VITE_WEFTCUT_E2E !== "1") return;
  // Playback control via the global transport store, not the preview bridge:
  // the bench needs the SAME entry point the UI's play/pause uses.
  hookSlot().transportPlay = () => transportPlay();
  hookSlot().audioTransportSnapshot = () => {
    const engine = activePreviewAudioEngine();
    if (!engine) return null;
    const meter = engine.graph.meterSnapshot();
    return { ...engine.snapshot(), positionUs: engine.positionUs(),
      contextTime: engine.graph.ctx.currentTime,
      rmsDb: Number.isFinite(meter.rmsDb) ? meter.rmsDb : -120,
      ...engine.stats() };
  };
  hookSlot().previewTickerEnabled = (enabled) => previewBridge?.setTickerEnabled(enabled);
  hookSlot().audioPreCompressorSamples = () => {
    const engine = activePreviewAudioEngine();
    if (!engine) return null;
    const graph = engine.graph as unknown as { masterTap: { analyser: AnalyserNode } };
    const samples = new Float32Array(graph.masterTap.analyser.fftSize);
    graph.masterTap.analyser.getFloatTimeDomainData(samples);
    return { positionUs: engine.positionUs(), sampleRate: engine.graph.ctx.sampleRate, samples: Array.from(samples) };
  };
  hookSlot().transportPause = () => transportPause();
  hookSlot().transportSeekUs = (us: number) => transportSeek(us);
  hookSlot().compositorPerfSnapshot = () => previewBridge?.perfSnapshot() ?? null;
  // Straight to main — no preview bridge. The budget is main's, and it must stay
  // readable while NO preview is mounted (that is exactly the window where a
  // reopen's stale sessions are still registered).
  hookSlot().previewGpuBudget = () => getPreviewGpuBudget();
  // `stageTimers` is a module singleton shared with the playback loop, so these
  // need no bridge. LANDMINE: it is a PER-REALM singleton — this controls the
  // renderer main thread's preview loop, never the export Worker's copy.
  hookSlot().stageProfilingSet = (on: boolean) => setStageProfiling(on);
  hookSlot().stageProfilingReset = () => resetStageTimers();
  hookSlot().stageProfilingSnapshot = () => stageSnapshot();
  // Drive the REAL wrapped setter, for the same reason as setPreferProxies (see
  // its doc comment).
  hookSlot().setProxyOverride = (mediaId: string, value: boolean | null) =>
    setProxyOverride(mediaId, value);
  hookSlot().derivativeJobCount = () => Object.keys(useDerivativeJobsStore.getState().jobs).length;
}

/// `addMotif`, then the render catalog pulled: a library Motif is copied into
/// the project by the placement, and nothing renders it until the catalog
/// holds the copy.
async function placeMotif(args: Parameters<typeof addMotif>[0]): Promise<string> {
  const layerId = await addMotif(args);
  await syncProjectMotifsFromBackend();
  return layerId;
}

/// Root-side: install Motif test hooks (prebake, cache ops, sprite frames,
/// add/patch/clear/baked-index). Lives at Root level; called once on boot.
export function installMotifTestHooks(): void {
  hookSlot().renderMotifSpriteFrames = async ({
    motifId,
    fpsNum,
    fpsDen,
    durationUs,
    times,
    props,
  }) => {
    // A sprite renders the project's Motifs only.
    await syncProjectMotifsFromBackend();
    if (!getMotif(motifId)) throw new Error(`renderMotifSpriteFrames: no Motif '${motifId}' in this project; place it first (addMotifLayer)`);
    const out: Array<{
      tInLayerUs: number;
      width: number;
      height: number;
      checksum: number;
    }> = [];
    // One sprite reused across the requested times — exactly how the
    // Compositor reuses an ActiveMotif sprite while the playhead moves.
    // `onLoaded` fires on the async bind path (cache miss); a flag flips so the
    // per-time waiter below (and the sync-hit detection) can settle.
    let bindSignalled = false;
    const sprite = new MotifSprite({
      layerId: "e2e-motif-sprite",
      motifId: motifId,
      fpsNum,
      fpsDen,
      onLoaded: () => {
        bindSignalled = true;
      },
    });
    try {
      const view: ResolvedMotifView = {
        motif_id: motifId,
        x: 0,
        y: 0,
        scale_x: 1,
        scale_y: 1,
        rotation_deg: 0,
        anchor_x: 0.5, anchor_y: 0.5,
        opacity: 1,
        src_in_us: 0,
        props: props ?? {},
      };
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (const { tInLayerUs } of times) {
        const prevResource = sprite.sprite.texture.source?.resource ?? null;
        bindSignalled = false;
        sprite.update(view, tInLayerUs, durationUs);
        // The async bind path (cache MISS) leaves the texture unchanged during
        // this synchronous update() — the previous frame stays bound until the
        // capture resolves and fires onLoaded (flipping `bindSignalled`), and
        // the sprite presents it. A SYNC cache hit, by contrast, swaps the
        // resource in-place HERE without firing onLoaded. Wait until EITHER the
        // async signal fired OR the bound resource changed (sync hit), with a
        // hard deadline.
        const deadline = Date.now() + 10000;
        // eslint-disable-next-line no-await-in-loop
        while (
          !bindSignalled &&
          (sprite.sprite.texture.source?.resource ?? null) === prevResource
        ) {
          if (Date.now() > deadline) {
            throw new Error("motif sprite bind timed out");
          }
          // eslint-disable-next-line no-await-in-loop
          await sleep(20);
        }
        sprite.present();
        const tex = sprite.sprite.texture;
        const bitmap = tex.source?.resource as ImageBitmap | undefined;
        if (!bitmap) throw new Error("sprite bound no bitmap resource");
        // Checksum the whole frame via a 2D canvas (createImageBitmap output
        // is clean — getImageData won't taint; see apps/desktop/e2e/electron/motif-capture.spec.ts).
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        ctx.drawImage(bitmap, 0, 0);
        const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
        let checksum = 0;
        for (let i = 0; i < data.length; i++) checksum = (checksum + data[i]!) >>> 0;
        out.push({
          tInLayerUs,
          width: bitmap.width,
          height: bitmap.height,
          checksum,
        });
      }
    } finally {
      sprite.dispose();
    }
    return out;
  };

  hookSlot().renderImageOverlaySpriteFrames = async ({
    mediaId,
    times,
    durationUs,
    maxWidth,
    maxHeight,
  }) => {
    const media = useProjectStore.getState().mediaById.get(mediaId);
    if (!media) throw new Error(`renderImageOverlaySpriteFrames: media ${mediaId} not in store`);
    const url = convertFileSrc(media.path);
    // Decode directly so any error surfaces (loadFromAsset silently catches
    // decode failures and falls back to a 1-frame static bitmap, which would
    // make the animation/loop assertions pass vacuously or fail confusingly).
    const anim = await decodeAnimatedImage(url, maxWidth, maxHeight);
    const sprite = new ImageOverlaySprite({ layerId: "e2e-image-sprite", mediaId, maxWidth, maxHeight });
    try {
      // Inject the decoded animation so sprite.update() picks the right frame.
      (sprite as unknown as { anim: typeof anim; animKey: string | null }).anim = anim;
      (sprite as unknown as { animKey: string | null }).animKey = null; // no cache release needed
      // A static, fully-opaque view; only tInLayerUs drives the frame choice.
      const view = {
        media_id: mediaId,
        x: 0,
        y: 0,
        scale_x: 1,
        scale_y: 1,
        rotation_deg: 0,
        opacity: 1,
        fade_in_us: 0,
        fade_out_us: 0,
      } as unknown as ResolvedImageOverlayView;
      const samples: Array<{ tInLayerUs: number; width: number; height: number; checksum: number }> = [];
      for (const { tInLayerUs } of times) {
        sprite.update(view, tInLayerUs, durationUs);
        const bitmap = sprite.sprite.texture.source?.resource as ImageBitmap | undefined;
        if (!bitmap) throw new Error("image sprite bound no bitmap");
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        ctx.drawImage(bitmap, 0, 0);
        const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
        let checksum = 0;
        for (let i = 0; i < data.length; i++) checksum = (checksum + data[i]!) >>> 0;
        samples.push({ tInLayerUs, width: bitmap.width, height: bitmap.height, checksum });
      }
      return {
        totalUs: anim.totalUs,
        frameCount: anim.frames.length,
        samples,
      };
    } finally {
      sprite.dispose();
      // Close the directly-decoded frames (not cache-owned here).
      for (const f of anim.frames) {
        try { f.close(); } catch { /* best-effort */ }
      }
    }
  };

  // Trigger a full L2 pre-bake of a motif layer (via Pre-bake now) and
  // wait until main prepares its content and `expectedFrames` .wfrm files
  // appear on disk. The preview's own captures store frames too, so files
  // alone do not show that the request reached main. The cacheKey is
  // computed from the live project summary so the spec needs only the layerId.
  hookSlot().prebakeLayerAndWait = async ({ layerId, expectedFrames, timeoutMs = 60_000 }) => {
    // Derive the cacheKey from the current project summary.
    const summary = await projectSummary();
    let cacheKey: string | null = null;
    outer: for (const comp of Object.values(summary.compositions)) for (const track of comp.tracks) {
      for (const layer of track.layers) {
        if (layer.id !== layerId || layer.params.kind !== "Motif") continue;
        const motif = getMotif(layer.params.motif_id);
        if (!motif) break outer;
        const durationUs = layer.t_end_us - layer.t_start_us;
        const desc = motifFrameDescriptor(layer.params, 0, durationUs, comp.fps_num, comp.fps_den, motif);
        if (desc) cacheKey = desc.cacheKey;
        break outer;
      }
    }
    if (cacheKey === null) {
      throw new Error(`prebakeLayerAndWait: layer ${layerId} not found or has no motif`);
    }

    requestPrebake(layerId);

    const ws = await workspaceDir();
    if (!ws) throw new Error("prebakeLayerAndWait: no workspace open");
    const hashName = hashCacheKey(cacheKey);
    const hashDir = await pathJoin(ws, "Cache", "raster", hashName);

    const deadline = Date.now() + timeoutMs;
    let frameCount = 0;
    let prepared = false;
    while (Date.now() < deadline) {
      prepared ||= cacheKey in (await invoke<MotifBakeSnapshot>("motif_bake_snapshot")).statuses;
      if (await exists(hashDir)) {
        const entries = await readDir(hashDir);
        frameCount = entries.filter((e) => !e.isDirectory && e.name?.endsWith(".wfrm")).length;
        if (prepared && frameCount >= expectedFrames) break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!prepared) throw new Error(`prebakeLayerAndWait: main never prepared ${cacheKey}`);
    if (frameCount < expectedFrames) {
      throw new Error(
        `prebakeLayerAndWait: timed out — found ${frameCount}/${expectedFrames} frames in ${hashDir}`,
      );
    }
    return { hashDir, hashName, frameCount };
  };

  hookSlot().cacheKeyForLayer = async (layerId) => {
    const summary = await projectSummary();
    for (const comp of Object.values(summary.compositions)) for (const track of comp.tracks) {
      for (const layer of track.layers) {
        if (layer.id !== layerId || layer.params.kind !== "Motif") continue;
        const motif = getMotif(layer.params.motif_id);
        if (!motif) return null;
        const durationUs = layer.t_end_us - layer.t_start_us;
        const desc = motifFrameDescriptor(layer.params, 0, durationUs, comp.fps_num, comp.fps_den, motif);
        return desc?.cacheKey ?? null;
      }
    }
    return null;
  };

  hookSlot().addMotifLayer = async ({ motifId, durationUs, props }) => {
    return placeMotif({ motifId, tStartUs: 0, tEndUs: durationUs, ...(props !== undefined ? { props } : {}) });
  };

  hookSlot().patchMotifLayerProps = async ({ layerId, props }) => {
    await updateLayerParams(layerId, { kind: "Motif", props });
  };

  hookSlot().clearMotifCacheKey = (cacheKey: string): void => {
    sharedMotifFrameCache.clearKey(cacheKey);
  };

  hookSlot().readMotifFrame = ({ hash, frame, div }) =>
    motifFrameReader().readAddress({ hash, frame }, div);

  hookSlot().motifReaderStats = () => currentMotifFrameReader()?.stats ?? idleMotifReaderStats();

  hookSlot().bakedIndexHas = (cacheKey: string): boolean => {
    return sharedBakedKeyIndex.has(cacheKey);
  };
}

/// Resolve once the just-imported media has a decided export route in the UI
/// store — i.e. `resolveDecode(media).exportPath != null`, the EXACT condition
/// the export-readiness gate reads.
///
/// `importMedia`/`addMediaLayer` mutate the actor and reach this store
/// asynchronously (via the `project:changed` bridge), so a hook that fires
/// `runExport` in the same tick races it. Gating on the same condition the
/// export gate reads makes that race impossible.
function waitForMediaExportReady(mediaId: string, timeoutMs: number): Promise<void> {
  const ready = () => {
    const m = useProjectStore.getState().mediaById.get(mediaId);
    return m != null && resolveDecode(m).exportPath != null;
  };
  if (ready()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let unsub = () => {};
    const timer = setTimeout(() => {
      unsub();
      reject(
        new Error(
          `media ${mediaId} not export-ready within ${timeoutMs}ms ` +
            `(decodability/proxy decision never produced a playback path)`,
        ),
      );
    }, timeoutMs);
    const settle = () => {
      if (!ready()) return;
      clearTimeout(timer);
      unsub();
      resolve();
    };
    unsub = useProjectStore.subscribe(settle);
    // Re-check in case readiness landed between the initial check and subscribe.
    settle();
  });
}

/// Root-side: expose the Motifs capture pipeline to e2e specs.
/// Installs `window.__weftcutTest.captureMotifFrame(...)` which drives the
/// `motif_capture_frame` IPC command (offscreen Electron window
/// + `motif:` scheme + CDP `Page.captureScreenshot` via webContents.debugger). Returns the raw
/// base64 PNG string so the spec can compare, hash, and decode without
/// importing bundled modules (the spec's page.evaluate is closed-world).
///
/// Dev/e2e only — called from main.tsx's e2e branch after `motif_register_runtime`
/// has been called (the frontend calls that at startup, so by the time the spec
/// runs it is already registered).
export function installMotifHook(): void {
  hookSlot().captureMotifFrame = async ({ motifId, tSec, props, width, height }) => {
    const bitmap = await captureMotifFrame(motifId, tSec, props, width, height);
    // Convert the ImageBitmap to a base64 PNG string so the e2e spec can
    // compare raw bytes without importing any bundled codec. The spec receives
    // a plain string from page.evaluate — transferring an ImageBitmap would
    // require structured-clone support the evaluate boundary doesn't expose.
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const blob = await canvas.convertToBlob({ type: "image/png" });
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary);
  };

  hookSlot().motifProposals = () => listMotifProposals();
  hookSlot().motifDecideProposal = async ({ motifId, proposalId, approve, note }) => {
    const id = proposalId ?? (await listMotifProposals()).find((p) => p.source.motif_id === motifId)?.proposal_id;
    if (!id) throw new Error(`motifDecideProposal: no pending proposal from the Motif '${motifId}'`);
    if (approve) return approveMotifProposal(id);
    await rejectMotifProposal(id, note);
    return null;
  };
  hookSlot().motifAddCountdown = async () => {
    return placeMotif({
      motifId: "countdown",
      tStartUs: 0,
      tEndUs: 5_000_000,
    });
  };
  hookSlot().weftcutSeekUs = (us: number) => {
    if (!previewBridge) throw new Error("weftcutSeekUs: preview bridge not registered");
    previewBridge.seekUs(us);
  };
  hookSlot().previewResourceProbe = () => previewBridge?.resourceProbe() ?? null;
  hookSlot().previewRecovery = (action) => {
    if (!previewBridge) throw new Error("previewRecovery: preview bridge not registered");
    return previewBridge.recovery(action);
  };
  hookSlot().weftcutSampleComposite = async (x: number, y: number) => {
    if (!previewBridge) throw new Error("weftcutSampleComposite: preview bridge not registered");
    return previewBridge.sampleComposite(x, y);
  };
  hookSlot().activeClipProbe = (layerId?: string) => {
    if (!previewBridge) throw new Error("activeClipProbe: preview bridge not registered");
    return previewBridge.activeClipProbe(layerId);
  };
  hookSlot().visibleSourceTimeUs = (layerId?: string) => {
    if (!previewBridge) throw new Error("visibleSourceTimeUs: preview bridge not registered");
    return previewBridge.visibleSourceTimeUs(layerId);
  };
  hookSlot().capturePreviewFramePng = async () => {
    if (!previewBridge) throw new Error("capturePreviewFramePng: preview bridge not registered");
    return (await previewBridge.captureFrame()).pngBase64;
  };
  hookSlot().capturePreviewFrame = async (layerId?: string) => {
    if (!previewBridge) throw new Error("capturePreviewFrame: preview bridge not registered");
    return previewBridge.captureFrame(layerId);
  };
  hookSlot().mediaDecodeRouteKind = (mediaId: string) => {
    return useProjectStore.getState().mediaById.get(mediaId)?.decode_route?.route ?? null;
  };
  hookSlot().mediaById = (mediaId: string) => {
    return useProjectStore.getState().mediaById.get(mediaId) ?? null;
  };
  // Drive the REAL wrapped setter — see the `E2EHook.setPreferProxies` doc
  // comment for why the raw command is not equivalent.
  hookSlot().setPreferProxies = (v: boolean) => setPreferProxies(v);
}

/// Most-recently-mounted Pixi preview's bridge. Written by
/// `installPreviewBridge` on each `PixiPreview` mount; the seek + composite
/// readback hooks read it. Null until the first preview mounts.
let previewBridge: PreviewBridge | null = null;

/// Called by `PixiPreview` (behind the e2e guard) once its Compositor +
/// PlaybackEngine are wired. Hands the readback/seek hooks a live bridge to the
/// active renderer + engine so the e2e spec can drive a real seek and
/// read pixels straight off the composited canvas. Re-registering replaces the
/// prior bridge (StrictMode re-mount / project swap).
export function installPreviewBridge(bridge: PreviewBridge): void {
  if (import.meta.env.VITE_WEFTCUT_E2E !== "1") return;
  previewBridge = bridge;
}

/// Called by `PixiPreview` on unmount (behind the same e2e guard as
/// `installPreviewBridge`) so the seek/readback hooks don't hold a stale
/// closure over a disposed Compositor + PlaybackEngine.
export function clearPreviewBridge(): void {
  previewBridge = null;
}

/// Resolve once the media appears in the project store (the `project:changed`
/// bridge delivers actor mutations asynchronously) and, when `pred` is given,
/// once it also satisfies `pred`.
function waitForMediaInStore(
  mediaId: string,
  timeoutMs: number,
  what: string,
  pred?: (m: NonNullable<ReturnType<typeof mediaFromStore>>) => boolean,
): Promise<void> {
  const ready = () => {
    const m = mediaFromStore(mediaId);
    return m != null && (pred?.(m) ?? true);
  };
  if (ready()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let unsub = () => {};
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`media ${mediaId}: ${what} not satisfied within ${timeoutMs}ms`));
    }, timeoutMs);
    const settle = () => {
      if (!ready()) return;
      clearTimeout(timer);
      unsub();
      resolve();
    };
    unsub = useProjectStore.subscribe(settle);
    settle();
  });
}

function mediaFromStore(mediaId: string) {
  return useProjectStore.getState().mediaById.get(mediaId);
}

/// Channel 0 of a waveform window over [loUs, hiUs) of source time, polled
/// through the producer's pending/not_ready states until it assembles.
async function settledWaveformWindow(
  source: WaveformSourceLike,
  loUs: number,
  hiUs: number,
  pxPerSec: number,
  timeoutMs: number,
): Promise<WaveformWindow> {
  registerWaveformProducer();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const win = await ensureWaveformWindow(source, 0, loUs, hiUs, pxPerSec);
    if (win !== "pending" && win !== "not_ready") return win;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const name = typeof source === "string" ? source : source.waveformKey;
  throw new Error(`waveform ${name} not ready within ${timeoutMs}ms`);
}

/// RMS around each source time: the peak it rounds to (`windowMs` 0), or
/// the mean over `windowMs` of peaks centred on it. Outside the window: 0.
function waveformRmsAt(win: WaveformWindow, sourceUs: number[], windowMs: number): number[] {
  return sourceUs.map((timeUs) => {
    const globalPeak = Math.round((timeUs / 1_000_000) * win.peaksPerSecond);
    const center = globalPeak - win.startPeak;
    if (windowMs === 0) return win.rms[center] ?? 0;
    const radius = Math.max(1, Math.round((windowMs / 2_000) * win.peaksPerSecond));
    const lo = Math.max(0, center - radius);
    const hi = Math.min(win.rms.length, center + radius);
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += win.rms[i]!;
    return sum / Math.max(1, hi - lo);
  });
}

function layerFromStore(layerId: string): LayerSummary {
  const summary = useProjectStore.getState().summary;
  for (const comp of Object.values(summary?.compositions ?? {})) {
    for (const track of comp.tracks) {
      const layer = track.layers.find((l) => l.id === layerId);
      if (layer) return layer;
    }
  }
  throw new Error(`layer ${layerId} is in no composition of the project store`);
}

/// A failed export sets exportState to `error` and resolves normally, so "no
/// output file" is all a spec would see. Reading the window mirror here is
/// race-free: the `exists()` IPC round trip preceding every call has already
/// let React commit the mirroring effect.
function throwNoOutput(outputAbsPath: string): never {
  const state = (
    window as unknown as {
      __weftcutExportState?: { kind?: string; detail?: string };
    }
  ).__weftcutExportState;
  if (state?.kind === "error") {
    throw new Error(`export failed: ${state.detail ?? "(no detail)"}`);
  }
  throw new Error(
    `export produced no output file at ${outputAbsPath} (last state=${state?.kind})`,
  );
}

/// The composition a freshly placed layer landed in, off a fresh summary (the
/// store may still be a round trip behind the command that placed it). The
/// unscoped `addTrack` above always spawns in the root, which is what every
/// export spec means by "the timeline".
async function compositionOfLayerFresh(layerId: string): Promise<string> {
  const summary = await projectSummary();
  for (const comp of Object.values(summary.compositions)) {
    if (comp.tracks.some((t) => t.layers.some((l) => l.id === layerId))) return comp.id;
  }
  throw new Error(`layer ${layerId} is in no composition of the fresh summary`);
}
const compositionOfLayer = compositionOfLayerFresh;

export function installExportHook(
  runExport: RunExport,
  revealLayer: (layerId: string) => void,
): void {
  hookSlot().revealLayer = ({ layerId }) => revealLayer(layerId);

  hookSlot().importAndPlaceMedia = async ({ mediaAbsPath, tStartUs }) => {
    const mediaId = await importMedia(mediaAbsPath);
    const trackId = await addTrack();
    const layerId = await addMediaLayer(trackId, mediaId, tStartUs ?? 0);
    await waitForMediaInStore(mediaId, 10000, "store sync");
    return { mediaId, layerId, kind: mediaFromStore(mediaId)!.kind, compositionId: await compositionOfLayer(layerId) };
  };

  hookSlot().placeMediaLayer = async ({ mediaId, tStartUs }) => {
    const trackId = await addTrack();
    const layerId = await addMediaLayer(trackId, mediaId, tStartUs ?? 0);
    return { layerId, compositionId: await compositionOfLayer(layerId) };
  };

  hookSlot().waitMediaExportReady = async ({ mediaId, timeoutMs }) => {
    await waitForMediaExportReady(mediaId, timeoutMs ?? 120000);
  };

  hookSlot().exportTimeline = async ({ outputAbsPath, settings, range }) => {
    await runExport(mergeSettings(settings ?? null), outputAbsPath, range, true);
    const outputExists = await exists(outputAbsPath);
    // Atomic mux preserves an older destination on failure. Existence alone
    // therefore cannot certify this run; observe the real terminal state too.
    const state = (window as unknown as { __weftcutExportState?: { kind: string } }).__weftcutExportState;
    if (!outputExists || state?.kind === "error") throwNoOutput(outputAbsPath);
  };

  hookSlot().mediaConformPath = ({ mediaId }) =>
    mediaFromStore(mediaId)?.conform_path ?? null;

  hookSlot().sampleWaveformRms = async ({
    mediaId,
    timesUs,
    pxPerSec = 100,
    windowMs = 80,
    timeoutMs = 60_000,
  }) => {
    const maxUs = Math.max(1, ...timesUs) + 100_000;
    const win = await settledWaveformWindow(mediaId, 0, maxUs, pxPerSec, timeoutMs);
    return { peaksPerSecond: win.peaksPerSecond, rms: waveformRmsAt(win, timesUs, windowMs) };
  };

  hookSlot().sampleLayerWaveformRms = async ({
    layerId,
    timesUs,
    pxPerSec = 100,
    windowMs = 80,
    timeoutMs = 60_000,
  }) => {
    const layer = layerFromStore(layerId);
    if (layer.params.kind !== "Audio") throw new Error(`layer ${layerId} is not an Audio layer`);
    // The strip lays [srcInUs, srcOutUs) evenly across the layer's span.
    const srcInUs = approximateTime(sourceIn(layer.params));
    const srcOutUs = approximateTime(sourceOut(layer));
    const spanUs = layer.t_end_us - layer.t_start_us;
    const sourceUs = timesUs.map(
      (t) => srcInUs + ((t - layer.t_start_us) / spanUs) * (srcOutUs - srcInUs),
    );
    const source = {
      mediaId: layer.params.media_id,
      waveformKey: readyPeaksKey(layerFxState(layer.id)) ?? layer.params.media_id,
      layerId: layer.id,
    };
    // Media time before 0 is silence with no peaks (ADR 0038).
    const loUs = Math.max(0, Math.min(...sourceUs) - 100_000);
    const hiUs = Math.max(loUs + 1, ...sourceUs) + 100_000;
    const win = await settledWaveformWindow(
      source, loUs, hiUs, pxPerSec / layerRateNumber(layer.params), timeoutMs,
    );
    const rms = waveformRmsAt(win, sourceUs, windowMs).map((v, i) => (sourceUs[i]! < 0 ? 0 : v));
    return { peaksPerSecond: win.peaksPerSecond, rms, sourceUs };
  };

  hookSlot().exportClip = async ({
    mediaAbsPath,
    outputAbsPath,
    settings,
    range,
    audioPatches,
    readyTimeoutMs = 120000,
  }) => {
    const mediaId = await importMedia(mediaAbsPath);
    const trackId = await addTrack();
    await addMediaLayer(trackId, mediaId, 0);
    // Audio-engine scenarios: N patches want N copies of the clip (the
    // extras on their own tracks), so overlap/limiter cases can stack.
    if (audioPatches && audioPatches.length > 1) {
      for (let i = 1; i < audioPatches.length; i++) {
        const extraTrack = await addTrack();
        await addMediaLayer(extraTrack, mediaId, 0);
      }
    }
    // Mirror a real user: don't export until the clip is export-ready in the
    // store the gate reads (see waitForMediaExportReady). Audio conform is
    // deliberately NOT pre-waited: the export's own audio gate
    // (`ensure_export_audio_conform` + conform job events) owns that wait,
    // and pre-waiting here would shadow the very path these specs gate.
    //
    // The budget defaults to the same 120 s `waitMediaExportReady` uses for the
    // identical wait, and the driver scales it (driver.ts §STALL_MS). It was a
    // hardcoded 60 s — the ONE wait in the export path that no knob reached,
    // and lower than the 120 s `pending` stall budget written to contain it, so
    // it fired first by construction on any loaded machine. A macOS bench hit
    // exactly that: this gate green in isolation, timed out at 60 s in a
    // 4-worker slice, with a message that reads like a product defect
    // ("decodability/proxy decision never produced a playback path").
    await waitForMediaExportReady(mediaId, readyTimeoutMs);
    if (audioPatches && audioPatches.length > 0) {
      const summary = await projectSummary();
      const audioLayerIds: string[] = [];
      // The ROOT's lanes — where `addTrack` above put every copy.
      for (const tr of rootCompositionOf(summary).tracks) {
        for (const l of tr.layers) {
          if (l.params.kind === "Audio") audioLayerIds.push(l.id);
        }
      }
      if (audioLayerIds.length < audioPatches.length) {
        throw new Error(
          `expected ${audioPatches.length} auto-paired Audio layers, found ${audioLayerIds.length} — is auto_pair_audio_on_import off, or does the fixture lack an audio stream?`,
        );
      }
      for (let i = 0; i < audioPatches.length; i++) {
        await updateLayerParams(audioLayerIds[i]!, {
          kind: "Audio",
          ...audioPatches[i]!,
        });
      }
      // The extra copies' VideoClips stay ENABLED: stacked same-phase clips
      // of one source share a merged-range export pipeline (see
      // exportHandleKey), so they cost nothing — and leaving them on keeps
      // these audio scenarios doubling as overlap-export regression cover.
    }
    await runExport(mergeSettings(settings ?? null), outputAbsPath, range, true);
    const outputExists = await exists(outputAbsPath);
    // Atomic mux preserves an older destination on failure. Existence alone
    // therefore cannot certify this run; observe the real terminal state too.
    const state = (window as unknown as { __weftcutExportState?: { kind: string } }).__weftcutExportState;
    if (!outputExists || state?.kind === "error") throwNoOutput(outputAbsPath);
  };

  hookSlot().exportMotifClip = async ({
    motifId,
    outputAbsPath,
    durationUs,
    props,
    settings,
  }) => {
    // Add a Motif layer at t=0. `add_motif` auto-creates / reuses a track
    // and defaults t_end to the motif's default duration unless overridden.
    await placeMotif({
      motifId,
      tStartUs: 0,
      ...(durationUs != null ? { tEndUs: durationUs } : {}),
      ...(props ? { props } : {}),
    });
    // No video source, so the readiness gate has nothing to wait on — the
    // export streams Motif frames to the worker as it composites.
    await runExport(mergeSettings(settings ?? null), outputAbsPath, undefined);
    const outputExists = await exists(outputAbsPath);
    // Atomic mux preserves an older destination on failure. Existence alone
    // therefore cannot certify this run; observe the real terminal state too.
    const state = (window as unknown as { __weftcutExportState?: { kind: string } }).__weftcutExportState;
    if (!outputExists || state?.kind === "error") throwNoOutput(outputAbsPath);
  };
}

/// Root-side: install audio test hooks (preview pan-graph probe, the preview
/// engine's Role-gain fold). Lives at Root
/// level — no App/export state needed. Called once on boot from main.tsx.
export function installAudioTestHooks(): void {
  // Render the preview pan matrix graph offline and return mean L/R energy.
  // Drives the REAL buildPanGraph so the e2e covers graph wiring, not math.
  // Constant pan exercises the topology deterministically; the animated coeff
  // path (panGainsAt) is covered by the envelope coeff-env golden.
  hookSlot().panRenderProbe = async ({ channels, pan, frames }) => {
    const sr = 48_000;
    const ctx = new OfflineAudioContext(2, frames, sr);
    const buf = ctx.createBuffer(channels, frames, sr);
    for (let c = 0; c < channels; c++) buf.copyToChannel(new Float32Array(frames).fill(1), c);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const env = { stepUs: 10_000, spanUs: (frames / sr) * 1e6, values: [pan] };
    const g = buildPanGraph(ctx, channels);
    src.connect(g.input);
    g.output.connect(ctx.destination);
    // constant pan: set gains directly (mirrors AudioMixer fast path)
    const cg = constantPanGains(env, channels);
    g.gains.forEach((node, i) => (node.gain.value = cg[i] ?? 0));
    src.start();
    const rendered = await ctx.startRendering();
    const lCh = rendered.getChannelData(0);
    const rCh = rendered.getChannelData(1);
    let l = 0;
    let r = 0;
    for (let i = 0; i < frames; i++) {
      l += lCh[i]! * lCh[i]!;
      r += rCh[i]! * rCh[i]!;
    }
    return { l: Math.sqrt(l / frames), r: Math.sqrt(r / frames) };
  };

  hookSlot().previewRoleGainFolds = (role: AudioRole) => {
    const engine = activePreviewAudioEngine();
    if (!engine) return null;
    return engine.roleGainFolds()
      .filter((fold) => fold.role === role)
      .map(({ layerId, roleGain, nodeGain }) => ({ layerId, roleGain, nodeGain }));
  };
}
