import { ROOT_CLOCK, localAt, type CompositionClock } from './compositionClock';
import { approximateTime } from '../timeMapping';
import { fadeMul } from "../eval";
import { layerRateNumber, contentAtUs } from '../layerTiming';
// One composition INSTANCE's sprites and Pixi Container, drawn at a time
// on that composition's own clock. The Compositor holds one node for the open
// composition and stages its container; a `CompositionRefSprite` holds one for
// the Group layer it draws and renders its container into a texture. Same
// class, same `ensureX / updateX` machinery, entered at a different node.
//
// One node per Group LAYER, not per composition: two placements of the same
// composition sit at different offsets, so at one playhead they show two
// different frames of the same clip — two decode positions, two rings, two
// sets of sprites. Anything the node hands to a shared service is keyed by
// `instanceKey(path, layerId)` for the same reason.
//
// What the node does NOT own: the decoder pool, the ingest shaders, the
// motif prewarm/bake planners, underrun accounting, presentation.
// Those are the Compositor's, reached through CompositionNodeHost.
// Audio belongs to the editor session, independently of this visual tree.
//
// Plan: docs/render.md

import { CropFilter } from './CropFilter';
import { cropPreview } from '../state/cropEditingStore';
import type { Sprite } from 'pixi.js';
import { Container, Texture } from "pixi.js";
import type { InjectedMotifFrames } from "./worker/motifStream";
import type { MotifReaderDiv } from "../../shared/motifs/readerProtocol";
import type { FontIndex } from "../../shared/fonts/types";
import { IMAGE_LOAD_HOLD_MS } from "../../shared/tuning";
import type { Renderer } from "pixi.js";

import type {
  CompositionSummary,
  ImageOverlayView,
  LayerSummary,
  MediaSummary,
  ProjectSummary,
} from "../ipc";
import { anchorPivot } from "./anchorPivot";
import { withColorOverride } from "./colorOverrides";
import { withTextBoxOverride, withTransformOverride } from "./transformOverrides";
import {
  resolveColorView,
  resolveCompositionRefView,
  resolveImageOverlayView,
  resolveMotifView,
  resolveTextView,
  resolveVideoClipView,
} from "./resolveView";
import { imageDecodeScale } from "./imageDecodeScale";
import { SourceHandle } from "./decoder/SourceDecoderPool";
import type { DecodeSession, DecoderPool, FrameStore } from "./decoder/session";
import type { SourceColor } from "./decoder/ffprobeColorSpace";
import type { HandoffTimingSummary } from "./decoder/transports/handoffTimings";
import { FfmpegSource } from "./decoder/FfmpegSource";
import { markFfmpegUnusable } from "./decoder/ffmpegCapability";
import { exportHandleKey } from "./decoder/ExportDecoderPool";
import { ColorSprite } from "./sprite/ColorSprite";
import { CompositionRefSprite } from "./sprite/CompositionRefSprite";
import { ImageOverlaySprite } from "./sprite/ImageOverlaySprite";
import { MotifSprite } from "./sprite/MotifSprite";
import type { MotifPlaybackSnapshot } from "./motifs/MotifPlaybackCursor";
import { TextSprite } from "./sprite/TextSprite";
import { VideoClipSprite } from "./sprite/VideoClipSprite";
import { nextSwapKeys, swapKeys } from "./swapKeys";
import { isNativeNv12Frame, isTenBitFrame } from "./decoder/decodedFrame";
import type { Nv12Ingest } from "./nv12/Nv12Ingest";
import type { TenBitIngest } from "./tenbit/TenBitIngest";
import type { TextFit } from "./textBox";
import { EffectChain } from "./effects/EffectChain";
import type { StageableSprite } from "./sprite/StageableSprite";
import { effectsFor } from "./effects/effectsFor";
import { selectActiveTransitions } from "./transitions/activeTransitions";
import { TransitionNodeManager } from "./transitions/TransitionNodes";
import { STAGE, stageAdd, stageNow } from "./perf/stageTimers";
import type { ImageLoadFailure } from "./exportMediaFaults";
import { judgeFrameSelection } from "./underrunTracker";
import {
  childFrame,
  instanceKey,
  MAX_COMPOSITION_DEPTH,
  placeLayer,
  refPath,
} from "./compositionWalk";

export interface MotifPerfRow extends MotifPlaybackSnapshot {
  instanceKey: string;
  layerId: string;
  motifId: string;
}

/// Preview mode's resolved decode source for one media, produced by the injected
/// `resolveSource` (PixiPreview gathers the store inputs and runs the pure
/// `resolveDecodeEngine`). `target` is the decode target: for `engine: "ffmpeg"`
/// it's the original file PATH (the pool decodes it directly, ignoring
/// `proxyAssetUrl`); for `engine: "webcodecs"` it's ALREADY `convertFileSrc`'d.
/// `status: "unsupported"` means no decodable target exists for this media at
/// all (surfaced via `CompositorInit.onUnsupported`); `"pending"` means the
/// resolver expects one soon (proxy building, decodability untested) and
/// `target` is null. `key` = `${engine}:${source}:${target}` is the swap
/// IDENTITY: it changes only when the resolved engine, source, or decode
/// target changes, so a landed proxy can never displace an already-decoding
/// original (feedback_native_nle_conventions).
export interface ResolvedRendererSource {
  engine: import("./decoder/decodeEngine").DecodeEngine;
  source: import("./decoder/decodeEngine").DecodeSource;
  status: "ok" | "pending" | "unsupported";
  target: string | null;
  key: string | null;
}

/// Export mode has exactly one source (the proxy/master, decoded via
/// WebCodecs). Wrap its asset URL in the `ResolvedRendererSource` shape so
/// `ensureClip` runs ONE acquire path across preview + export; preview injects
/// the real engine resolver instead.
function rsFromExportProxy(url: string | null): ResolvedRendererSource | null {
  return url
    ? { engine: "webcodecs", source: "proxy", status: "ok", target: url, key: `webcodecs:proxy:${url}` }
    : null;
}

/// THE one place decode-path identity is derived, shared by `activeClipProbe`
/// (E2E) and `getPerfSnapshot` (PerfHUD) so the two can never disagree about
/// which lane a clip is on. Discriminated by `instanceof` + `currentLane()`,
/// NOT `constructor.name` — the minified E2E renderer build mangles it.
export function sourceKindOf(source: DecodeSession): ActiveClipProbe["sourceKind"] {
  if (source instanceof FfmpegSource) {
    return source.currentLane() === "software" ? "sw" : "native-gpu";
  }
  return source instanceof SourceHandle ? "webcodecs" : "unknown";
}

/// A bound texture's natural extent, or null while the sprite still holds the
/// EMPTY placeholder (nothing decoded yet — the gizmo shows no box rather than
/// a 1×1 one).
function textureSize(texture: Texture): { w: number; h: number } | null {
  if (texture === Texture.EMPTY) return null;
  const { width: w, height: h } = texture.orig;
  return w > 0 && h > 0 ? { w, h } : null;
}

/// E2E-only diagnostic snapshot of ONE active VideoClip's decode source plus
/// its bound sprite. The preview-sw conformance spec reads this to prove the
/// runtime path (import → native-sw route → `resolveSource` resolves the
/// ffmpeg engine → acquire) ends in a real `FfmpegSource` on its software lane
/// AND that a decoded frame reached the sprite — the single runtime fact no
/// other surface exposes. All fields are plain numbers/strings/booleans so
/// the whole thing survives the `page.evaluate` boundary.
export interface ActiveClipProbe {
  layerId: string;
  mediaId: string;
  /// Which concrete decode handle/lane backs `ActiveClip.source`, derived by
  /// `sourceKindOf`. `"sw"` is the ffmpeg software-decode lane, `"native-gpu"`
  /// its hardware lane.
  sourceKind: "webcodecs" | "native-gpu" | "sw" | "unknown";
  /// Derived from `sourceKind === "sw"`: whether the active handle is the native
  /// software-decode path. Kept as a distinct field so the spec can assert the
  /// software tier explicitly.
  isSoftware: boolean;
  /// True once the pool's idle sweeper has reclaimed this handle.
  sourceDisposed: boolean;
  /// Decoded frames currently buffered in the handle's ring. For the SW lane a
  /// non-zero value means `FfmpegSource`'s `SwTransport` converted NV12 →
  /// VideoFrame → ImageBitmap and pushed it — i.e. the native decoder produced
  /// real output.
  ringSize: number;
  /// PTS (µs) of the earliest / latest frame buffered in the ring, or null when
  /// empty. The spec waits for `ringLastPtsUs >= target` so it captures the
  /// seeked frame rather than an earlier one the ring surfaced while catching up.
  ringFirstPtsUs: number | null;
  ringLastPtsUs: number | null;
  /// Where this clip's decoded frames went (see `FrameRingFate`), null on a
  /// store without a retention window. Carried here as well as on
  /// `CompositorPerfSnapshot` because the playback bench reads the two probes at
  /// different points — the perf snapshot brackets the measured window, while
  /// this one is also sampled during the pre-window route verification, where a
  /// clip already churning before the window opens is worth seeing.
  ringFate: import("./decoder/FrameRing").FrameRingFate | null;
  /// True once a real (non-EMPTY) texture is bound to the sprite. A VideoClip
  /// snapshots the ring's ImageBitmap into its own canvas, so "the bitmap
  /// reached the sprite" shows up as a bound, correctly-sized texture rather
  /// than a live ImageBitmap resource.
  spriteBound: boolean;
  /// A bound texture may be retained off-stage from an earlier playback pass.
  spriteStaged: boolean;
  spriteWidth: number;
  spriteHeight: number;
  /// Identity of the frame currently held by the sprite. Unlike the ring
  /// bounds, these values change only after `updateClip` successfully binds a
  /// selected frame; on a decode miss they keep describing the held frame.
  boundFramePtsUs: number | null;
  boundFrameDurationUs: number | null;
  boundFrameSourceKey: string | null;
  /// Which ingest path produced the bound pixels — `"p10"` (TenBitIngest),
  /// `"nv12"` (Nv12Ingest), `"browser"` (snapshot of a decoder-produced
  /// frame), or null before the first bind. The 10-bit VideoToolbox
  /// conformance variants assert `"p10"` to prove the frame rode the ten-bit
  /// ingest.
  boundFrameKind: "p10" | "nv12" | "browser" | null;
  /// The resolved HW lane (`nvdec`|`vaapi`|`videotoolbox`|`d3d11va`) when the
  /// active clip's source is a `FfmpegSource` on its hardware lane, else null
  /// (software lane, a WebCodecs source, or no matching clip). The
  /// lane-parameterized preview-hw conformance spec asserts this to prove WHICH
  /// HW lane engaged.
  hwLane: string | null;
  hwDiagnostic: import('../../shared/decode-hardware-diagnostic').DecodeHardwareDiagnostic | null;
  hwFallbackCount: number;
  /// The resolver IDENTITY (`${engine}:${source}:${target}`) the active clip's
  /// source was built from — see `ActiveClip.builtFromKey`. Lets the decode-
  /// engine e2e spec assert the resolved ENGINE/SOURCE (the two
  /// leading segments) rather than inferring it from `sourceKind` alone, which
  /// can't distinguish webcodecs-original from webcodecs-proxy — both decode
  /// through the WebCodecs pool and surface as `sourceKind: "webcodecs"`. Null
  /// only when `activeClipProbe` itself returns null (no matching clip).
  builtFromKey: string | null;
  /// The resolver identity an in-flight source swap is decoding toward
  /// (`SwapState.key`), or null when none is in flight. `builtFromKey` moves
  /// only when a swap completes, so this is what tells "a swap has begun"
  /// from "the last re-resolve kept the clip's source".
  swapTargetKey: string | null;
}

