// PixiJS-backed composition root. Owns the scene graph and the
// per-frame composite. Does NOT own the PIXI `Application` lifecycle —
// the host (`@pixi/react`'s `<Application>` for preview, or a Worker
// shell for export) is responsible for constructing and destroying
// the Application. The Compositor receives an already-initialized
// `Application` reference at construction.
//
// The Compositor draws ONE composition — the open one in preview, the root
// in export — through a `CompositionNode` staged into `stage`; that node's
// sweep recurses into Group layers through `CompositionRefSprite`s, each
// with a node of its own. What lives here is what every node shares: the
// decoder pool, the ingest shaders, underrun and presentation
// state. The motif raster lifecycle (prewarm/bake/hydrate/GC/status) lives in
// the `MotifDemandSession` collaborator.
//
// Plan: docs/render.md

import { Application, Container } from "pixi.js";
import { PreviewSyncTracker, type PreviewSyncSnapshot } from "./previewSync";
import { observePreviewSubmit } from "./previewPresentation";
import { rendererImportDiagnostics } from '../importDiagnostics';
import type { ClockSyncSnapshot } from "./clock";
import type { InjectedMotifFrames } from "./worker/motifStream";

import { snapFrameFloor } from "../frames";
import type { CompositionSummary, MediaSummary, ProjectSummary } from "../ipc";
import { compositionOrRoot, EMPTY_COMPOSITION } from "../ipc/compositions";
import { SourceDecoderPool } from "./decoder/SourceDecoderPool";
import type { PreviewDecodeDevice } from './decoder/session';
import type { SourceColor } from "./decoder/ffprobeColorSpace";
import type { DecoderPool } from "./decoder/session";
import {
  planPreviewDecodePriority,
  type PreviewDecodePriorityPlan,
} from "./decoder/previewDecodePriority";
import { MotifDemandSession } from "./motifs/MotifDemandSession";
import {
  currentMotifFrameReader,
  idleMotifReaderStats,
  type MotifReaderStats,
} from "./motifs/MotifFrameReader";
import { isMotifReaderDiv, type MotifReaderDiv } from "../../shared/motifs/readerProtocol";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { Nv12Ingest } from "./nv12/Nv12Ingest";
import { TenBitIngest } from "./tenbit/TenBitIngest";
import { ensureFaces, loadBundledFontBytes } from "./fonts/registry";
import { hasFaces, loadFontsIntoFaceSet } from "./fonts/loadFontsIntoFaceSet";
import { getFontIndex, subscribeFontIndex, whenFontIndex } from "./fonts/fontIndexStore";
import { textFaceRefs } from "./fonts/textFaces";
import type { FontIndex } from "../../shared/fonts/types";
import { installCjkLineBreaking } from "./fonts/lineBreak";
import type { TextFit } from "./textBox";
import { STAGE, stageAdd, stageRecord } from "./perf/stageTimers";
import { CompareScene, type CompareSceneInit } from "./CompareScene";
import type { ImageLoadFailure } from "./exportMediaFaults";
import {
  UnderrunTracker,
  type UnderrunSessionSummary,
  type UnderrunSnapshot,
} from "./underrunTracker";
import {
  CompositionNode,
  type ActiveClipProbe,
  type ClipPerfRow,
  type MotifPerfRow,
  type CompositionNodeHost,
  type ResolvedRendererSource,
} from "./CompositionNode";
export type { ActiveClipProbe, ResolvedRendererSource } from "./CompositionNode";

/// Match the preview ring's default lookahead window
/// (`FrameRing.DEFAULT_LOOKAHEAD_US`). We only use this to warm the next clip
/// boundary; video preparation never gates the session's audio clock.
const UPCOMING_CLIP_PREWARM_US = 1_000_000;

/// Plain-numbers diagnostic snapshot for the dev `PerfHUD`. All fields
/// are safe to ship to a React state hook every 500ms; no live decoder
/// or sprite references leak out.
export interface CompositorPerfSnapshot {
  sync?: PreviewSyncSnapshot;
  motifs?: MotifPerfRow[];
  /// The document's Motif frame reader (ADR 0154): lane counts, fallbacks,
  /// transport failures, restarts and stage medians, plus the divisor
  /// preview reads at. Zeros and nulls until the first read.
  motifReader?: MotifReaderPerfSnapshot;
  /// Most recent `compositeFrame` body duration in ms.
  compositeMsLast: number;
  /// Running peak since the last `resetPerfPeaks()`.
  compositeMsMax: number;
  /// Last preview-only upcoming-clip prewarm attempt. Null before
  /// the first `setAnchorTime()` tick or in export mode.
  upcomingPrewarm: UpcomingClipPrewarmSnapshot | null;
  /// Number of in-flight no-flash source swaps (bridge→proxy), every node
  /// counted. Non-zero during the overlap window when a clip is being
  /// repointed to a freshly-built proxy; explains transient extra decode cost.
  swapsInFlight: number;
  /// Playback underrun state (dropped-frame indicator's ground truth).
  underrun: UnderrunSnapshot;
  /// Transition node + RT-pool accounting for the OPEN composition's node;
  /// null until its first active window. `rt.created` staying flat across a
  /// played transition is the "no per-frame RT allocation" memory-ratchet probe.
  transitions: {
    nodes: number;
    rt: { free: number; outstanding: number; created: number; destroyed: number };
  } | null;
  /// Every live clip, Groups' included.
  clips: ClipPerfRow[];
}

export interface MotifReaderPerfSnapshot extends MotifReaderStats {
  scaleDiv: MotifReaderDiv;
}

export interface UpcomingClipPrewarmSnapshot {
  /// Composition time that drove the prewarm decision.
  anchorUs: number;
  /// Future window scanned for the next clip boundary.
  windowUs: number;
  /// Start time of the nearest future VideoClip in the prewarm plan.
  /// Null means no upcoming VideoClip was found.
  nextStartUs: number | null;
  clips: Array<{
    layerId: string;
    mediaId: string;
    /// True if a DecodeSession existed or was created and
    /// `requestFrameAt(src_in_us)` was issued.
    requested: boolean;
    decodeQueueSize: number;
    ringSize: number;
    ringLastPtsUs: number | null;
  }>;
}

export interface CompositorInit {
  /// Pre-initialized PIXI Application. The Compositor adds its stage
  /// `Container` to `app.stage` and reads `app.renderer`.
  app: Application;
  /// Project composition dimensions in pixels.
  width: number;
  height: number;
  /// Preview can prefer interactive over throughput; export wants
  /// throughput. What it gates: see the private `mode` field.
  mode: "preview" | "export";
  /// EXPORT mode only: false composites with clip effects skipped, the
  /// preview's effects-off mode (`render_frames { without: ["effects"] }`).
  /// Default true; a real export never sets it.
  effects?: boolean;
  /// EXPORT mode's resolver for the asset URL of a media item's master proxy
  /// (decoded via WebCodecs). Preview mode uses `resolveSource` instead and
  /// does NOT pass this. Defaults to `() => null` when absent.
  proxyAssetUrl?: (mediaId: string) => string | null;
  /// PREVIEW mode's engine resolution: gathers store inputs and runs the pure
  /// `resolveDecodeEngine`, returning the resolved decode source (engine +
  /// source + target + swap key). REQUIRED in preview mode; export mode uses
  /// `proxyAssetUrl` instead. Defaults to `() => null` so export/worker are
  /// unaffected.
  resolveSource?: (mediaId: string) => ResolvedRendererSource | null;
  /// Preview-only: called when `resolveSource` reports `status: "unsupported"`
  /// for a media — no engine can decode it (e.g. a pinned Standard engine with
  /// no usable component, or WebCodecs failing the original with no proxy
  /// underway). Drives PixiPreview's `UnsupportedClipCard`; export omits it,
  /// and an unsupported clip is skipped from the composite either way. Fires a
  /// SNAPSHOT (`ReadonlySet<string>`) of every media unsupported AT THE
  /// CURRENT COMPOSITE, and ONLY when membership changed vs. the previous
  /// composite — never per-frame, which would drive React state above a leaf
  /// (feedback_playhead_gate_and_tiers). See `compositeFrame`'s
  /// reset/diff/fire around its layer sweep.
  onUnsupported?: (unsupported: ReadonlySet<string>) => void;
  onCapacityBlocked?: (blocked: boolean) => void;
  /// Preview-only: playback underrun (dropped + late-tick) state changes for
  /// the transport-bar indicator. Edge-triggered + throttled by
  /// `UnderrunTracker` (never per-frame — feedback_playhead_gate_and_tiers);
  /// safe to feed straight into React state. Export omits it.
  onUnderrun?: (snapshot: UnderrunSnapshot) => void;
  /// Resolver for the asset URL of a media item's ORIGINAL file.
  /// Used for ImageOverlay layers (loaded via `createImageBitmap`).
  /// May return the same URL as `proxyAssetUrl` for media kinds
  /// that don't get proxied (images, audio).
  originalAssetUrl: (mediaId: string) => string | null;
  /// Resolver for a media item's resolved colour (`resolveSourceColor`).
  /// Applied to every decode target for the media — the original trivially,
  /// and proxies too (a proxy preserves the source's colorimetry; its own
  /// container tag still outranks this per-field in `withDefaultColorSpace`) —
  /// so every lane decodes the media with the same colour. Undefined only for
  /// a media id the host does not know, which leaves the clip unbuilt.
  sourceColor: (mediaId: string) => SourceColor | undefined;
  /// Lookup for media-side codec dimensions.
  mediaById: (mediaId: string) => MediaSummary | undefined;
  /// Optional decoder pool override. Defaults to a preview-tuned
  /// `SourceDecoderPool` with per-frame lookahead + ring eviction. The
  /// export Worker injects an `ExportDecoderPool` that drives decoding
  /// in batched chunks instead.
  pool?: DecoderPool;
  /// Export: the face index the Worker registered its faces from
  /// (`textFaceRefs` over the same summary). Preview reads the renderer's
  /// index store instead; absent elsewhere, Text draws the bundled fonts.
  fontIndex?: FontIndex;
}

/// No catalog faces: Text draws its bundled leaves and the bundled chain.
const NO_FONTS: FontIndex = { revision: 0, complete: false, faces: [] };

export class Compositor {
  private readonly sync = new PreviewSyncTracker();
  private readOutputClock: (() => ClockSyncSnapshot) | null = null;
  private stopObservingSubmit: (() => void) | null = null;