/// One live VideoClip's per-clip row of the PerfHUD snapshot.
export interface ClipPerfRow {
  layerId: string;
  mediaId: string;
  /// `VideoDecoder.decodeQueueSize` at sample time.
  decodeQueueSize: number;
  /// Number of frames currently cached in the per-clip ring.
  ringSize: number;
  /// PTS of the ring's earliest cached frame; null if the ring is empty.
  ringFirstPtsUs: number | null;
  /// PTS of the ring's latest frame; null if the ring is empty.
  ringLastPtsUs: number | null;
  /// Cumulative frames decoded for this clip; the HUD diffs it into fps.
  decodedFrameCount: number;
  /// Which decode path actually backs this clip right now — the same
  /// discriminator `activeClipProbe` reports. NOT derivable from
  /// `downgraded`: a clip that STARTED on software (10-bit, ProRes, DNx —
  /// anything off the HW allow-list) never downgraded, so reading
  /// `downgraded` as a lane prints "hardware" for the whole software lane.
  sourceKind: ActiveClipProbe["sourceKind"];
  /// True only if this handle STARTED on hardware and fell back at runtime
  /// (device loss, decode error, HW-session budget). Orthogonal to
  /// `sourceKind`: it is the transition, not the current state.
  downgraded: boolean;
  /// Hardware lane only: the preload's per-frame handoff cost, whose
  /// `barrier` component is the synchronous GPU drain each session pays
  /// before its slot recycles. Null on every other path.
  handoff: HandoffTimingSummary | null;
  /// True when the ring's lookahead window is satisfied (decoder not
  /// running behind the playhead).
  lookaheadFull: boolean;
  /// Where this clip's decoded frames went — see `FrameRingFate`. Null on the
  /// export store, which has no retention window to lose one to.
  ///
  /// This is the counter set that separates "never decoded" from "decoded and
  /// thrown away": `decodedFrameCount` is incremented by BOTH engines before
  /// they call `ring.push`, so a frame the ring then rejects as stale is
  /// counted as delivered and never held. Diff two snapshots for rates; read
  /// `serveRepeat` absolutely, since a held frame is a judder event the
  /// dropped-frame counter is blind to.
  ringFate: import("./decoder/FrameRing").FrameRingFate | null;
  /// WebCodecs only: decoder outputs awaiting `createImageBitmap`, each
  /// pinning a hardware decode-pool slot (ADR 0004). Null on every other lane.
  conversionBacklog: { inFlight: number; peak: number } | null;
}

/// The Compositor as a node sees it: the shared services and the per-tick
/// engine state every node reads, none of which a node owns. Method-shaped
/// where the value moves per tick so a node never caches a stale copy.
export interface CompositionNodeHost {
  /// `app.renderer` — for the transition node's RTs and a Group's texture.
  /// Undefined only in renderer-less unit tests, which stage nothing that
  /// needs it.
  readonly renderer: Renderer | undefined;
  readonly pool: DecoderPool;
  /// Preview or export. Gates decode-source resolution
  /// (`resolveSource` vs `proxyAssetUrl`), and underrun judging.
  readonly mode: "preview" | "export";
  fpsNum(): number;
  fpsDen(): number;
  playing(): boolean;
  scrubbing(): boolean;
  resolveSource(mediaId: string): ResolvedRendererSource | null;
  proxyAssetUrl(mediaId: string): string | null;
  originalAssetUrl(mediaId: string): string | null;
  sourceColor(mediaId: string): SourceColor | undefined;
  mediaById(mediaId: string): MediaSummary | undefined;
  motifFrames(key: string): InjectedMotifFrames | undefined;
  /// The face index Text layers resolve against; null while preview is still
  /// registering the faces it names (`TextSpriteInit.fontIndex`).
  fontIndex(): FontIndex | null;
  /// The divisor preview reads stored Motif frames at (Playback Resolution).
  motifScaleDiv(): MotifReaderDiv;
  ensureTenBitIngest(): TenBitIngest;
  ensureNv12Ingest(): Nv12Ingest;
  /// Drop both ingests' per-clip state for a pool key that is going away.
  releaseIngest(key: string): void;
  scheduleRepaint(): void;
  /// A media no engine can decode was met during this composite's sweep.
  noteUnsupported(mediaId: string): void;
  /// A visible VideoClip painted a stale or missing frame this sweep.
  noteLateLayer(): void;
  noteCapacityBlocked?(): void;
  noteFrameTiming?(startUs: number | null, endUs: number | null): void;
  noteHeldScene?(rootUs: number | null): void;
  noteImportFrame?(mediaId: string, engine: string): void;
}

export interface CompositionNodeInit {
  host: CompositionNodeHost;
  composition: CompositionSummary;
  /// The whole summary, for resolving Group layers' compositions. Null while
  /// no project is loaded (then `composition` is the empty sentinel).
  summary: ProjectSummary | null;
  /// The size everything composition-sized is built against: the Group's own
  /// `width × height` for a child, the Compositor's for the open composition.
  width: number;
  height: number;
  /// Instance identity — see `compositionWalk.ts` `refPath` / `instanceKey`.
  path: string;
  depth: number;
  /// Root-time frame for the export handle keys.
  offsetUs: number;
  clock?: CompositionClock;
  windowStartUs: number;
  windowEndUs: number;
  /// Stage into this container instead of a fresh one. The Compositor lends
  /// its `stage` so the open composition's node can be rebuilt on a scope
  /// switch without the stage's own identity changing.
  container?: Container;
}

interface ActiveClip {
  layerId: string;
  /// Stable instance key for ingest and the base decoder-pool slot.
  key: string;
  mediaId: string;
  /// Current decoder-pool slot; alternates between key and key#swap.
  sourcePoolKey: string;
  source: DecodeSession;
  sprite: VideoClipSprite;
  effects: EffectChain;
  /// The resolver IDENTITY (`${engine}:${source}:${target}`) the current
  /// `source` was built from. When the resolver later returns a different key
  /// for this media, `ensureClip` starts a no-flash overlap-swap to the new
  /// source. Key semantics: see `ResolvedRendererSource`.
  builtFromKey: string;
  /// Source target at the last successful bind (not the selected PTS, which
  /// may legitimately lead the target because of a source's CTS offset).
  boundFrameTargetUs: number | null;
  /// Presentation identity of the pixels currently held by `sprite`. Kept
  /// independently from the ring because a frameAt miss deliberately holds
  /// the previous image, and independently from builtFromKey because a
  /// no-flash source swap keeps the old pixels until the new source binds.
  boundFramePtsUs: number | null;
  boundFrameDurationUs: number | null;
  /// The held frame is its stream's last (`FrameRing.markStreamEnd`): the
  /// picture for every later time, so it has no expiry.
  boundFrameFinal: boolean;
  boundFrameSourceKey: string | null;
  /// Which ingest path produced the pixels currently bound to `sprite` —
  /// `"p10"` (TenBitIngest), `"nv12"` (Nv12Ingest) or `"browser"` (the
  /// snapshot path for decoder-produced frames). E2E-observable via
  /// `activeClipProbe`, so the 10-bit conformance variants can assert the
  /// frame actually rode the ten-bit ingest rather than inferring it.
  boundFrameKind: "p10" | "nv12" | "browser" | null;
  /// Diagnostic edge-trigger: true if the last `updateClip` call
  /// found `ring.selectFrame(srcTUs)` returned null. Used so the
  /// null-selection log fires once per transition rather than
  /// every rAF tick during the null window.
  loggedNull: boolean;
}

/// An in-flight no-flash source-swap (preview only). Holds a SECOND decoder
/// handle on the new URL until its ring holds the frame for the playhead
/// (`swapHoldsFrameFor`), then atomically repoints `ActiveClip.source` to it
/// and releases the original. Keyed in `CompositionNode.swaps` by the clip's
/// real layerId.
interface SwapState {
  handle: DecodeSession;
  /// Free pool slot being warmed (key or key#swap).
  swapLayerId: string;
  /// The resolver IDENTITY (`${engine}:${source}:${target}`) the swap handle
  /// is decoding toward. Becomes the clip's `builtFromKey` on completion; the
  /// in-flight dedupe compares it against the freshly-resolved key.
  key: string;
  /// Bounded poll driving the swap to completion (cleared on done/abandon).
  timer: ReturnType<typeof setInterval> | null;
  /// Safety deadline: abandon the swap if it never produces the frame.
  deadline: ReturnType<typeof setTimeout> | null;
}

/// Whether an incoming swap ring holds the frame `clip` should show at source
/// time `srcTUs`, so completing the swap cannot step the picture back or
/// forward. Either:
/// - an entry whose presentation interval contains `srcTUs`
///   (`FrameStore.containsPts`); or
/// - at the head of the stream, a first frame stamped just after 0 (a CTS or
///   edit-list offset), which the ring's clamp serves for any earlier time.
///   Only there: elsewhere a ring starting after the playhead is the answer
///   to an older, later request, and clamping to it shows a later frame; or
/// - the outgoing source shows, for this very target, an earlier frame that
///   does not reach it (past the end of a source shorter than the clip, a last
///   frame of unknown duration, or an outgoing source lagging the playhead),
///   and the incoming ring holds that frame's time: the incoming source then
///   shows that frame or a later one, never an earlier one. Without this arm
///   a swap past the end never completes and restarts at every deadline.
///
/// LANDMINE: never `frameAt(srcTUs) != null`. `frameAt` also answers with any
/// EARLIER frame, so a swap begun before a seek would complete on the frames
/// it decoded for the old playhead and show them until its decoder caught up.
function swapHoldsFrameFor(clip: ActiveClip, ring: FrameStore, srcTUs: number): boolean {
  if (ring.containsPts(srcTUs)) return true;
  const first = ring.firstPtsUs();
  // `frameAt(0)` answers only when the first entry is within the ring's clamp
  // of the stream start.
  if (first !== null && srcTUs < first && ring.frameAt(0) !== null) return true;
  const shown = clip.boundFramePtsUs;
  if (
    shown === null ||
    clip.boundFrameTargetUs !== srcTUs ||
    clip.boundFrameSourceKey !== clip.builtFromKey ||
    shown >= srcTUs
  ) return false;
  const duration = clip.boundFrameDurationUs ?? 0;
  if (duration > 0 && srcTUs < shown + duration) return false;
  return ring.containsPts(shown);
}

interface ActiveImage {
  layerId: string;
  mediaId: string;
  sprite: ImageOverlaySprite;
  effects: EffectChain;
  /// The `imageDecodeScale` the sprite decodes at; a layer edit that changes
  /// it rebuilds the sprite.
  decodeScale: number;
  /// When the playhead first met this image still loading; null off the
  /// playhead or once it has loaded or failed.
  holdSince: number | null;
}

interface ActiveColor {
  layerId: string;
  sprite: ColorSprite;
  effects: EffectChain;
}

interface ActiveText {
  layerId: string;
  sprite: TextSprite;
  effects: EffectChain;
}

interface ActiveMotif {
  layerId: string;
  motifId: string;
  sprite: MotifSprite;
  effects: EffectChain;
}

interface ActiveRef {
  layerId: string;
  compositionId: string;
  sprite: CompositionRefSprite;
  effects: EffectChain;
}

export interface EffectOpts {
  rootTimeUs?: number;
  previewEffectsEnabled: boolean;
  effectInput?: import('./effects/EffectInputCapture').EffectInputRequest;
}

export class CompositionNode {
  /// What this node stages into. The Compositor's `stage` for the open
  /// composition; a `CompositionRefSprite`'s render source for a Group.
  readonly container: Container;
  readonly path: string;
  readonly depth: number;
  composition: CompositionSummary;
  private summary: ProjectSummary | null;
  private readonly host: CompositionNodeHost;
  private readonly ownsContainer: boolean;
  private width: number;
  private height: number;
  /// Root-time frame: local `t` ↔ root `t + offsetUs`; the window is the
  /// intersection of every enclosing Group's placement (±∞ at the root).
  private offsetUs: number;
  private clock: CompositionClock;
  private windowStartUs: number;
  private windowEndUs: number;
  private clips = new Map<string, ActiveClip>();
  private images = new Map<string, ActiveImage>();
  /// `imageDecodeScaleFor`'s answers, per layer snapshot.
  private readonly imageDecodeScales = new WeakMap<LayerSummary, number>();
  /// In-flight loadFromAsset promises, keyed by layerId. Used by `preloadImages`
  /// so the export Worker can await all image loads before the frame loop.
  private imageLoadPromises = new Map<string, Promise<void>>();
  private colors = new Map<string, ActiveColor>();
  private texts = new Map<string, ActiveText>();
  private activeMotifs = new Map<string, ActiveMotif>();
  /// A repaint at the end of a Motif's or an image's hold: a paused preview
  /// has no tick to present without it.
  private holdWake: ReturnType<typeof setTimeout> | null = null;
  private refs = new Map<string, ActiveRef>();
  /// In-flight no-flash source-swaps, keyed by the clip's real layerId.
  /// Preview-only; empty in export mode (export URLs are fixed per run).
  private swaps = new Map<string, SwapState>();
  /// O(1) layer lookup by id. Rebuilt in `setComposition` whenever the
  /// snapshot changes; read on every tick from `anchor`.
  /// Without this map those would be O(layers) per active clip per tick —
  /// quadratic for long timelines.
  private layerById = new Map<string, LayerSummary>();
  /// layerId → owning track's `enabled`, maintained alongside `layerById`;
  /// feeds the per-frame active-transition selection without re-walking
  /// tracks.
  private trackEnabledByLayer = new Map<string, boolean>();
  /// Two-input transition node (transitions/TransitionNodes.ts) for THIS
  /// composition's transitions, sized to this node. Lazily built on the first
  /// active window so transition-free compositions (and mock-App unit tests)
  /// never touch the renderer for it.
  private transitionNodes: TransitionNodeManager | null = null;
  /// Media ids already warned about a missing conform (once per media,
  /// cleared when the conform shows up).
  /// Depth-cap refusal logged once per node.
  private warnedDepth = false;
  /// Most recent LOCAL composition time this node composited at; the swap
  /// poll reads it to find the visible frame.
  private lastTUs = 0;
  private lastPresentedRootUs: number | null = null;
  private disposed = false;
  private readonly cropFilters = new Map<string, CropFilter>();

  constructor(init: CompositionNodeInit) {
    this.host = init.host;
    this.composition = init.composition;
    this.summary = init.summary;
    this.width = init.width;
    this.height = init.height;
    this.path = init.path;
    this.depth = init.depth;
    this.offsetUs = init.offsetUs;
    this.clock = init.clock ?? ROOT_CLOCK;
    this.windowStartUs = init.windowStartUs;
    this.windowEndUs = init.windowEndUs;
    this.ownsContainer = init.container === undefined;
    this.container = init.container ?? new Container();
    this.setComposition(init.composition, init.summary);
  }

  /// Duration of this node's composition — the playhead's bound when it is
  /// the open one.
  durationUs(): number {
    return this.composition.duration_us;
  }

  /// The pool key for a layer of this instance. The bare layer id at the root
  /// (a flat project's keys are unchanged); path-prefixed inside a Group.
  keyFor(layerId: string): string {
    return instanceKey(this.path, layerId);
  }

  /// Adopt a new snapshot of this composition. Sprites for layers that have
  /// disappeared get evicted; new layers appear on the next sweep if active.
  /// Child nodes follow: a Group layer whose composition still resolves keeps
  /// its node and re-reads it; one whose target changed or vanished is torn
  /// down here and rebuilt lazily by the sweep.
  setComposition(composition: CompositionSummary, summary: ProjectSummary | null): void {
    const ids = new Set(composition.tracks.flatMap(t => t.layers.map(l => l.id)));
    for (const [id, filter] of this.cropFilters) if (!ids.has(id)) { filter.destroy(); this.cropFilters.delete(id); }
    this.composition = composition;
    this.summary = summary;
    this.layerById.clear();
    this.trackEnabledByLayer.clear();
    const livingLayerIds = new Set<string>();
    for (const t of composition.tracks) {
      for (const l of t.layers) {
        livingLayerIds.add(l.id);
        this.layerById.set(l.id, l);
        this.trackEnabledByLayer.set(l.id, t.enabled);
      }
    }
    for (const [layerId, c] of this.clips) {
      if (!livingLayerIds.has(layerId)) this.evictClip(layerId, c);
    }
    for (const [layerId, i] of this.images) {
      if (!livingLayerIds.has(layerId)) this.evictImage(layerId, i);
    }
    for (const [layerId, c] of this.colors) {
      if (!livingLayerIds.has(layerId)) {
        c.sprite.dispose();
        c.effects.dispose();
        this.colors.delete(layerId);
      }
    }
    for (const [layerId, t] of this.texts) {
      if (!livingLayerIds.has(layerId)) {
        t.sprite.dispose();
        t.effects.dispose();
        this.texts.delete(layerId);
      }
    }
    for (const [layerId, t] of this.activeMotifs) {
      if (!livingLayerIds.has(layerId)) {
        t.sprite.dispose();
        t.effects.dispose();
        this.activeMotifs.delete(layerId);
      }
    }
    for (const [layerId, r] of this.refs) {
      const layer = this.layerById.get(layerId);
      const target =
        layer && layer.params.kind === "CompositionRef"
          ? summary?.compositions[layer.params.composition_id]
          : undefined;
      if (!layer || layer.params.kind !== "CompositionRef" || !target || target.id !== r.compositionId) {
        r.sprite.dispose();
        r.effects.dispose();
        this.refs.delete(layerId);
        continue;
      }
      const frame = childFrame(
        layer,
        layer.params.src_in_us,
        this.offsetUs,
        this.windowStartUs,
        this.windowEndUs,
        this.clock,
      );
      r.sprite.node.setPlacement(frame.offsetUs, frame.windowStartUs, frame.windowEndUs, frame.clock);
      r.sprite.setComposition(target, summary);
    }
  }

  /// Re-anchor this instance in root time (its Group layer moved or was
  /// re-trimmed). Children are re-framed by the `setComposition` that follows.
  setPlacement(offsetUs: number, windowStartUs: number, windowEndUs: number, clock: CompositionClock = ROOT_CLOCK): void {
    this.clock = clock;
    this.offsetUs = offsetUs;
    this.windowStartUs = windowStartUs;
    this.windowEndUs = windowEndUs;
  }