  setOutputClock(reader: (() => ClockSyncSnapshot) | null): void { this.readOutputClock = reader; }
  readonly app: Application;
  readonly stage: Container;
  readonly pool: DecoderPool;
  /// The node that draws the open composition, staged into `stage`. Rebuilt —
  /// every sprite and session torn down — when the open composition changes;
  /// a new snapshot of the same composition only reconciles it.
  private root: CompositionNode;
  /// What every node reads of this Compositor (CompositionNode.ts).
  private readonly host: CompositionNodeHost;
  /// On-screen media reported `status: "unsupported"` by `resolveSource`
  /// AT THE CURRENT COMPOSITE. Ownership split: `compositeFrame` resets the
  /// set at the start of its layer sweep and fires `onUnsupported` on
  /// membership change at the end; the nodes' `ensureClip` unsupported branch
  /// only ADDS. A clip the playhead scrolled off of (or a disabled layer) is
  /// never visited by the sweep, so it drops out instead of lingering.
  private unsupportedMedia = new Set<string>();
  /// Anchor prewarm also calls ensureClip outside a visual sweep. Compare
  /// against the last published snapshot, never that mutable discovery set.
  private publishedUnsupportedMedia = new Set<string>();
  /// Export-only borrowed pixels, keyed by Group instance path. See
  /// `setMotifFrames`; empty in preview mode.
  private motifFrames = new Map<string, InjectedMotifFrames>();
  /// Preview or export. Gates audio setup, decode-source resolution
  /// (`resolveSource` vs `proxyAssetUrl`), and the upcoming-clip prewarm.
  private mode: "preview" | "export";
  /// Export mode's effects switch (`CompositorInit.effects`).
  private exportEffects: boolean;
  private projectSummary: ProjectSummary | null = null;
  private proxyAssetUrl: (mediaId: string) => string | null;
  private resolveSource: (mediaId: string) => ResolvedRendererSource | null;
  /// Preview-only unsupported-format notification (see `CompositorInit`).
  /// Undefined when the host doesn't wire it (export never does).
  private onUnsupported: ((unsupported: ReadonlySet<string>) => void) | undefined;
  private originalAssetUrl: (mediaId: string) => string | null;
  private sourceColor: (mediaId: string) => SourceColor | undefined;
  private mediaById: (mediaId: string) => MediaSummary | undefined;
  /// The index Text layers resolve against (`CompositionNodeHost.fontIndex`):
  /// null while preview registers the faces the summary needs, so no text
  /// rasterizes in a font it is about to replace (`syncFonts`).
  private renderFontIndex: FontIndex | null;
  /// Preview's font registration state (`syncFonts`).
  private bundledFonts: Promise<void> = Promise.resolve();
  private bundledFontsReady = false;
  private fontIndexKnown = false;
  private fontSyncKey: string | null = null;
  private fontSyncSeq = 0;
  private stopFontIndex: (() => void) | null = null;
  private compositionWidth = 1920;
  private compositionHeight = 1080;
  private disposed = false;
  /// Lazily created on the first TenBitFrame — the 10-bit export lane AND the
  /// 10-bit VideoToolbox preview lane both ring these. Backend posture: see
  /// ensureTenBitIngest.
  private tenBitIngest: TenBitIngest | null = null;
  /// Lazily created on the first NativeNv12Frame — the 8-bit native export
  /// lane AND the native SW preview lane both ring these (CPU planes convert
  /// in our shader, never the browser's — nv12Frame.ts / ADR 0032). Backend
  /// posture: see ensureNv12Ingest.
  private nv12Ingest: Nv12Ingest | null = null;
  /// Most recent composition time we composited at. Used by
  /// `scheduleRepaint()` for async-arrived frames when the playhead
  /// is paused (no rAF tick incoming).
  private lastTUs = 0;
  /// The preview realm's motif raster lifecycle (L0 warm, L2 bake,
  /// baked-index hydrate/GC, bake status) — owned here as a collaborator;
  /// see motifs/MotifDemandSession.ts. Inert in the export Worker (no DOM).
  private readonly motifService: MotifDemandSession;
  private repaintScheduled = false;
  /// Engine's playing state — written by PlaybackEngine on play /
  /// pause / seek. Decoder targeting reads this presentation state.
  private playing = false;
  /// When true, `setAnchorTime` is a no-op. PlaybackEngine flips this
  /// during rapid scrub so the decoder isn't hammered with a new
  /// target on every mouse-move event; the rAF loop keeps painting
  /// whatever frame is already in the ring (approximate but immediate
  /// visual feedback). Cleared after the scrub coalescer fires its
  /// stable-target callback, at which point the decoder catches up.
  private scrubbing = false;
  /// While true, `compositeFrame` and `setAnchorTime` are no-ops (see
  /// `setSuspended`).
  private suspended = false;
  /// Dock-tab presentation state. Hidden Preview retains every owned resource
  /// but skips decoder targeting and visual
  /// scene mutation until the Panel becomes visible again.
  private presentationVisible = true;
  private presentationDirty = false;
  private ownerCompositeCount = 0;
  private presentedCompositeCount = 0;
  private importFrames = new Map<string, string>();
  /// Raw fps rational so `setAnchorTime` / `compositeFrame` can snap `tUs`
  /// to project-frame boundaries with exact rational arithmetic. Always
  /// `snapFrameFloor(tUs, this.fpsNum, this.fpsDen)`, never a pre-rounded
  /// `Math.floor(tUs / frameDur) * frameDur` — the rounded duration drifts
  /// ~1 µs/frame until a lookup lands in the previous frame's source-PTS
  /// interval and paints the wrong frame (arithmetic: frames.ts).
  private fpsNum = 30;
  private fpsDen = 1;
  /// Diagnostic counters for the dev `PerfHUD` (see `CompositorPerfSnapshot`),
  /// written by `compositeFrame` itself.
  private compositeMsLast = 0;
  private compositeMsMax = 0;
  private upcomingPrewarm: UpcomingClipPrewarmSnapshot | null = null;
  /// One priority plan per project snapshot + snapped composition time. A
  /// normal playback tick reaches this through setAnchor, boundary prewarm and
  /// composite; caching keeps that at one O(layers) scan and one pool publish.
  private decodePriorityPlanCache: {
    summary: ProjectSummary;
    tUs: number;
    plan: PreviewDecodePriorityPlan;
  } | null = null;
  /// Underrun accounting — dropped frames and late composite ticks
  /// (preview only; inert in export mode where `playing` never goes true).
  /// Sweep verdicts come from the nodes' `updateClip` via `sweepLateLayers`;
  /// session lifecycle from `setMasterPlayState`; the tick interval is read
  /// off the tracker's own clock.
  private underrun: UnderrunTracker;
  /// Visible VideoClip layers judged late during the CURRENT composite
  /// sweep. Reset before the layer loop, read after it — same
  /// reset/accumulate/fire ownership split as `unsupportedMedia`.
  private sweepLateLayers = 0;
  private sweepCapacityBlocked = false;
  private capacityBlocked = false;
  private readonly onCapacityBlocked: CompositorInit['onCapacityBlocked'];
  /// PROTOTYPE (proto/review-compare-live): the review baseline drawn beside
  /// the live node (CompareScene.ts). Null outside a live compare.
  private compare: CompareScene | null = null;

  constructor(init: CompositorInit) {
    this.app = init.app;
    this.stage = new Container();
    this.pool = init.pool ?? new SourceDecoderPool();
    // Default null-resolvers: preview passes `resolveSource`, export passes
    // `proxyAssetUrl`; each mode's ensureClip branch reads only its own.
    this.proxyAssetUrl = init.proxyAssetUrl ?? ((): string | null => null);
    this.resolveSource = init.resolveSource ?? ((): ResolvedRendererSource | null => null);
    this.onUnsupported = init.onUnsupported;
    this.onCapacityBlocked = init.onCapacityBlocked;
    this.originalAssetUrl = init.originalAssetUrl;
    this.sourceColor = init.sourceColor;
    this.mediaById = init.mediaById;
    this.compositionWidth = init.width;
    this.compositionHeight = init.height;
    this.mode = init.mode;
    this.exportEffects = init.effects ?? true;
    this.underrun = new UnderrunTracker({ onChange: init.onUnderrun });
    this.app.stage.addChild(this.stage);
    this.host = {
      renderer: this.app.renderer,
      pool: this.pool,
      mode: this.mode,
      fpsNum: () => this.fpsNum,
      fpsDen: () => this.fpsDen,
      playing: () => this.playing || (this.compare?.playing() ?? false),
      scrubbing: () => this.scrubbing,
      resolveSource: (id) => this.resolveSource(id),
      proxyAssetUrl: (id) => this.proxyAssetUrl(id),
      originalAssetUrl: (id) => this.originalAssetUrl(id),
      sourceColor: (id) => this.sourceColor(id),
      mediaById: (id) => this.mediaById(id),
      motifFrames: (key) => this.motifFrames.get(key),
      fontIndex: () => this.renderFontIndex,
      motifScaleDiv: () => this.motifService.scaleDiv,
      ensureTenBitIngest: () => this.ensureTenBitIngest(),
      ensureNv12Ingest: () => this.ensureNv12Ingest(),
      releaseIngest: (key) => {
        this.tenBitIngest?.release(key);
        this.nv12Ingest?.release(key);
      },
      scheduleRepaint: () => this.scheduleRepaint(),
      noteUnsupported: (mediaId) => {
        this.unsupportedMedia.add(mediaId);
      },
      noteCapacityBlocked: () => { this.sweepCapacityBlocked = true; },
      noteLateLayer: () => {
        this.sweepLateLayers += 1;
      },
      noteFrameTiming: (startUs, endUs) => this.sync.frame(startUs, endUs),
      noteHeldScene: (startUs) => this.sync.hold(startUs, 1_000_000 * this.fpsDen / this.fpsNum),
      noteImportFrame: (mediaId, engine) => {
        if (rendererImportDiagnostics.pending(mediaId, 'first_frame_submitted')) this.importFrames.set(mediaId, engine);
      },
    };
    if (this.mode === "preview") {
      this.stopObservingSubmit = observePreviewSubmit(init.app, () => {
        if (this.presentationVisible && !this.suspended) {
          for (const [mediaId, engine] of this.importFrames) rendererImportDiagnostics.report(mediaId, 'first_frame_submitted', engine);
        }
        this.importFrames.clear();
        if (this.playing && !this.scrubbing && !this.suspended && this.presentationVisible) {
          this.sync.submit(performance.now(), this.readOutputClock?.() ?? null);
        } else this.sync.interrupt();
      });
    }
    this.root = this.buildRoot(EMPTY_COMPOSITION, null);
    this.motifService = new MotifDemandSession({
      projectSummary: () => this.projectSummary,
      openCompositionId: () => this.root.composition.id,
      fpsNum: () => this.fpsNum,
      fpsDen: () => this.fpsDen,
      currentTimeUs: () => this.lastTUs,
      playing: () => this.playing,
    });
    // THE install site for the CJK break rule, and the reason one site is
    // enough: `canBreakWords` is a class static, so it must be set in every
    // realm that rasterizes text — and every such realm builds a Compositor
    // (the export Worker included). Installing here is realm-complete by
    // construction, where a per-realm call list has to be remembered.
    //
    // LANDMINE: it MUST stay outside the preview branch below. The hook needs
    // neither `document` nor a FontFaceSet, and gating it on those conditions
    // is exactly the defect this guards — preview would wrap CJK and the
    // burned-in export would not, which nobody sees until they export.
    // `e2e/electron/text-box-cjk-export.spec.ts` is what goes red for it.
    installCjkLineBreaking();
    // Preview + real DOM only — the export Worker has neither `document`
    // nor preview audio, and registers its fonts before building this.
    if (this.mode === "preview" && typeof document !== "undefined") {
      // Bundled fonts and the summary's catalog faces: the same set the export
      // Worker registers, so preview matches the burned-in output. Text holds
      // until they are in (`syncFonts`).
      this.renderFontIndex = null;
      this.bundledFonts = loadBundledFontBytes()
        .then((b) => loadFontsIntoFaceSet(document.fonts, b))
        .then(() => { this.bundledFontsReady = true; });
      this.stopFontIndex = subscribeFontIndex(() => {
        this.fontIndexKnown = true;
        this.syncFonts();
      });
      // A failed fetch still releases the hold: Text then draws the bundled
      // fonts rather than nothing.
      void whenFontIndex()
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn("[weftcut/pixi] font index fetch failed", err);
        })
        .finally(() => {
          this.fontIndexKnown = true;
          this.syncFonts();
        });
    } else {
      this.renderFontIndex = init.fontIndex ?? NO_FONTS;
    }
  }

  /// PROTOTYPE (proto/review-compare-live): start, or with null end, a live
  /// compare: the baseline's composition drawn as a second scene beside the
  /// open one, from the same pool and in the same render pass.
  setCompare(init: Omit<CompareSceneInit, "app" | "liveStage" | "host" | "width" | "height"> | null): CompareScene | null {
    this.compare?.dispose();
    this.compare = null;
    this.decodePriorityPlanCache = null;
    if (init !== null && this.mode === "preview") {
      this.compare = new CompareScene({
        ...init,
        app: this.app,
        liveStage: this.stage,
        host: this.host,
        width: this.compositionWidth,
        height: this.compositionHeight,
      });
    }
    this.scheduleRepaint();
    return this.compare;
  }

  compareScene(): CompareScene | null { return this.compare; }

  /// The open composition's node, lent to it: `stage` is its container. Root
  /// in root time — offset 0, no window — whatever composition is open, so an
  /// opened Group plays on its own clock.
  private buildRoot(composition: CompositionSummary, summary: ProjectSummary | null): CompositionNode {
    return new CompositionNode({
      host: this.host,
      composition,
      summary,
      width: this.compositionWidth,
      height: this.compositionHeight,
      path: "",
      depth: 0,
      offsetUs: 0,
      windowStartUs: Number.NEGATIVE_INFINITY,
      windowEndUs: Number.POSITIVE_INFINITY,
      container: this.stage,
    });
  }

  /// The node drawing the open composition — for tests and diagnostics.
  rootNode(): CompositionNode {
    return this.root;
  }

  /// Coalesced repaint at the current playhead time. Called by
  /// SourceHandle.onFirstFrame so the canvas updates as soon as a
  /// decoded frame is available, even when the playback engine isn't
  /// actively ticking (paused state).
  scheduleRepaint(): void {
    if (this.disposed) return;
    // Export's frame driver alone creates decoder handles and composites. A
    // repaint here would run ensureClip first and create a WebCodecs handle
    // under the key the driver opens natively; the driver then reuses it and
    // the export fails admission. Async arrivals wait for the driver's next frame.
    if (this.mode === "export") return;
    if (!this.presentationVisible) {
      this.presentationDirty = true;
      return;
    }
    if (this.repaintScheduled) return;
    this.repaintScheduled = true;
    requestAnimationFrame(() => {
      this.repaintScheduled = false;
      if (this.disposed) return;
      this.setAnchorTime(this.lastTUs);
      this.compositeFrame(this.lastTUs);
    });
  }

  /// Preview-only: hand the decoder pool a new playback-resolution divisor
  /// (1 | 2 | 4). The pool owns its value and the in-place transport re-open.
  /// Optional-chained because the export pool has no such method (export
  /// always decodes full size). Motif preview, scrub and prewarm read stored
  /// frames at the same divisor (ADR 0154); export reads them at 1.
  setPlaybackScaleDiv(div: number): void {
    this.pool.setPlaybackScaleDiv?.(div);
    const motifDiv = isMotifReaderDiv(div) ? div : 1;
    if (motifDiv === this.motifService.scaleDiv) return;
    this.motifService.setScaleDiv(motifDiv);
    // A paused preview refills its Motif frames at the new divisor.
    this.scheduleRepaint();
  }

  /// Adopt a new composition size mid-session — the open composition's. Child
  /// nodes are sized by their own compositions and are not touched. What the
  /// size drives and why it has to be told: `CompositionNode.setSize`.
  setCompositionSize(width: number, height: number): void {
    if (width === this.compositionWidth && height === this.compositionHeight) return;
    this.compositionWidth = width;
    this.compositionHeight = height;
    this.root.setSize(width, height);
    this.scheduleRepaint();
  }

  setPresentationVisible(visible: boolean): void {
    if (this.presentationVisible === visible) return;
    this.presentationVisible = visible;
    if (visible) {
      this.scheduleRepaint();
    } else {
      this.presentationDirty = true;
    }
  }

  /** Stable read-only lifecycle probe for integration tests and diagnostics. */
  presentationSnapshot(): {
    visible: boolean;
    dirty: boolean;
    ownerCompositeCount: number;
    presentedCompositeCount: number;
  } {
    return {
      visible: this.presentationVisible,
      dirty: this.presentationDirty,
      ownerCompositeCount: this.ownerCompositeCount,
      presentedCompositeCount: this.presentedCompositeCount,
    };
  }

  /// PlaybackEngine flips this during rapid scrub; rationale on the
  /// `scrubbing` field.
  setScrubbing(s: boolean): void {
    if (s) this.root.invalidateMotifPlayback();
    this.scrubbing = s;
  }

  /// PlaybackEngine writes its current play state here on play /
  /// pause / seek so decoder targeting knows whether to advance.
  setMasterPlayState(playing: boolean): void {
    if (playing !== this.playing) this.root.invalidateMotifPlayback();
    // Master-clock release = new play session: reset the dropped-frame
    // counters so the indicator reflects this run, not history.
    if (playing && !this.playing) { this.underrun.beginPlay(); this.sync.reset(); }
    if (!playing) this.sync.interrupt();
    const changed = playing !== this.playing;
    this.playing = playing;
    if (changed) this.motifService.notePlayState();
  }

  /// PlaybackEngine calls this on an in-play seek. The seek flushes the
  /// decoder rings, so the tracker suppresses lateness until the
  /// pipeline re-primes (first all-fresh sweep, capped) — otherwise
  /// every timeline click during playback would flash the indicator.
  noteSeekWhilePlaying(): void {
    this.underrun.noteSeekWhilePlaying();
    this.sync.reset();
  }

  /// PlaybackEngine calls this once per display frame, before that frame's
  /// composite: the interval between this frame's and the previous frame's
  /// begin times, which the tracker's late half judges.
  noteFrameInterval(intervalMs: number): void {
    if (this.mode === "preview") this.underrun.noteFrame(intervalMs);
  }

  /// Session-end dropped + late counts for the LogBus summary row; at most
  /// once per play session (see `UnderrunTracker.takeSessionSummary`).
  takeUnderrunSessionSummary(): UnderrunSessionSummary {
    return this.underrun.takeSessionSummary();
  }

  /// Export-only borrowed pixels for the current output frame, keyed by Group
  /// instance path. The worker releases these bitmaps after rendering.
  setMotifFrames(map: Record<string, InjectedMotifFrames>): void {
    this.motifFrames.clear();
    for (const [key, frames] of Object.entries(map)) {
      this.motifFrames.set(key, frames);
    }
  }

  /// Suspend / resume the compositor. While suspended, every
  /// VideoClip's decoder is closed (releasing its hardware decode
  /// slot), and `compositeFrame` /
  /// `setAnchorTime` are short-circuited so the engine's rAF loop
  /// can't lazily re-create decoders. The next `compositeFrame` after
  /// `setSuspended(false)` re-acquires fresh handles via the normal
  /// `ensureClip` path.
  ///
  /// Used by export preparation: idle preview decoders hold resource
  /// leases the encoder's admission needs (`exportPreviewSuspension.ts`).
  setSuspended(s: boolean): void {
    if (this.suspended === s) return;
    this.suspended = s;
    if (s) {
      this.root.suspend();
      this.compare?.node.suspend();
      this.tenBitIngest?.dispose();
      this.tenBitIngest = null;
      this.nv12Ingest?.dispose();
      this.nv12Ingest = null;
      this.pool.dispose();
    }
  }

  /// Replace the project snapshot and name the composition to draw: `openId`
  /// (the preview's render target — compositionAnchorStore.ts), the root
  /// when omitted or unknown. Export always omits it: a Group is a source, and
  /// a file of one alone is a file nobody asked for. A change of composition
  /// rebuilds the node — every sprite, mixer and decode session goes, since
  /// none of them belongs to the new timeline; a new snapshot of the same
  /// composition only evicts the layers that disappeared.
  setProject(summary: ProjectSummary | null, openId: string | null = null): void {
    this.decodePriorityPlanCache = null;
    const prevProjectId = this.projectSummary?.project_id ?? null;
    this.projectSummary = summary;
    this.syncFonts();
    const composition = compositionOrRoot(summary, openId) ?? EMPTY_COMPOSITION;
    const sameNode =
      composition.id === this.root.composition.id &&
      (summary?.project_id ?? null) === prevProjectId;
    if (!sameNode) {
      this.root.dispose();
      this.root = this.buildRoot(composition, summary);
    } else {
      this.root.setComposition(composition, summary);
    }
    if (!summary) {
      // No `unsupportedMedia` bookkeeping: `compositeFrame` short-circuits
      // while the summary is null, and its next real sweep resets the set.
      this.tenBitIngest?.dispose();
      this.tenBitIngest = null;
      this.nv12Ingest?.dispose();
      this.nv12Ingest = null;
      // The service's null-summary path tears the motif lifecycle down.
      this.motifService.handleProjectChanged();
      return;
    }
    // Recompute the frame-snap fps state whenever the project changes
    // (composition fps could differ between projects).
    if (composition.fps_num > 0 && composition.fps_den > 0) {
      this.fpsNum = composition.fps_num;
      this.fpsDen = composition.fps_den;
      // Same fps drives the underrun tracker's late-tick threshold.
      this.underrun.bindFrameBudgetMs((1_000 * this.fpsDen) / this.fpsNum);
    }
    // No `unsupportedMedia` reconciliation: the next `compositeFrame` sweep
    // rebuilds the set from this project's layers and fires on any change.
    // The motif lifecycle (prewarm/bake re-plan at the current playhead, bake
    // statuses, baked-index hydrate/GC) lives in the service — one hook per
    // project change. Called AFTER the fps update above so its planning reads
    // the new frame grid.
    this.motifService.handleProjectChanged();
  }

  /// Preview: register the bundled fonts and exactly the catalog faces the
  /// summary's Text layers resolve to (`textFaceRefs`, the list export sends
  /// its Worker), deleting faces no longer referenced. While any is still
  /// loading, Text keeps its last raster (`renderFontIndex` null): a Pixi Text
  /// drawn in a fallback font is not redrawn when the face arrives. Re-runs
  /// only when the index revision or the face list changes.
  private syncFonts(): void {
    if (this.disposed || this.mode !== "preview" || typeof document === "undefined" || !this.fontIndexKnown) return;
    const index = getFontIndex();
    const refs = this.projectSummary ? textFaceRefs(this.projectSummary, index) : [];
    const key = `${index.revision}|${refs.map((r) => r.sha256).join(",")}`;
    if (key === this.fontSyncKey) return;
    this.fontSyncKey = key;
    const seq = ++this.fontSyncSeq;
    const settle = () => {
      if (seq !== this.fontSyncSeq || this.disposed) return;
      this.renderFontIndex = index;
      this.scheduleRepaint();
    };
    const ready = this.bundledFontsReady && hasFaces(document.fonts, refs);
    const faces = ensureFaces(document.fonts, refs);
    if (ready) {
      settle();
      return;
    }
    this.renderFontIndex = null;
    void Promise.all([this.bundledFonts, faces])
      .then(([, failed]) => {
        if (failed.length > 0) {
          // eslint-disable-next-line no-console
          console.warn("[weftcut/pixi] font faces could not be registered", failed);
        }
      })
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn("[weftcut/pixi] font registration failed", err);
      })
      .finally(settle);
  }

  /// Composite one frame at composition-time `tUs`.
  ///
  /// We do NOT call `app.renderer.render()` here. PixiJS v8's
  /// `TickerPlugin` auto-renders the stage every frame (default
  /// `autoStart: true`), and @pixi/react's Application reconciler is
  /// wired against that ticker. compositeFrame's job is to mutate
  /// the scene graph; the ticker presents it.
  compositeFrame(tUs: number, effectInput?: import('./effects/EffectInputCapture').EffectInputRequest): void {
    if (this.disposed) return;
    if (this.suspended) return;
    this.lastTUs = tUs;
    if (!this.projectSummary) return;
    const compositeStart = performance.now();

    // Snap wall-clock tUs to the project's frame grid. Without this, rAF
    // jitter (real ticks at 14–19 ms, not a clean 16.67) lands high-fps
    // source frames in two different rAF windows — one source frame shows
    // twice while its neighbor is skipped. Snapping keeps frame selection
    // consistent across ticks at the cost of rendering at the project's
    // authored fps rather than the display rate (matching export).
    // Exact-rational snap only — pre-rounded frame durations drift (see
    // `fpsNum`).
    const tUsSnapped = snapFrameFloor(tUs, this.fpsNum, this.fpsDen);
    // Declare active + planned-upcoming ownership before `ensureClip` opens
    // any source in the visual sweep. If main rejects an upcoming HW open, the
    // pool may now reclaim only truly retained sessions, never a clip this
    // frame is still presenting (including either overlap-swap key).
    this.updateDecodePriorities(tUsSnapped);

    const prevChildCount = this.stage.children.length;

    this.ownerCompositeCount += 1;
    this.importFrames.clear();
    // Hidden dock tabs retain decoder ownership but skip presentation.
    // Audio is independently scheduled by the editor session.
    if (!this.presentationVisible) {
      this.presentationDirty = true;
      // Decay here too, so the indicator is current when the tab is shown
      // and this unjudged frame's interval is dropped.
      if (this.mode === "preview") this.underrun.tickDecay();
      // The `compositeMsLast` stamp at the tail never sees this exit, so this
      // bracket is the only account of an audio-only (hidden-tab) frame.
      stageAdd(STAGE.Composite, compositeStart);
      return;
    }
    this.presentationDirty = false;
    this.presentedCompositeCount += 1;

    // Export ignores the preview-only LOD toggle — effects are always
    // applied at full quality during export regardless of the user's
    // preview performance setting. The export worker realm never
    // hydrates the settings store, but this guard is structural so
    // correctness doesn't depend on that implementation detail. The one
    // export-mode exception is explicit: stills asked to skip effects.
    const previewEffectsEnabled =
      this.mode === "export"
        ? this.exportEffects
        : effectInput
          ? true
          : useAppSettingsStore.getState().settings.preview_effects_enabled;

    // Fresh per-composite unsupported-media set — the reset half of the
    // ownership split documented on `unsupportedMedia`; the nodes only ADD
    // during the sweep below.
    const prevUnsupported = this.publishedUnsupportedMedia;
    this.unsupportedMedia = new Set<string>();
    // Same reset half for the underrun sweep; `updateClip` only ADDS.
    this.sweepLateLayers = 0;
    this.sweepCapacityBlocked = false;
    this.sync.begin(tUsSnapped);

    this.root.compositeVisual(tUsSnapped, effectInput ? { previewEffectsEnabled, effectInput } : { previewEffectsEnabled });
    this.compare?.composite(this.fpsNum, this.fpsDen, previewEffectsEnabled);

    // Fire `onUnsupported` ONLY on membership change — size first (cheap),
    // then an early-exit membership scan. An unconditional fire would drive
    // React `setState` per frame — the whole-tree re-render memory ratchet
    // (feedback_playhead_gate_and_tiers).
    let unsupportedChanged = this.unsupportedMedia.size !== prevUnsupported.size;
    if (!unsupportedChanged) {
      for (const id of this.unsupportedMedia) {
        if (!prevUnsupported.has(id)) {
          unsupportedChanged = true;
          break;
        }
      }
    }
    if (unsupportedChanged) {
      this.publishedUnsupportedMedia = new Set(this.unsupportedMedia);
      this.onUnsupported?.(new Set(this.unsupportedMedia));
    }
    if (this.capacityBlocked !== this.sweepCapacityBlocked) {
      this.capacityBlocked = this.sweepCapacityBlocked;
      this.onCapacityBlocked?.(this.capacityBlocked);
    }
    // Underrun verdict for this sweep. Judged only while the master
    // clock is running and not scrubbing (a scrub deliberately paints
    // approximate frames); decay ticks unconditionally so the indicator
    // dims after pause too (the engine's rAF tick keeps compositing).
    if (this.mode === "preview") {
      if (this.playing && !this.scrubbing) {
        this.underrun.judgeSweep(this.sweepLateLayers > 0, tUsSnapped);
      }
      this.underrun.tickDecay();
    }
    // One-shot diagnostic the first time we transition from "stage
    // has no children" to "stage has some" so the user can confirm
    // sprites are reaching the scene graph.
    if (prevChildCount === 0 && this.stage.children.length > 0) {
      const s = this.stage.children[0] as unknown as {
        x: number;
        y: number;
        scale: { x: number; y: number };
        alpha: number;
        // Optional: a Color layer's first sprite is a Graphics-backed fill
        // with no `texture.orig`. Reading it unguarded crashed the composite
        // path for any color-first composition (export AND preview).
        texture?: { orig?: { width: number; height: number } };
        visible: boolean;
      };
      // eslint-disable-next-line no-console
      console.log(
        `[weftcut/pixi] first sprite added to stage: ` +
          `pos=(${s.x},${s.y}) scale=(${s.scale.x},${s.scale.y}) ` +
          `alpha=${s.alpha} visible=${s.visible} ` +
          `tex=${s.texture?.orig?.width ?? "?"}×${s.texture?.orig?.height ?? "?"} ` +
          `compStage.children=${this.stage.children.length} ` +
          `appStage.children=${this.app.stage.children.length}`,
      );
    }
    // Refresh the motif prewarm/bake windows when the playhead crosses a frame
    // boundary. Throttled to once per composition frame inside the service, so
    // scrub/play ticks within the same frame don't re-plan. Runs whether
    // playing or paused; a no-op in the DOM-less export realm.
    this.motifService.noteFrameBoundary(tUsSnapped);
    // Stamp the duration last — anything that early-returns above
    // (disposed, suspended, no project) is correctly excluded from
    // the average, since the body did no real work.
    this.compositeMsLast = performance.now() - compositeStart;
    if (this.compositeMsLast > this.compositeMsMax) {
      this.compositeMsMax = this.compositeMsLast;
    }
    stageRecord(STAGE.Composite, this.compositeMsLast);
  }

  /// Authored duration of the composition being drawn, in microseconds.
  /// Returns 0 when no project is loaded.
  compositionDurationUs(): number {
    return this.root.durationUs();
  }

  /// Tell the decoder pool which time we're at so it can manage
  /// lookahead. Called by PlaybackEngine on every tick.
  ///
  /// Suppressed while `scrubbing` is true — fast scrub events would
  /// otherwise issue a new decoder target every mouse-move, forcing
  /// the decoder to constantly re-prioritize and never produce a
  /// stable frame at any one position. The ScrubCoalescer in
  /// PlaybackEngine clears `scrubbing` after the debounce expires
  /// and calls setAnchorTime once with the final target.
  setAnchorTime(tUs: number): void {
    if (!this.projectSummary) return;
    if (this.scrubbing) return;
    if (this.suspended) return;
    if (!this.presentationVisible) return;
    // Use the same exact-rational snap as `compositeFrame` so the
    // decoder's anchor matches the frame we're actually painting.
    // See `snapFrameFloor` and the long comment in `compositeFrame`
    // for why the pre-rounded `approxFrameDurUs` is not safe here.
    const tUsSnapped = snapFrameFloor(tUs, this.fpsNum, this.fpsDen);
    this.updateDecodePriorities(tUsSnapped);
    if (this.mode === "preview") {
      this.preparePreviewDecode(tUsSnapped);
      this.compare?.prepare(this.fpsNum, this.fpsDen);
    } else this.root.anchor(tUsSnapped);
  }

  /// Plain-number perf snapshot for the dev `PerfHUD`. Read whenever
  /// (cheap — no allocation on the hot path; numbers come from fields
  /// already updated by `compositeFrame`). Per-clip stats are filtered
  /// to active (non-disposed) handles only, so a recently-swept entry
  /// doesn't appear with bogus zeros.
  getPerfSnapshot(): CompositorPerfSnapshot {
    const clips: ClipPerfRow[] = [];
    this.root.clipPerfRows(clips);
    this.compare?.clipPerfRows(clips);
    const motifs: MotifPerfRow[] = [];
    this.root.motifPerfRows(motifs);
    return {
      compositeMsLast: this.compositeMsLast,
      compositeMsMax: this.compositeMsMax,
      upcomingPrewarm: this.upcomingPrewarm,
      swapsInFlight: this.root.swapsInFlight(),
      underrun: this.underrun.snapshot(),
      sync: this.sync.snapshot(),
      motifs,
      // Never `motifFrameReader()`: a poll must not create the reader.
      motifReader: {
        ...(currentMotifFrameReader()?.stats ?? idleMotifReaderStats()),
        scaleDiv: this.motifService.scaleDiv,
      },
      transitions: this.root.transitionStats(),
      clips,
    };
  }

  /// Reset the running peak for `compositeMsMax`. Called by the HUD's
  /// "reset peaks" button so a momentary stall doesn't pin the max
  /// forever.
  resetPerfPeaks(): void {
    this.compositeMsMax = 0;
    this.sync.reset();
  }

  /// The untransformed content size of a live layer of the OPEN composition,
  /// in composition pixels — what the on-canvas gizmo builds its box from.
  /// Null when the layer has no staged sprite yet (off-playhead, or still
  /// decoding its first frame). Read-only. Per-kind rules:
  /// `CompositionNode.naturalSizeOf`.
  naturalSizeOf(layerId: string): { w: number; h: number } | null {
    return this.root.naturalSizeOf(layerId);
  }

  /// What the staged Text sprite did with its font size (`GizmoProbe.textFitOf`).
  /// Null for every other kind and for a Text layer not currently staged.
  textFitOf(layerId: string): TextFit | null {
    return this.root.textFitOf(layerId);
  }

  /// E2E-only (preview-sw conformance): snapshot the decode source + bound
  /// sprite of the active VideoClip named by `layerId` (or the first live
  /// clip when omitted), Groups' clips included. Returns null when no
  /// matching clip is active. Read-only — never mutates compositor state.
  activeClipProbe(layerId?: string): ActiveClipProbe | null {
    return this.root.activeClipProbe(layerId);
  }

  /// Read the devices of ready preview sessions without opening a decoder.
  currentDecodeDevices(): PreviewDecodeDevice[] {
    const devices: PreviewDecodeDevice[] = [];
    if (this.disposed || this.mode !== 'preview') return devices;
    this.root.forEachClip(({ source }) => {
      const device = source.currentDecodeDevice?.();
      if (device) devices.push(device);
    });
    return devices;
  }

  /// Release every sprite + decoder + the stage container. Does NOT
  /// touch the Application — the host owns its lifecycle.
  dispose(): void {
    this.stopObservingSubmit?.();
    this.stopObservingSubmit = null;
    this.readOutputClock = null;
    if (this.disposed) return;
    this.disposed = true;
    this.stopFontIndex?.();
    this.stopFontIndex = null;
    // No final `onUnsupported` fire: the host's listener dies with this
    // Compositor and `compositeFrame` is now a no-op.
    this.unsupportedMedia.clear();
    this.publishedUnsupportedMedia.clear();
    this.root.dispose();
    this.motifService.dispose();
    // Drop the injected export-bake frame references. Bitmaps here are OWNED by
    // the export worker, not the Compositor — same as
    // `setMotifFrames`, which clears without closing — so we clear (no
    // `.close()`) to avoid double-freeing the caller's bitmaps.
    this.motifFrames.clear();
    this.compare?.dispose();
    this.compare = null;
    this.tenBitIngest?.dispose();
    this.tenBitIngest = null;
    this.nv12Ingest?.dispose();
    this.nv12Ingest = null;
    this.pool.dispose();
    try {
      this.app.stage.removeChild(this.stage);
      this.stage.destroy({ children: true });
    } catch {
      // App may already be destroyed by the host; ignore.
    }
  }

  /// Pre-trigger image loading for every ImageOverlay layer in the drawn
  /// composition, Groups' included, and resolve once ALL are loaded, with the
  /// ones that failed. Called by the export Worker before the frame loop
  /// (`CompositionNode.preloadImages`).
  async preloadImages(): Promise<ImageLoadFailure[]> {
    if (!this.projectSummary) return [];
    return this.root.preloadImages();
  }

  /// Refresh every live Motif sprite against the project's render catalog
  /// and schedule a repaint. Called on every catalog change (a project Motif
  /// edited, updated from the library, gone or back) so an edited Motif's
  /// preview re-captures. Cheap + user-paced; no sprite is recreated
  /// (refreshMotif keeps the last bitmap until the fresh capture lands).
  refreshMotifs(): void {
    this.root.refreshMotifs();
    this.scheduleRepaint();
  }

  // ============================================================
  // private
  // ============================================================

  /// Lazily construct the 10-bit ingest. Backend-agnostic (GLSL + WGSL): the
  /// 10-bit export worker forces WebGL (rgba16float compositing), but the
  /// 10-bit VideoToolbox PREVIEW lane rings TenBitFrames on the
  /// WebGPU-preferring preview renderer too — same posture as ensureNv12Ingest.
  private ensureTenBitIngest(): TenBitIngest {
    if (!this.tenBitIngest) {
      this.tenBitIngest = new TenBitIngest(this.app.renderer);
    }
    return this.tenBitIngest;
  }

  /// Lazily construct the NV12 ingest. Backend-agnostic (GLSL + WGSL): the
  /// export worker forces WebGL when native decode is routed, but the native
  /// SW PREVIEW lane rings NativeNv12Frames on the WebGPU-preferring preview
  /// renderer too.
  private ensureNv12Ingest(): Nv12Ingest {
    if (!this.nv12Ingest) {
      this.nv12Ingest = new Nv12Ingest(this.app.renderer);
    }
    return this.nv12Ingest;
  }

  /// Drive active and upcoming decode from one protected demand plan. Active
  /// clips get their current target; future clips get their visible source
  /// start so they can parse, configure and fill before the cut.
  /// The shared placement walk includes trimmed Group instances, so inner
  /// cuts warm before their parent reaches them too.
  private preparePreviewDecode(tUs: number): void {
    if (!this.projectSummary) return;
    // Re-plan here as well as in the owner paths above: this method is the
    // exact point that calls `ensureClip` for speculative sources, so its
    // priority declaration must happen before that acquire even if a future
    // caller invokes prewarm from a different tick path.
    const plan = this.updateDecodePriorities(tUs)
      ?? planPreviewDecodePriority(
        this.root.composition,
        tUs,
        UPCOMING_CLIP_PREWARM_US,
        this.projectSummary,
      );
    // Acquire active instances before speculative ones, using the very same
    // demand plan that protected their leases. No first-visit tick delay.
    for (const target of plan.activeTargets) {
      const source = this.root.prewarmClip(target.layer, target.path);
      if (source) void source.requestFrameAt(target.sourceUs);
    }
    const candidates = plan.upcomingTargets;

    const clips: UpcomingClipPrewarmSnapshot["clips"] = [];
    for (const target of candidates) {
      const layer = target.layer;
      // `candidates` is pre-filtered to VideoClip layers above, but the
      // narrowing is lost through the `LayerSummary[]` array type — re-narrow
      // so `layer.params` exposes the VideoClip fields (media_id, src_in_us).
      if (layer.params.kind !== "VideoClip") continue;
      const source = this.root.prewarmClip(layer, target.path);
      if (!source) {
        clips.push({
          layerId: target.key,
          mediaId: layer.params.media_id,
          requested: false,
          decodeQueueSize: 0,
          ringSize: 0,
          ringLastPtsUs: null,
        });
        continue;
      }
      const srcTUs = target.sourceUs;
      void source.requestFrameAt(srcTUs);
      clips.push({
        layerId: target.key,
        mediaId: layer.params.media_id,
        requested: true,
        decodeQueueSize: source.decodeQueueSize?.() ?? 0,
        ringSize: source.ring.size(),
        ringLastPtsUs: source.ring.lastPtsUs(),
      });
    }
    this.upcomingPrewarm = {
      anchorUs: tUs,
      windowUs: UPCOMING_CLIP_PREWARM_US,
      nextStartUs: plan.nextStartUs,
      clips,
    };
  }

  /// Publish decode ownership without exposing Standard-engine lane policy to
  /// the Compositor. A true result means the pool upgraded a budget spill in
  /// place after ordered main-process closes; repaint with its retained ring.
  private updateDecodePriorities(tUs: number): PreviewDecodePriorityPlan | null {
    if (this.mode !== "preview" || !this.projectSummary) return null;
    const cached = this.decodePriorityPlanCache;
    if (cached && cached.summary === this.projectSummary && cached.tUs === tUs && this.compare === null) {
      return cached.plan;
    }
    const plan = planPreviewDecodePriority(
      this.root.composition,
      tUs,
      UPCOMING_CLIP_PREWARM_US,
      this.projectSummary,
    );
    this.decodePriorityPlanCache = {
      summary: this.projectSummary,
      tUs,
      plan,
    };
    // A live compare's baseline sessions are peers of the live ones: neither
    // side may be reclaimed for the other's prewarm.
    const keys = this.compare ? [...plan.poolKeys, ...this.compare.planKeys(this.fpsNum, this.fpsDen)] : plan.poolKeys;
    const result = this.pool.setPriorityKeys?.(keys);
    if (typeof result === "boolean") {
      if (result) this.scheduleRepaint();
    } else if (result) {
      void result
        .then((recycled) => {
          if (recycled && !this.disposed) this.scheduleRepaint();
        })
        .catch((err: unknown) => {
          // Ordered close failed. Keep the current spill alive rather than
          // racing a replacement open against an unreleased lease.
          // eslint-disable-next-line no-console
          console.warn("[weftcut/pixi] decode priority rebalance failed", err);
        });
    }
    return plan;
  }
}