  /// Adopt a new composition size. Two things are sized against it and
  /// neither self-corrects: the transition RT pool (it re-sizes only when
  /// told) and every already-built `ImageOverlaySprite` (it bakes
  /// `maxWidth`/`maxHeight` into its animated-image cache key at construction,
  /// and the per-frame image sweep only rebuilds a sprite whose LAYER went
  /// away). Both are handled here.
  setSize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    // Stale-size RTs are destroyed as they come back (see TransitionRtPool).
    this.transitionNodes?.setSize(width, height);
    // Evict image sprites so the next composite re-creates them at the new
    // cap.
    for (const [layerId, i] of this.images) this.evictImage(layerId, i);
  }

  // ============================================================
  // The two sweeps
  // ============================================================

  /// Visual pass at LOCAL time `tUs` (already on the frame grid): rebuild the
  /// container from the layers active at `tUs`, in track order, each staged
  /// through `stageVisual`. Group layers composite their own node into a
  /// texture inside `updateCompositionRef`, before their sprite stages —
  /// so a nested texture is current when the parent's container renders.
  compositeVisual(tUs: number, effectOpts: EffectOpts): void {
    if (this.disposed) return;
    effectOpts = { ...effectOpts, rootTimeUs: effectOpts.rootTimeUs ?? tUs };
    tUs = localAt(this.clock, effectOpts.rootTimeUs!);
    this.lastTUs = tUs;
    // In-flight swaps hear the playhead in the same pass as the clips they
    // replace (the anchor tick drives only `clip.source`), and may complete
    // before anything below reads `clip.source`. Not while scrubbing, which
    // holds decoder targets back the same way `setAnchorTime` does.
    if (this.swaps.size > 0 && !this.host.scrubbing()) {
      for (const layerId of this.swaps.keys()) this.pollSwap(layerId);
    }
    // A retained clip sprite can still hold its TAIL from a previous pass even
    // after the pool reclaimed its decoder. Do not restage those pixels at an
    // earlier target while the new ring refills: the next decoded frame would
    // visibly jump backwards. Check before mutating any part of this scene, so
    // the currently presented composition is held until the cut can be drawn.
    // Forward underruns and source swaps still keep their valid held frame.
    // A Motif with nothing of its own to show holds the scene too, for a
    // bounded time (canPresentClipsAt).
    if (this.host.mode === "preview" && !this.canPresentClipsAt(tUs) && this.container.children.length > 0) {
      this.host.noteLateLayer();
      this.host.noteHeldScene?.(this.lastPresentedRootUs);
      return;
    }
    this.lastPresentedRootUs = effectOpts.rootTimeUs!;
    const tRebuild = stageNow();
    this.container.removeChildren();
    stageAdd(STAGE.SceneRebuild, tRebuild);

    // Two-input transition node: pick this frame's active windows, then let
    // the sweep divert participants through `stageVisual`. beginFrame also
    // runs when the active set is empty but nodes linger, so a just-finished
    // window returns its RTs to the pool that same frame.
    const activeTransitions = selectActiveTransitions(
      this.composition.transitions,
      tUs,
      (id) => this.layerById.get(id),
      (id) => this.trackEnabledByLayer.get(id) ?? false,
    );
    if (activeTransitions.length > 0 || this.transitionNodes?.hasNodes()) {
      (this.transitionNodes ??= new TransitionNodeManager(
        this.host.renderer!,
        this.width,
        this.height,
      )).beginFrame(activeTransitions);
    }

    let z = 0;
    const tSweep = stageNow();
    for (const track of this.composition.tracks) {
      if (!track.enabled) continue;
      for (const layer of track.layers) {
        if (!layer.enabled) continue;
        if (tUs < layer.t_start_us || tUs >= layer.t_end_us) continue;

        const kind = layer.params.kind;
        const tInLayerUs = tUs - layer.t_start_us;
        if (kind === "VideoClip") {
          const clip = this.ensureClip(layer);
          if (!clip) continue;
          this.updateClip(clip, layer, tUs, z++);
          this.stageVisual(clip.sprite, clip.effects, layer, tInLayerUs, effectOpts);
        } else if (kind === "ImageOverlay") {
          const image = this.ensureImage(layer);
          if (!image) continue;
          this.updateImage(image, layer, tUs, z++);
          this.stageVisual(image.sprite, image.effects, layer, tInLayerUs, effectOpts);
        } else if (kind === "Color") {
          const color = this.ensureColor(layer);
          if (!color) continue;
          this.updateColor(color, layer, z++, tInLayerUs);
          this.stageVisual(color.sprite, color.effects, layer, tInLayerUs, effectOpts);
        } else if (kind === "Text") {
          const text = this.ensureText(layer);
          if (!text) continue;
          this.updateText(text, layer, z++, tUs);
          this.stageVisual(text.sprite, text.effects, layer, tInLayerUs, effectOpts);
        } else if (kind === "Motif") {
          const tmpl = this.ensureMotif(layer);
          if (!tmpl) continue;
          this.updateMotif(tmpl, layer, z++, tUs);
          this.stageVisual(tmpl.sprite, tmpl.effects, layer, tInLayerUs, effectOpts);
        } else if (kind === "CompositionRef") {
          const ref = this.ensureCompositionRef(layer);
          if (!ref) continue;
          this.updateCompositionRef(ref, layer, z++, tInLayerUs, effectOpts);
          this.stageVisual(ref.sprite, ref.effects, layer, tInLayerUs, effectOpts);
        }
      }
    }
    stageAdd(STAGE.LayerSweep, tSweep);
    // Bake diverted sides into their RTs + publish progress, after the sweep
    // (so any branch's staging is caught) and before the container renders
    // (so the quad samples THIS frame's pixels).
    this.transitionNodes?.finishFrame();
  }

  private canPresentClipsAt(tUs: number): boolean {
    let ready = true;
    for (const layer of this.layerById.values()) {
      if (!layer.enabled || !this.trackEnabledByLayer.get(layer.id) ||
        tUs < layer.t_start_us || tUs >= layer.t_end_us) {
        // A Motif's or an image's hold counts only while it is on the playhead.
        if (layer.params.kind === "Motif") this.activeMotifs.get(layer.id)?.sprite.leave();
        else if (layer.params.kind === "ImageOverlay") { const image = this.images.get(layer.id); if (image) image.holdSince = null; }
        else if (layer.params.kind === "CompositionRef") this.refs.get(layer.id)?.sprite.node.leavePlayhead();
        continue;
      }
      if (layer.params.kind === "ImageOverlay") {
        // An image draws nothing until its file is read and decoded; on a
        // first visit that is black. Hold the scene for it, as for a Motif.
        const image = this.ensureImage(layer);
        if (!image) continue;
        const until = this.imageHoldDeadline(image);
        if (until !== null) { ready = false; this.wakeAfterHold(until); }
        continue;
      }
      if (layer.params.kind === "CompositionRef") {
        const child = this.ensureCompositionRef(layer)?.sprite.node;
        const localUs = contentAtUs(layer.params, tUs - layer.t_start_us);
        if (child && (localUs < 0 || localUs >= child.durationUs())) child.leavePlayhead();
        else if (child && !child.canPresentClipsAt(localUs)) ready = false;
        continue;
      }
      if (layer.params.kind === "Motif") {
        // Nothing of its own to show draws nothing, and the canvas below is
        // black: hold the scene while its frame comes, up to `previewHoldMs`.
        // `demand` keeps its frames coming while the scene holds and leaves
        // the texture the held scene draws alone; the frame binds when the
        // sweep presents it.
        const motif = this.ensureMotif(layer);
        if (!motif) continue;
        const tInLayerUs = tUs - layer.t_start_us;
        motif.sprite.demand(withTransformOverride(layer.id, resolveMotifView(layer.params, tInLayerUs)),
          tInLayerUs, layer.t_end_us - layer.t_start_us, this.host.playing() && !this.host.scrubbing());
        const until = motif.sprite.holdDeadline();
        if (until !== null) { ready = false; this.wakeAfterHold(until); }
        continue;
      }
      if (layer.params.kind !== "VideoClip") continue;
      const srcTUs = contentAtUs(layer.params, tUs - layer.t_start_us);
      // A first visit has no held texture at all. It needs the same atomic
      // scene handoff as replay; clearing the outgoing scene here paints black.
      // Forward underruns may reuse this clip's already presented pixels.
      const cached = this.clips.get(layer.id);
      if (cached?.boundFrameTargetUs != null && srcTUs >= cached.boundFrameTargetUs) continue;
      const clip = this.ensureClip(layer);
      if (!clip || clip.source.ring.frameAt(srcTUs)) continue;
      if (clip.source.isCapacityBlocked?.()) this.host.noteCapacityBlocked?.();
      // Keep driving every blocked clip, including freshly revived handles
      // that anchor() could not nudge before this visual pass acquired them.
      void clip.source.requestFrameAt(srcTUs);
      ready = false;
    }
    return ready;
  }

  /// Every Motif here and in nested Groups is off the playhead.
  private leavePlayhead(): void {
    for (const m of this.activeMotifs.values()) m.sprite.leave();
    for (const r of this.refs.values()) r.sprite.node.leavePlayhead();
  }

  /// Until when the scene holds for `image`: while its load is in flight and
  /// it has nothing to draw, up to `IMAGE_LOAD_HOLD_MS` after the playhead
  /// first met it. Null: present.
  private imageHoldDeadline(image: ActiveImage, now = performance.now()): number | null {
    if (image.sprite.stageReady || !this.imageLoadPromises.has(image.layerId)) { image.holdSince = null; return null; }
    image.holdSince ??= now;
    const until = image.holdSince + IMAGE_LOAD_HOLD_MS;
    return now < until ? until : null;
  }

  private wakeAfterHold(until: number): void {
    if (this.holdWake) return;
    this.holdWake = setTimeout(() => {
      this.holdWake = null;
      if (!this.disposed) this.host.scheduleRepaint();
    }, Math.max(0, until - performance.now()) + 1);
  }

  /// Nothing to show (the Group's window runs past its composition): an
  /// empty container, and the transition node's RTs back in the pool.
  compositeNothing(): void {
    if (this.disposed) return;
    this.container.removeChildren();
    if (this.transitionNodes?.hasNodes()) this.transitionNodes.beginFrame([]);
  }

  /// Per-frame "filter + addChild" tail for every visual layer kind. Applies
  /// the layer's resolved effect filters, then stages the node once it's ready.
  /// All six visual kinds — Group included — carry an EffectChain; `effects`
  /// stays optional only as a defensive no-op (a chain-less caller would stage
  /// unfiltered).
  private stageVisual(
    sprite: StageableSprite,
    effects: EffectChain | undefined,
    layer: LayerSummary,
    tInLayerUs: number,
    effectOpts: EffectOpts,
  ): void {
    if (effects) {
      const tEffects = stageNow();
      sprite.displayObject.filters = effectsFor(effects, layer, tInLayerUs, effectOpts);
      stageAdd(STAGE.Effects, tEffects);
    }
    if (layer.params.kind === 'VideoClip') {
      const draft = this.host.mode === 'preview' ? cropPreview(layer.id) : undefined;
      const crop = draft === undefined ? layer.params.crop : draft;
      if (crop && sprite.stageReady) {
        let filter = this.cropFilters.get(layer.id);
        if (!filter) { filter = new CropFilter(sprite.displayObject as Sprite); this.cropFilters.set(layer.id, filter); }
        sprite.displayObject.filters = [...(sprite.displayObject.filters ?? []), filter.sync(sprite.displayObject as Sprite, crop)];
      } else {
        this.cropFilters.get(layer.id)?.destroy();
        this.cropFilters.delete(layer.id);
      }
    }
    // Transition divert: a participant's finished node — transform, opacity,
    // and filters exactly as the normal path would stage them — goes into its
    // side's offscreen container (baked to an RT in `finishFrame`) instead of
    // the stage; the two-input quad stands in at the FIRST participant's
    // stage position. See transitions/TransitionNodes.ts.
    const side = this.transitionNodes?.sideFor(layer.id);
    if (side) {
      if (sprite.stageReady) side.addChild(sprite.displayObject);
      const quad = this.transitionNodes!.takeQuadToStage(layer.id);
      if (quad) this.container.addChild(quad);
      return;
    }
    // Skip not-yet-ready sprites. Sprite-backed kinds report stageReady false
    // while their texture is still the EMPTY placeholder — PixiJS v8's batched
    // renderer crashes on that placeholder in some Chromium configs. Once the
    // first frame lands, the texture swaps and the sprite stages.
    if (sprite.stageReady) {
      this.container.addChild(sprite.displayObject);
    }
  }

  // ============================================================
  // Tick-side queries the Compositor forwards
  // ============================================================

  /// Point every active decode session at the source time LOCAL `tUs` maps to,
  /// recursing into Group layers under the playhead.
  anchor(tUs: number): void {
    for (const c of this.clips.values()) {
      const layer = this.layerById.get(c.layerId);
      if (!layer || layer.params.kind !== "VideoClip") continue;
      // Mirror compositeVisual's window check. `this.clips` retains every
      // clip that's ever been active (pruned only in `setComposition` on layer
      // delete); without this filter every accumulated entry would fire
      // `requestFrameAt` each tick for time-regions the user isn't viewing,
      // churning the decoder + ring.
      if (tUs < layer.t_start_us || tUs >= layer.t_end_us) continue;
      // Stale handle (pool reclaimed during idle): skip this tick.
      // The next `compositeVisual` runs immediately after this and its
      // `ensureClip` swaps in a fresh source; the tick after that
      // will see the revived handle here.
      if (c.source.disposed) continue;
      const layerLocalUs = tUs - layer.t_start_us;
      const srcTUs = contentAtUs(layer.params, layerLocalUs);
      void c.source.requestFrameAt(srcTUs);
    }
    for (const ref of this.refs.values()) {
      const layer = this.layerById.get(ref.layerId);
      if (!layer || layer.params.kind !== "CompositionRef") continue;
      if (tUs < layer.t_start_us || tUs >= layer.t_end_us) continue;
      ref.sprite.node.anchor(contentAtUs(layer.params, tUs - layer.t_start_us));
    }
  }

  /// Every live (non-disposed) clip below this node, this node's first.
  forEachClip(f: (clip: { layerId: string; mediaId: string; source: DecodeSession }) => void): void {
    for (const c of this.clips.values()) {
      if (c.source.disposed) continue;
      f(c);
    }
    for (const ref of this.refs.values()) ref.sprite.node.forEachClip(f);
  }

  /// PerfHUD rows for every live clip below this node.
  clipPerfRows(out: ClipPerfRow[]): void {
    this.forEachClip((c) => {
      const ring = c.source.ring;
      out.push({
        layerId: c.layerId,
        mediaId: c.mediaId,
        decodeQueueSize: c.source.decodeQueueSize?.() ?? 0,
        ringSize: ring.size(),
        ringFirstPtsUs: ring.firstPtsUs(),
        ringLastPtsUs: ring.lastPtsUs(),
        decodedFrameCount: c.source.decodedFrameCount?.() ?? 0,
        sourceKind: sourceKindOf(c.source),
        downgraded: c.source.isDowngraded?.() ?? false,
        handoff: c.source.handoffTimings?.() ?? null,
        lookaheadFull: c.source.isLookaheadFull?.() ?? false,
        ringFate: ring.fate ?? null,
        conversionBacklog: c.source.conversionBacklog?.() ?? null,
      });
    });
  }

  /// Transition node + RT-pool accounting for this node's own manager; null
  /// until its first active window.
  transitionStats(): ReturnType<TransitionNodeManager["stats"]> | null {
    return this.transitionNodes?.stats() ?? null;
  }

  motifPerfRows(out: MotifPerfRow[]): void {
    for (const { sprite } of this.activeMotifs.values()) {
      if (sprite.displayObject.parent) out.push({ instanceKey: this.keyFor(sprite.layerId),
        layerId: sprite.layerId, motifId: sprite.motifId, ...sprite.playbackSnapshot() });
    }
    for (const ref of this.refs.values()) {
      if (ref.sprite.displayObject.parent) ref.sprite.node.motifPerfRows(out);
    }
  }

  swapsInFlight(): number {
    let n = this.swaps.size;
    for (const ref of this.refs.values()) n += ref.sprite.node.swapsInFlight();
    return n;
  }

  /// The untransformed content size of a live layer of THIS composition, in
  /// composition pixels — what the on-canvas gizmo builds its box from. Null
  /// when the layer has no staged sprite yet (off-playhead, or still decoding
  /// its first frame).
  ///
  /// Per-kind source, and why it is not one uniform `getBounds()` call: a
  /// VideoClip's scale is source-corrected (`media/texture`, so proxies preview
  /// at original size), which makes the MEDIA dimensions its natural size;
  /// Image/Motif scale their decoded raster directly; Text has no intrinsic
  /// size at all, so `TextSprite.naturalSize` answers with its layout box when
  /// one is set and the measured glyph bounds otherwise — the sprite owns that
  /// choice so the rectangle drawn is the rectangle being dragged; a Group is
  /// its composition's frame. `getBounds()` would also fold in filter padding
  /// and draw an oversized box on a blurred layer.
  naturalSizeOf(layerId: string): { w: number; h: number } | null {
    const clip = this.clips.get(layerId);
    if (clip) {
      const media = this.host.mediaById(clip.mediaId);
      if (media?.width && media.height) return { w: media.width, h: media.height };
      return textureSize(clip.sprite.sprite.texture);
    }
    const image = this.images.get(layerId);
    if (image) return textureSize(image.sprite.sprite.texture);
    const motif = this.activeMotifs.get(layerId);
    if (motif) return textureSize(motif.sprite.sprite.texture);
    const text = this.texts.get(layerId);
    if (text) return text.sprite.naturalSize();
    const ref = this.refs.get(layerId);
    if (ref) return ref.sprite.naturalSize();
    return null;
  }

  /// What the staged Text sprite did with its font size (`GizmoProbe.textFitOf`).
  /// Null for every other kind and for a Text layer not currently staged — the
  /// shrink factor is derived per-render and there is nothing to report about a
  /// layer that has not rendered.
  textFitOf(layerId: string): TextFit | null {
    return this.texts.get(layerId)?.sprite.fit() ?? null;
  }

  /// E2E-only (preview-sw conformance): snapshot the decode source + bound
  /// sprite of the active VideoClip named by `layerId` (or the first live
  /// clip when omitted), searching Group layers' nodes after this one's.
  /// Returns null when no matching clip is active. Read-only — never mutates
  /// node state.
  activeClipProbe(layerId?: string): ActiveClipProbe | null {
    let clip: ActiveClip | undefined;
    if (layerId != null) {
      clip = this.clips.get(layerId);
    } else {
      for (const c of this.clips.values()) {
        if (!c.source.disposed) {
          clip = c;
          break;
        }
      }
    }
    if (!clip) {
      for (const ref of this.refs.values()) {
        const hit = ref.sprite.node.activeClipProbe(layerId);
        if (hit) return hit;
      }
      return null;
    }
    const s = clip.source;
    const sourceKind = sourceKindOf(s);
    const tex = clip.sprite.sprite.texture;
    const isEmpty = tex === Texture.EMPTY;
    return {
      layerId: clip.layerId,
      mediaId: clip.mediaId,
      sourceKind,
      isSoftware: sourceKind === "sw",
      sourceDisposed: s.disposed,
      ringSize: s.ring.size(),
      ringFirstPtsUs: s.ring.firstPtsUs(),
      ringLastPtsUs: s.ring.lastPtsUs(),
      ringFate: s.ring.fate ?? null,
      spriteBound: !isEmpty,
      spriteStaged: clip.sprite.displayObject.parent !== null,
      spriteWidth: isEmpty ? 0 : tex.orig.width,
      spriteHeight: isEmpty ? 0 : tex.orig.height,
      boundFramePtsUs: clip.boundFramePtsUs,
      boundFrameDurationUs: clip.boundFrameDurationUs,
      boundFrameSourceKey: clip.boundFrameSourceKey,
      boundFrameKind: clip.boundFrameKind,
      hwLane: s instanceof FfmpegSource ? s.currentHwLane() : null,
      hwDiagnostic: s instanceof FfmpegSource ? s.hardwareEvidence().diagnostic : null,
      hwFallbackCount: s instanceof FfmpegSource ? s.hardwareEvidence().fallbackCount : 0,
      builtFromKey: clip.builtFromKey,
      swapTargetKey: this.swaps.get(clip.layerId)?.key ?? null,
    };
  }

  /// Refresh every live Motif sprite below this node against the current
  /// runtime catalog. No sprite is recreated (refreshMotif keeps the last
  /// bitmap until the fresh capture lands).
  refreshMotifs(): void {
    for (const { sprite } of this.activeMotifs.values()) sprite.refreshMotif();
    for (const ref of this.refs.values()) ref.sprite.node.refreshMotifs();
  }

  invalidateMotifPlayback(): void {
    for (const { sprite } of this.activeMotifs.values()) sprite.invalidatePlayback();
    for (const ref of this.refs.values()) ref.sprite.node.invalidateMotifPlayback();
  }

  /// Start reading an image ahead of the playhead (preview), so its first
  /// visit draws it instead of holding for it. `path` as for `prewarmClip`.
  prewarmImage(layer: LayerSummary, path = ""): void {
    if (path) {
      const slash = path.indexOf("/");
      const refLayer = this.layerById.get(path.slice(0, slash));
      if (refLayer) this.ensureCompositionRef(refLayer)?.sprite.node.prewarmImage(layer, path.slice(slash + 1));
      return;
    }
    this.ensureImage(layer);
  }

  /// Open the boundary clip's decode session ahead of the playhead (preview).
  /// Returns null when the clip cannot be built or its handle is stale.
  prewarmClip(layer: LayerSummary, path = ""): DecodeSession | null {
    if (path) {
      const slash = path.indexOf("/");
      const refLayer = this.layerById.get(path.slice(0, slash));
      if (!refLayer) return null;
      return this.ensureCompositionRef(refLayer)?.sprite.node.prewarmClip(layer, path.slice(slash + 1)) ?? null;
    }
    const clip = this.ensureClip(layer);
    if (!clip || clip.source.disposed) return null;
    return clip.source;
  }

  // ============================================================
  // Lifecycle
  // ============================================================

  /// Drop every decode-holding resource below this node — sessions, mixers,
  /// swaps, transition RTs — keeping the sprite maps' other kinds. The next
  /// sweep re-acquires through the normal `ensureClip` path. The pool itself
  /// is the Compositor's to dispose.
  suspend(): void {
    for (const { sprite } of this.activeMotifs.values()) sprite.invalidatePlayback();
    for (const c of this.clips.values()) {
      c.sprite.dispose();
      c.effects.dispose();
    }
    this.clips.clear();
    this.container.removeChildren();
    this.cancelAllSwaps();
    this.transitionNodes?.reset();
    for (const ref of this.refs.values()) ref.sprite.node.suspend();
  }

  /// Release every sprite, mixer, session and child node. The container is
  /// destroyed only when this node created it — a lent one (the Compositor's
  /// stage) is emptied and handed back.
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const f of this.cropFilters.values()) f.destroy();
    this.cropFilters.clear();
    for (const [layerId, c] of this.clips) this.evictClip(layerId, c);
    this.clips.clear();
    for (const i of this.images.values()) { i.sprite.dispose(); i.effects.dispose(); }
    this.images.clear();
    this.imageLoadPromises.clear();
    for (const c of this.colors.values()) { c.sprite.dispose(); c.effects.dispose(); }
    this.colors.clear();
    for (const t of this.texts.values()) { t.sprite.dispose(); t.effects.dispose(); }
    this.texts.clear();
    for (const t of this.activeMotifs.values()) { t.sprite.dispose(); t.effects.dispose(); }
    this.activeMotifs.clear();
    if (this.holdWake) clearTimeout(this.holdWake);
    this.holdWake = null;
    for (const r of this.refs.values()) { r.sprite.dispose(); r.effects.dispose(); }
    this.refs.clear();
    this.cancelAllSwaps();
    this.transitionNodes?.dispose();
    this.transitionNodes = null;
    try {
      this.container.removeChildren();
      if (this.ownsContainer) this.container.destroy({ children: true });
    } catch {
      // Renderer may already be gone; ignore.
    }
  }

  /// Tear down one clip and release its decode session, not just its sprite.
  /// Without the release the pool holds the handle — and on the ffmpeg
  /// hardware lane its GPU session — until the idle sweep notices seconds
  /// later, so a clip resolving in that window is measured against layers the
  /// user already deleted and can lose a session/area reservation to a ghost.
  /// That loss is permanent: the lane is picked once per source
  /// (docs/preview.md). It costs the idle sweep's undo grace, which is the
  /// better trade — a warm re-decode is a second, a phantom downgrade lasts
  /// the session.
  /// LANDMINE: release BOTH pool keys. `abandonSwap` covers a swap still in
  /// flight, but a COMPLETED one left `clip.source` under `${key}#swap` with
  /// the base key already released, so asking only for `key` would leak the
  /// handle that is actually decoding. `release` no-ops on a miss, so asking
  /// for both is safe in either state.
  private evictClip(layerId: string, c: ActiveClip): void {
    this.abandonSwap(layerId);
    this.host.releaseIngest(c.key);
    this.host.pool.release(c.key);
    this.host.pool.release(swapKeys(c.key, c.mediaId).swapLayerId);
    c.sprite.dispose();
    c.effects.dispose();
    this.clips.delete(layerId);
  }

  // ============================================================
  // VideoClip
  // ============================================================

  private ensureClip(layer: LayerSummary): ActiveClip | null {
    if (layer.params.kind !== "VideoClip") return null;
    const host = this.host;
    const key = this.keyFor(layer.id);
    let existing = this.clips.get(layer.id);
    // A repoint (`update_layer_params { media_id }`) keeps the layer id: what
    // was built for the old item, colour and start included, goes with it.
    if (existing && existing.mediaId !== layer.params.media_id) {
      this.evictClip(layer.id, existing);
      existing = undefined;
    }
    // The cached `source` may be a disposed handle — the pool's idle sweep
    // reclaims any clip the playhead isn't feeding (see `SourceDecoderPool`).
    // Fall through and re-acquire when it is.
    if (existing && !existing.source.disposed) {
      // No-flash re-resolution: when the resolver's IDENTITY for this media
      // changes (a proxy landed, the engine flipped, or a runtime ffmpeg
      // failure), begin an overlap-swap; keep returning the existing clip so
      // the current frame stays on screen until the new handle holds the
      // visible frame (key semantics: `ResolvedRendererSource`). Only a fully
      // resolved ("ok") result is swap-worthy; a still-"pending" re-resolve
      // leaves the existing clip alone.
      if (host.mode === "preview") {
        const rs = host.resolveSource(layer.params.media_id);
        if (rs?.status === "unsupported") {
          // The resolved engine flipped to one that CANNOT decode this original
          // (e.g. decode_engine → Lite/webcodecs on a ProRes clip already built
          // under ffmpeg, once the sticky WebCodecs-unusable mark lands). Tear
          // the stale clip down and record the media so the Compositor fires
          // `onUnsupported` and the UnsupportedClipCard surfaces — otherwise the
          // clip would sit on screen forever with no card. Mirrors the fresh-
          // acquire unsupported path (and the teardown in `setComposition`).
          this.evictClip(layer.id, existing);
          host.noteUnsupported(layer.params.media_id);
          return null;
        }
        if (rs?.status === "ok" && rs.key !== null && rs.key !== existing.builtFromKey) {
          this.beginSwap(existing, layer, rs);
        }
      }
      return existing;
    }
    const mediaId = layer.params.media_id;
    // Preview resolves the decode engine once here (ffmpeg vs webcodecs ×
    // original vs proxy); export keeps its single proxy path, wrapped by
    // `rsFromExportProxy` in the same shape so this acquire path is shared.
    const rs =
      host.mode === "preview"
        ? host.resolveSource(mediaId)
        : rsFromExportProxy(host.proxyAssetUrl(mediaId));
    if (!rs) {
      // eslint-disable-next-line no-console
      console.warn(`[weftcut/pixi] no decode source for media ${mediaId} (clip ${key})`);
      return null;
    }
    if (rs.status === "unsupported") {
      // No engine can decode this media — record it and skip the clip. Only
      // ADD here; reset + fire are the Compositor's job (see its
      // `unsupportedMedia`). Export never wires `onUnsupported`, so the add
      // is inert there.
      host.noteUnsupported(mediaId);
      return null;
    }
    if (rs.status !== "ok" || rs.target === null) {
      // Pending: proxy still building, or webcodecs decodability untested.
      // The next resolution (probe settling / proxy landing) will retry.
      return null;
    }
    // Color applies to ANY decode target for this media — a proxy
    // preserves the source's colorimetry (see `CompositorInit.sourceColor`).
    const sourceColor = host.sourceColor(mediaId);
    if (!sourceColor) {
      // eslint-disable-next-line no-console
      console.warn(`[weftcut/pixi] no colour for media ${mediaId} (clip ${key})`);
      return null;
    }
    const m = host.mediaById(mediaId);
    const sourceStartPtsUs = m?.video_start_pts_us ?? m?.start_pts_us ?? null;
    // Swap/revival identity (engine + source + decode target). Non-null: the
    // guard above returned unless status is "ok" with a non-null target, and
    // the resolver only nulls `key` when `target` is null.
    const builtFromKey = rs.key!;
    // Export pool keying: must match the Worker's per-(media, phase) grouping
    // so this sprite reads the ring the Worker is filling. The Worker keys
    // off the walk's ROOT-time placement (compositionWalk.ts), so a clip
    // inside a Group is placed the same way here. Preview keys by the
    // instance key and ignores handleKey.
    const placed = placeLayer(layer, this.offsetUs, this.windowStartUs, this.windowEndUs, this.clock);
    const source = host.pool.acquire({
      layerId: key,
      mediaId,
      ...(host.mode === "export"
        ? {
            handleKey: exportHandleKey(
              mediaId,
              contentAtUs(layer.params, placed.headUs),
              placed.tStartUs,
              layerRateNumber(layer.params) * approximateTime(this.clock.rate),
            ),
          }
        : {}),
      sourceColor,
      sourceStartPtsUs,
      engine: rs.engine,
      // WebCodecs decodes this URL; ffmpeg ignores it and decodes
      // `sourcePath` directly (spread below).
      proxyAssetUrl: rs.engine === "webcodecs" ? rs.target! : "",
      ...(rs.engine === "ffmpeg"
        ? {
            sourcePath: rs.target!,
            codec: m?.codec ?? null,
            pixFmt: m?.pix_fmt ?? null,
            width: m?.width ?? null,
            height: m?.height ?? null,
            // Always true here: the resolver only returns engine "ffmpeg" +
            // status "ok" when the ffmpeg component is loaded (see
            // `resolveDecodeEngine`'s "ffmpeg" and "auto" branches).
            componentAvailable: true,
          }
        : {}),
    });
    // Subscribe to the first-frame notification BEFORE kicking off
    // ensureReady so we don't miss the synchronous-fire case if the
    // source happened to be pre-warmed by another clip referencing
    // the same media.
    source.onFirstFrame(() => {
      host.scheduleRepaint();
    });
    // Sticky runtime failure: an ffmpeg-engine handle that dies at runtime
    // (GPU decode error, device loss, session crash, budget-rejected open)
    // fires `onFatalError`. Mark the engine unusable for this media (sticky
    // this session — `isFfmpegUnusable`) and repaint: the next `ensureClip`
    // re-resolves, so "auto" falls through to webcodecs and a pinned "ffmpeg"
    // resolves "unsupported". Either way the key changes and the no-flash
    // swap rebuilds onto the new source. WebCodecs' `SourceHandle` has no
    // `onFatalError` (it downgrades to software internally) — no-op there.
    if (source.onFatalError) {
      source.onFatalError((reason) => {
        markFfmpegUnusable(mediaId, reason);
        host.scheduleRepaint();
      });
    }
    // Kick off the async ensureReady. After it resolves, the next
    // anchor tick (or first decoded frame's onFirstFrame callback) will paint.
    void source.ensureReady().catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.error(`[weftcut/pixi] ensureReady ${mediaId} failed`, e);
    });
    if (existing) {
      // Revival path: keep the sprite (the bound texture from the
      // last paint is still visible on the canvas, so the user sees
      // a held frame rather than a flash to EMPTY while the new
      // decoder warms up), just swap in the fresh source.
      existing.source = source;
      existing.sourcePoolKey = key;
      existing.builtFromKey = builtFromKey;
      existing.loggedNull = false;
      return existing;
    }
    const sprite = new VideoClipSprite({ layerId: key, mediaId });
    const clip: ActiveClip = {
      layerId: layer.id,
      key,
      mediaId,
      sourcePoolKey: key,
      source,
      sprite,
      effects: new EffectChain(),
      builtFromKey,
      boundFrameTargetUs: null,
      boundFramePtsUs: null,
      boundFrameDurationUs: null,
      boundFrameFinal: false,
      boundFrameSourceKey: null,
      boundFrameKind: null,
      loggedNull: false,
    };
    this.clips.set(layer.id, clip);
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] clip ${key} → media ${mediaId} attached`);
    return clip;
  }

  /// Begin a no-flash overlap-swap of `clip` to a second handle decoding the
  /// freshly-resolved source `rs`. The original stays referenced by
  /// `clip.source` (so the preview never blanks) until `pollSwap` confirms the
  /// new handle's ring holds the frame for the playhead (`swapHoldsFrameFor`),
  /// at which point `completeSwap` repoints atomically. `rs` may resolve to
  /// either engine — an ffmpeg `sourcePath` or a WebCodecs URL — so a runtime
  /// ffmpeg failure (`markFfmpegUnusable`) rides this same path.
  private beginSwap(clip: ActiveClip, layer: LayerSummary, rs: ResolvedRendererSource): void {
    if (layer.params.kind !== "VideoClip") return;
    if (!rs.key) return;
    const inflight = this.swaps.get(clip.layerId);
    if (inflight) {
      // Already swapping to this identity → leave it. Otherwise the target
      // changed (or the handle died) → abandon and restart toward `rs`.
      if (!inflight.handle.disposed && inflight.key === rs.key) return;
      this.abandonSwap(clip.layerId);
    }
    const { swapLayerId, swapMediaId } = nextSwapKeys(
      clip.key, clip.mediaId, clip.sourcePoolKey, rs.key,
    );
    // Resolve color/start/codec facts against the REAL media (`clip.mediaId`)
    // even though the handle is acquired under the synthetic `swapMediaId`
    // (a proxy preserves source color — `CompositorInit.sourceColor`).
    const sourceColor = this.host.sourceColor(clip.mediaId);
    if (!sourceColor) return;
    const m = this.host.mediaById(clip.mediaId);
    const sourceStartPtsUs = m?.video_start_pts_us ?? m?.start_pts_us ?? null;
    const handle = this.host.pool.acquire({
      layerId: swapLayerId,
      mediaId: swapMediaId,
      hardwareEvidenceIdentity: { layerId: clip.key, mediaId: clip.mediaId },
      sourceColor,
      sourceStartPtsUs,
      engine: rs.engine,
      proxyAssetUrl: rs.engine === "webcodecs" ? rs.target! : "",
      ...(rs.engine === "ffmpeg"
        ? {
            sourcePath: rs.target!,
            codec: m?.codec ?? null,
            pixFmt: m?.pix_fmt ?? null,
            width: m?.width ?? null,
            height: m?.height ?? null,
            componentAvailable: true,
          }
        : {}),
    });
    const state: SwapState = { handle, swapLayerId, key: rs.key, timer: null, deadline: null };
    this.swaps.set(clip.layerId, state);
    // `onFirstFrame` is one-shot and usually fires on the GOP key (before the
    // target frame), so it can't carry the swap to completion alone. Drive it
    // with a bounded poll that also keeps the swap handle warm against the
    // idle sweeper; a deadline abandons a swap that never produces the frame.
    const poll = () => {
      if (this.swaps.get(clip.layerId) === state) this.pollSwap(clip.layerId);
    };
    state.timer = setInterval(poll, 120);
    state.deadline = setTimeout(() => this.abandonSwap(clip.layerId), 8000);
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] begin source-swap ${clip.key} → ${rs.key}`);
    // A warm source can notify synchronously. Install timers first so that
    // completing inside onFirstFrame clears them rather than leaking a poll.
    handle.onFirstFrame(poll);
    void handle.ensureReady().catch(() => {
      if (this.swaps.get(clip.layerId) === state) this.abandonSwap(clip.layerId);
    });
    // Ask for the playhead now, so the new source opens decoding toward it.
    poll();
  }

  /// Poll an in-flight swap: nudge the new handle toward the current frame and
  /// complete once it holds the frame for it. No-op once the swap is gone.
  /// Runs on the swap's timer, its first frame, and every composite while it
  /// is in flight.
  private pollSwap(layerId: string): void {
    const state = this.swaps.get(layerId);
    if (!state) return;
    const clip = this.clips.get(layerId);
    const layer = this.layerById.get(layerId);
    if (!clip || !layer || layer.params.kind !== "VideoClip" || state.handle.disposed) {
      this.abandonSwap(layerId);
      return;
    }
    // The time `updateClip` draws this clip at: the last composite's local
    // time, as is. `swapHoldsFrameFor` compares against the bound target, so
    // this must not be re-snapped (the root's grid is not a nested node's).
    const tUs = this.lastTUs;
    // Playhead off this clip → can't prove the proxy has the visible frame
    // yet; keep the original and retry on a later tick.
    if (tUs < layer.t_start_us || tUs >= layer.t_end_us) return;
    const srcTUs = contentAtUs(layer.params, tUs - layer.t_start_us);
    void state.handle.requestFrameAt(srcTUs);
    if (swapHoldsFrameFor(clip, state.handle.ring, srcTUs)) this.completeSwap(layerId, clip, state);
  }

  /// Atomically repoint `clip.source` to the swap handle (whose ring holds the
  /// frame for the playhead) and release the original.
  private completeSwap(layerId: string, clip: ActiveClip, state: SwapState): void {
    const old = clip.source;
    const oldPoolKey = clip.sourcePoolKey;
    clip.source = state.handle;
    clip.sourcePoolKey = state.swapLayerId;
    clip.builtFromKey = state.key;
    this.clearSwapTimers(state);
    this.swaps.delete(layerId);
    // Release the slot that held the old source. Releasing only the initial
    // key leaks completed swaps and lets the next acquire reuse the wrong
    // engine/URL while labelling its frames with the new resolver identity.
    if (!old.disposed) this.host.pool.release(oldPoolKey);
    this.host.scheduleRepaint();
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] completed source-swap ${clip.key} → ${state.key}`);
  }

  /// Tear down an in-flight swap without repointing: clear its timers and
  /// release the synthetic swap handle. The clip keeps its original source.
  private abandonSwap(layerId: string): void {
    const state = this.swaps.get(layerId);
    if (!state) return;
    this.clearSwapTimers(state);
    this.swaps.delete(layerId);
    this.host.pool.release(state.swapLayerId);
  }

  private clearSwapTimers(state: SwapState): void {
    if (state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.deadline !== null) {
      clearTimeout(state.deadline);
      state.deadline = null;
    }
  }

  /// Clear every in-flight swap's timers and forget them. Used by
  /// suspend/dispose, where the pool is disposed wholesale so the synthetic
  /// handles don't need a per-key release.
  private cancelAllSwaps(): void {
    for (const s of this.swaps.values()) this.clearSwapTimers(s);
    this.swaps.clear();
  }

  private updateClip(clip: ActiveClip, layer: LayerSummary, tUs: number, z: number): void {
    if (layer.params.kind !== "VideoClip") return;

    const layerLocalUs = tUs - layer.t_start_us;
    // Per-frame keyframe resolution: AnimTrack views -> scalars at the
    // layer-local time. Identical in preview and the export Worker.
    const params = withTransformOverride(
      layer.id,
      resolveVideoClipView(layer.params, layerLocalUs),
    );
    const srcTUs = contentAtUs(params, layerLocalUs);

    const media = this.host.mediaById(params.media_id);

    // Upload the current frame BEFORE adjusting transforms so the
    // sprite's natural size reflects the real texture dimensions.
    const tRing = stageNow();
    const selected = clip.source.ring.selectFrame(srcTUs);
    stageAdd(STAGE.RingLookup, tRing);
    const frame = selected?.frame ?? null;
    if (!frame && clip.source.isCapacityBlocked?.()) this.host.noteCapacityBlocked?.();

    // Underrun accounting: while the master clock runs, a stale or
    // missing frame here is a dropped frame the free-running playhead
    // glossed over. Swap-in-flight clips are exempt — the no-flash
    // source swap deliberately holds the old pixels while the new
    // source's ring fills (see `SwapState`).
    if (
      this.host.mode === "preview" &&
      this.host.playing() &&
      !this.host.scrubbing() &&
      !this.swaps.has(clip.layerId)
    ) {
      const verdict = judgeFrameSelection({
        selectedPtsUs: selected?.ptsUs ?? null,
        selectedDurationUs: selected?.durationUs ?? 0,
        selectedIsLast: selected?.final === true,
        srcTUs,
      });
      if (verdict === "late") this.host.noteLateLayer();
    }
    if (this.host.mode === "preview" && this.host.playing() && !this.host.scrubbing()) {
      const pts = selected?.ptsUs ?? clip.boundFramePtsUs;
      const duration = selected?.durationUs ?? clip.boundFrameDurationUs;
      const isLast = selected ? selected.final === true : clip.boundFrameFinal;
      const groupRate = approximateTime(this.clock.rate);
      const sourceRate = groupRate * layerRateNumber(params);
      const rootUs = approximateTime(this.clock.origin) + tUs / groupRate;
      const startUs = pts === null ? null : rootUs + (pts - srcTUs) / sourceRate;
      // Unknown durations and the stream's last frame have no reliable expiry;
      // keep them explicit instead of manufacturing a zero-lag sample. The
      // last frame is the producer's report, not the media's duration: a file
      // whose audio outlasts its video is longer than its last frame.
      const endUs = startUs === null || !duration || isLast
        ? null : startUs + duration / sourceRate;
      this.host.noteFrameTiming?.(startUs, endUs);
    }
    if (frame && selected) {
      if (isTenBitFrame(frame)) {
        const tTenBit = stageNow();
        const texture = this.host.ensureTenBitIngest().textureFor(clip.key, frame);
        stageAdd(STAGE.TenBitIngest, tTenBit);
        clip.sprite.bindExternalTexture(texture);
        clip.boundFrameKind = "p10";
      } else if (isNativeNv12Frame(frame)) {
        // Native 8-bit CPU-plane frames (export relay AND the SW preview
        // lane) convert in OUR shader — Chromium's software conversion of
        // buffer-defined NV12 VideoFrames applies BT.601 regardless of the
        // stamped colorSpace (see nv12Frame.ts).
        const tNv12 = stageNow();
        const texture = this.host.ensureNv12Ingest().textureFor(clip.key, frame);
        stageAdd(STAGE.Nv12Ingest, tNv12);
        clip.sprite.bindExternalTexture(texture);
        clip.boundFrameKind = "nv12";
      } else {
        const tUpload = stageNow();
        clip.sprite.updateFrame(frame);
        stageAdd(STAGE.BitmapUpload, tUpload);
        clip.boundFrameKind = "browser";
      }
      clip.boundFramePtsUs = selected.ptsUs;
      clip.boundFrameTargetUs = srcTUs;
      clip.boundFrameDurationUs = selected.durationUs;
      clip.boundFrameFinal = selected.final === true;
      clip.boundFrameSourceKey = clip.builtFromKey;
      if (this.host.mode === 'preview') this.host.noteImportFrame?.(clip.mediaId, clip.builtFromKey.split(':', 1)[0] ?? 'unknown');
    } else {
      // Diagnostic: log when `selectFrame` returns null (painter holds
      // previous frame). Throttled to "only when this clip's state
      // transitions from has-frame to null" to avoid spamming during
      // a long null window.
      if (clip.sprite.sprite.texture !== Texture.EMPTY && !clip.loggedNull) {
        clip.loggedNull = true;
        // eslint-disable-next-line no-console
        console.log(
          `[weftcut/pixi] frameAt(${srcTUs}) → null for ${clip.key} ` +
            `(ringFirst=${clip.source.ring.firstPtsUs()} ` +
            `ringLast=${clip.source.ring.lastPtsUs()})`,
        );
      }
    }
    if (frame) clip.loggedNull = false;

    // Keep transform semantics tied to the original media dimensions, not
    // the currently decoded proxy dimensions. Quick proxies may be 540p and
    // full proxies are capped at 1080p; both should preview at the same size
    // as the source would. Avoid Pixi's width/height setters because they
    // derive scale from `Texture.EMPTY` before the first frame lands.
    const tex = clip.sprite.sprite.texture;
    const textureW = tex === Texture.EMPTY ? null : tex.orig.width;
    const textureH = tex === Texture.EMPTY ? null : tex.orig.height;
    const sourceScaleX =
      media?.width && textureW && textureW > 0 ? media.width / textureW : 1;
    const sourceScaleY =
      media?.height && textureH && textureH > 0 ? media.height / textureH : 1;
    const effScaleX = params.scale_x * sourceScaleX;
    const effScaleY = params.scale_y * sourceScaleY;
    clip.sprite.sprite.scale.set(
      effScaleX * (params.flip_h ? -1 : 1),
      effScaleY * (params.flip_v ? -1 : 1),
    );
    // Position is the anchor in composition pixels. The pivot uses decoded
    // texture dimensions; source-corrected scale keeps proxy geometry identical.
    const pivot = anchorPivot({
      x: params.x,
      y: params.y,
      anchorX: params.anchor_x,
      anchorY: params.anchor_y,
      texW: textureW,
      texH: textureH,
    });
    clip.sprite.sprite.pivot.set(pivot.pivotX, pivot.pivotY);
    clip.sprite.sprite.position.set(pivot.posX, pivot.posY);
    clip.sprite.sprite.angle = params.rotation_deg;
    clip.sprite.sprite.alpha = params.opacity
      * fadeMul(layerLocalUs, layer.t_end_us - layer.t_start_us, params.fade_in_us, params.fade_out_us);
    clip.sprite.sprite.zIndex = z;
  }

  // ============================================================
  // ImageOverlay
  // ============================================================

  /// The sprite goes with its load reservation: delete + undo restores the same
  /// layer id, and a reservation left behind is exactly the stale completion
  /// ensureImage's identity check defends against.
  private evictImage(layerId: string, image: ActiveImage): void {
    image.sprite.dispose();
    image.effects.dispose();
    this.images.delete(layerId);
    this.imageLoadPromises.delete(layerId);
  }

  private ensureImage(layer: LayerSummary): ActiveImage | null {
    if (layer.params.kind !== "ImageOverlay") return null;
    const mediaId = layer.params.media_id;
    const decodeScale = this.imageDecodeScaleFor(layer, layer.params);
    const existing = this.images.get(layer.id);
    if (existing?.mediaId === mediaId && existing.decodeScale === decodeScale) return existing;
    // A repoint keeps the layer id; the old item's sprite and its load go, and
    // so does a bitmap decoded for another size.
    if (existing) this.evictImage(layer.id, existing);
    const url = this.host.originalAssetUrl(mediaId);
    if (!url) {
      // eslint-disable-next-line no-console
      console.warn(
        `[weftcut/pixi] no asset URL for media ${mediaId} (image ${layer.id})`,
      );
      return null;
    }
    const sprite = new ImageOverlaySprite({
      layerId: layer.id,
      mediaId,
      maxWidth: this.width,
      maxHeight: this.height,
      decodeScale,
    });
    const loadPromise = sprite.loadFromAsset(url).then(() => {
      // Trigger a repaint once the bitmap lands.
      this.host.scheduleRepaint();
      // Identity-checked, never key-only: a stale completion (this sprite was
      // evicted and the layer re-ensured while the load was in flight) must
      // not delete the NEW sprite's reservation — `preloadImages` would then
      // see nothing pending and the export frame loop would race the
      // still-loading bitmap into a transparent image layer. Same ABA the
      // AudioMixer's identity-owned chunk slots close.
      if (this.imageLoadPromises.get(layer.id) === loadPromise) {
        this.imageLoadPromises.delete(layer.id);
      }
    });
    this.imageLoadPromises.set(layer.id, loadPromise);
    void loadPromise;
    const image: ActiveImage = { layerId: layer.id, mediaId, sprite, effects: new EffectChain(), decodeScale, holdSince: null };
    this.images.set(layer.id, image);
    // eslint-disable-next-line no-console
    console.log(
      `[weftcut/pixi] image ${layer.id} → media ${mediaId} attached`,
    );
    return image;
  }

  /// `imageDecodeScale` of `layer`, once per layer snapshot: a keyframed scale
  /// is sampled over the whole layer, and the sweep asks every frame.
  private imageDecodeScaleFor(layer: LayerSummary, view: ImageOverlayView): number {
    let scale = this.imageDecodeScales.get(layer);
    if (scale === undefined) {
      scale = imageDecodeScale(view, layer.t_end_us - layer.t_start_us);
      this.imageDecodeScales.set(layer, scale);
    }
    return scale;
  }

  /// Release every image below this node whose instance (`instanceKey`) is not
  /// in `keep` (preview). A released image loads again when it is prewarmed or
  /// drawn.
  releaseImagesOutside(keep: ReadonlySet<string>, path = ""): void {
    for (const [layerId, image] of this.images) {
      if (!keep.has(instanceKey(path, layerId))) this.evictImage(layerId, image);
    }
    for (const [layerId, ref] of this.refs) ref.sprite.node.releaseImagesOutside(keep, refPath(path, layerId));
  }

  /// Pre-trigger image loading for every ImageOverlay layer below this node
  /// and return a promise that resolves once ALL are loaded. Group layers get
  /// their node built here whatever the time, so their images load too. Called
  /// by the export Worker before the frame loop so that animated GIF frames
  /// are available before compositing begins (ensureImage fires loadFromAsset
  /// as fire-and-forget; without this wait the decoder races the frame loop
  /// and all frames composite as transparent). Answers every image that
  /// failed to load, whatever its time: which of them matter is the export's
  /// range to decide (`failedImagesFault`).
  async preloadImages(): Promise<ImageLoadFailure[]> {
    const pending: Promise<ImageLoadFailure[]>[] = [];
    for (const track of this.composition.tracks) {
      for (const layer of track.layers) {
        if (layer.params.kind === "ImageOverlay") {
          // Force-create sprites for any not yet ensured (the sweep would do
          // this lazily, but we want the load promises in flight immediately).
          const image = this.ensureImage(layer);
          const failure = { layerId: layer.id, mediaId: layer.params.media_id };
          if (!image) {
            pending.push(Promise.resolve([{ ...failure, reason: "the app has no address for its file" }]));
            continue;
          }
          const p = this.imageLoadPromises.get(layer.id) ?? Promise.resolve();
          pending.push(p.then(() => image.sprite.loadFailure === null ? [] : [{ ...failure, reason: image.sprite.loadFailure }]));
        } else if (layer.params.kind === "CompositionRef") {
          const ref = this.ensureCompositionRef(layer);
          if (ref) pending.push(ref.sprite.node.preloadImages());
        }
      }
    }
    return (await Promise.all(pending)).flat();
  }

  private updateImage(
    image: ActiveImage,
    layer: LayerSummary,
    tUs: number,
    z: number,
  ): void {
    if (layer.params.kind !== "ImageOverlay") return;
    const tInLayerUs = tUs - layer.t_start_us;
    const durationUs = layer.t_end_us - layer.t_start_us;
    const params = withTransformOverride(
      layer.id,
      resolveImageOverlayView(layer.params, tInLayerUs),
    );
    image.sprite.update(params, tInLayerUs, durationUs);
    image.sprite.sprite.zIndex = z;
  }

  // ============================================================
  // Color
  // ============================================================

  private ensureColor(layer: LayerSummary): ActiveColor | null {
    if (layer.params.kind !== "Color") return null;
    const existing = this.colors.get(layer.id);
    if (existing) return existing;
    const sprite = new ColorSprite({ layerId: layer.id });
    const color: ActiveColor = { layerId: layer.id, sprite, effects: new EffectChain() };
    this.colors.set(layer.id, color);
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] color ${layer.id} attached`);
    return color;
  }

  private updateColor(color: ActiveColor, layer: LayerSummary, z: number, tInLayerUs: number): void {
    if (layer.params.kind !== "Color") return;
    color.sprite.update(withColorOverride(layer.id, resolveColorView(layer.params, tInLayerUs)));
    color.sprite.graphics.zIndex = z;
  }

  // ============================================================
  // Text
  // ============================================================

  private ensureText(layer: LayerSummary): ActiveText | null {
    if (layer.params.kind !== "Text") return null;
    const existing = this.texts.get(layer.id);
    if (existing) return existing;
    const sprite = new TextSprite({
      layerId: layer.id,
      snapToPixels: this.host.mode === "preview",
      fontIndex: () => this.host.fontIndex(),
    });
    const text: ActiveText = { layerId: layer.id, sprite, effects: new EffectChain() };
    this.texts.set(layer.id, text);
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] text ${layer.id} attached`);
    return text;
  }

  private updateText(text: ActiveText, layer: LayerSummary, z: number, tUs: number): void {
    if (layer.params.kind !== "Text") return;
    const tInLayerUs = tUs - layer.t_start_us;
    // Two overrides from one map: the transform channels compose additively with the
    // tracks, while the layout box replaces them outright because it has no track
    // to compose with (ADR 0049). Both are read here so an in-flight gizmo
    // gesture lands every field it touches on the same frame.
    text.sprite.update(
      withColorOverride(
        layer.id,
        withTextBoxOverride(
          layer.id,
          withTransformOverride(layer.id, resolveTextView(layer.params, tInLayerUs, layer.t_end_us - layer.t_start_us)),
        ),
      ),
    );
    text.sprite.text.zIndex = z;
  }

  // ============================================================
  // Motif
  // ============================================================

  private ensureMotif(layer: LayerSummary): ActiveMotif | null {
    if (layer.params.kind !== "Motif") return null;
    const motifId = layer.params.motif_id;
    const existing = this.activeMotifs.get(layer.id);
    if (existing) {
      if (existing.motifId === motifId) return existing;
      // The layer was retargeted to a different Motif (a props rebind onto
      // another id) — dispose the stale sprite so a fresh one re-fetches
      // getMotif(motifId) and re-captures. Keyed by layer.id, so the map slot
      // is replaced below.
      existing.sprite.dispose();
      existing.effects.dispose();
      this.activeMotifs.delete(layer.id);
    }
    const sprite = new MotifSprite({
      layerId: layer.id,
      motifId,
      fpsNum: this.host.fpsNum(),
      fpsDen: this.host.fpsDen(),
      onLoaded: () => this.host.scheduleRepaint(),
      scaleDiv: () => this.host.motifScaleDiv(),
      canvasSize: () => ({ width: this.width, height: this.height }),
    });
    const tmpl: ActiveMotif = { layerId: layer.id, motifId, sprite, effects: new EffectChain() };
    this.activeMotifs.set(layer.id, tmpl);
    // eslint-disable-next-line no-console
    console.log(
      `[weftcut/pixi] motif ${layer.id} → ${motifId} attached`,
    );
    return tmpl;
  }

  private updateMotif(
    tmpl: ActiveMotif,
    layer: LayerSummary,
    z: number,
    tUs: number,
  ): void {
    if (layer.params.kind !== "Motif") return;
    // Layer-relative time, mirroring `updateImage`. Motifs have no
    // source-in offset, so this resets to 0 at `t_start` — the intended
    // semantic (a motif animates over its own placed duration).
    const tInLayerUs = tUs - layer.t_start_us;
    const durationUs = layer.t_end_us - layer.t_start_us;
    // Export pixels for this layer INSTANCE, keyed by its Group path.
    // The worker waits for these before compositing; undefined in preview.
    const injected = this.host.motifFrames(this.keyFor(layer.id));
    tmpl.sprite.update(
      withTransformOverride(layer.id, resolveMotifView(layer.params, tInLayerUs)),
      tInLayerUs,
      durationUs,
      injected,
      this.host.playing() && !this.host.scrubbing(),
    );
    tmpl.sprite.sprite.zIndex = z;
  }

  // ============================================================
  // CompositionRef (a Group layer)
  // ============================================================

  /// The child node for a Group layer, built on first sight and kept while
  /// the layer points at the same composition. Refused — nothing drawn, one
  /// warning — past `MAX_COMPOSITION_DEPTH` and for a composition the summary
  /// does not carry (validation rejects both; this is the render-side
  /// defence. The Rust mixer refuses over-deep nesting with an error).
  private ensureCompositionRef(layer: LayerSummary): ActiveRef | null {
    if (layer.params.kind !== "CompositionRef") return null;
    const compositionId = layer.params.composition_id;
    const existing = this.refs.get(layer.id);
    if (existing && existing.compositionId === compositionId) return existing;
    if (existing) {
      existing.sprite.dispose();
      existing.effects.dispose();
      this.refs.delete(layer.id);
    }
    if (this.depth + 1 > MAX_COMPOSITION_DEPTH) {
      if (!this.warnedDepth) {
        this.warnedDepth = true;
        // eslint-disable-next-line no-console
        console.warn(
          `[weftcut/pixi] group ${layer.id} nests deeper than ${MAX_COMPOSITION_DEPTH}; not drawn`,
        );
      }
      return null;
    }
    const composition = this.summary?.compositions[compositionId];
    if (!composition) return null;
    const frame = childFrame(
      layer,
      layer.params.src_in_us,
      this.offsetUs,
      this.windowStartUs,
      this.windowEndUs,
    );
    const node = new CompositionNode({
      host: this.host,
      composition,
      summary: this.summary,
      width: composition.width,
      height: composition.height,
      path: refPath(this.path, layer.id),
      depth: this.depth + 1,
      offsetUs: frame.offsetUs,
      clock: frame.clock,
      windowStartUs: frame.windowStartUs,
      windowEndUs: frame.windowEndUs,
    });
    const sprite = new CompositionRefSprite({
      layerId: layer.id,
      node,
      renderer: this.host.renderer,
    });
    const ref: ActiveRef = { layerId: layer.id, compositionId, sprite, effects: new EffectChain() };
    this.refs.set(layer.id, ref);
    // eslint-disable-next-line no-console
    console.log(`[weftcut/pixi] group ${layer.id} → composition ${compositionId} attached`);
    return ref;
  }

  private updateCompositionRef(
    ref: ActiveRef,
    layer: LayerSummary,
    z: number,
    tInLayerUs: number,
    effectOpts: EffectOpts,
  ): void {
    if (layer.params.kind !== "CompositionRef") return;
    ref.sprite.update(
      withTransformOverride(layer.id, resolveCompositionRefView(layer.params, tInLayerUs)),
      tInLayerUs,
      effectOpts,
    );
    ref.sprite.sprite.zIndex = z;
  }

}
