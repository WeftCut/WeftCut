import { carriesAudio } from "../../shared/trackAudio";
import { DEFAULT_TIMELINE_PX_PER_SEC } from "../../shared/view-state";
import type {
  LinkSummary,
  LayerParamsView,
  LayerSummary,
  TrackSummary,
} from "../ipc";
import { displayedFrameStartUs, inclusiveOutBoundaryUs } from "../frames";
import {
  layerOverlapClass as sharedOverlapClass,
  type OverlapClass,
} from "../grid";
import type { ParamDescriptor } from "../keyframe/descriptors";
import { keyframedParams } from "../keyframe/channels";
import { getUiScale, uiPixels } from "../settings/layoutTheme";
import { UI_METRICS } from "../settings/uiMetrics";

// Zoom + height bounds. DEFAULT_PX_PER_SEC is the fallback for a timeline
// `view.json` remembers nothing about — the persisted document's own default,
// re-exported so the timeline reads one name for it.
// The lower bound is computed dynamically as `viewport / totalSec` so
// the zoom wheel can always zoom out far enough to fit the entire timeline
// in view, regardless of how long it is. `MIN_PX_PER_SEC_FLOOR` is a
// tiny absolute floor that keeps the math sane in pathological cases
// (zero-width viewport, zero-duration project).
export const DEFAULT_PX_PER_SEC = DEFAULT_TIMELINE_PX_PER_SEC;
export const MIN_PX_PER_SEC_FLOOR = 0.05;
// 2000 px/s exceeds the waveform's stored finest LOD (1000 peaks/s): past
// ~1500 px/s the envelope stretches instead of gaining detail — accepted;
// the filmstrip (the ceiling's driver) keeps densifying to lod 0.
export const MAX_PX_PER_SEC = 2000;
// Empty/short projects still need enough temporal context to feel like an
// editing surface instead of a five-second strip.
export const MIN_TIMELINE_SECONDS = 10;
// Keep the composition tail away from the viewport edge. The proportional
// part makes the post-roll useful on wide workspaces; the floor keeps it
// usable in narrow panes and before the first viewport measurement lands.
export const TIMELINE_END_PADDING_VIEWPORT_RATIO = 0.35;
export const MIN_TIMELINE_END_PADDING_PX = 240;
// Track rows (UI_METRICS.timeline.trackHeight). The default is tall enough for
// combined V+A rows to fit a thumbnail strip (top half) + waveform strip (bottom
// half); single-class tracks still fit comfortably. Per-track heights persist in
// view.json in baseline units, so a dragged row keeps its proportion to the
// text inside it when the layout theme changes. Components that render these
// must call `useUiScale()` so a theme switch re-renders them.
const TRACK_HEIGHT = UI_METRICS.timeline.trackHeight;

/// CSS-pixel height of a row from its persisted baseline (default when unset).
export function trackHeightPx(baseline: number = TRACK_HEIGHT.default): number {
  return uiPixels(baseline);
}

/// The smallest row a drag can produce, in CSS pixels.
export const minTrackHeightPx = (): number => uiPixels(TRACK_HEIGHT.min);

/// A dragged row height in CSS pixels → the clamped baseline that persists.
export function trackHeightBaseline(px: number): number {
  const baseline = clamp(px / getUiScale(), TRACK_HEIGHT.min, TRACK_HEIGHT.max);
  return Math.round(baseline * 100) / 100;
}

export const LAYER_PREVIEW_MIN_PX = 16;

/// What a layer chip of `widthPx` CSS px draws and which gestures it offers,
/// from widest to narrowest: full label and every affordance; a shortened
/// label and the corner badges; a bare bordered body; a sliver. Below
/// `layerTrimMin` the whole chip is a move grip.
///
/// Each tier draws only what fits inside the chip's own time span, so a chip
/// never covers a neighbour at any zoom. That includes the border: a chip is
/// `border-box`, and its padding and border cannot shrink below their sum, so
/// a sliver that kept them would render wider than its `width`.
export interface ClipDetail {
  sliver: boolean;
  /// Width of each trim zone at the chip's edges; 0 when the chip is too
  /// narrow to trim.
  trimEdgePx: number;
  /// The link's chain glyph, on a linked chip.
  linkGlyph: boolean;
  /// The (shortened) label, and the corner badges, which need the same room.
  label: boolean;
  fullAffordances: boolean;
}

export function clipDetail(widthPx: number, uiScale: number): ClipDetail {
  const m = UI_METRICS.timeline;
  return {
    sliver: widthPx < m.layerSliverMax * uiScale,
    trimEdgePx: widthPx >= m.layerTrimMin * uiScale ? m.trimEdgeZone * uiScale : 0,
    linkGlyph: widthPx >= m.layerLinkGlyphMin * uiScale,
    label: widthPx >= m.layerLabelMin * uiScale,
    fullAffordances: widthPx > m.layerFullLabelMin * uiScale,
  };
}

/// Width of the sticky track-header column (UI_METRICS.timeline.headerColumn).
export const headerColumnPx = (): number => uiPixels(UI_METRICS.timeline.headerColumn);

/// Height of the drop strip above the topmost lane
/// (docs/features.md#track-placement). Its space is reserved in flow
/// permanently, not conditionally on a drag — a row that appeared mid-gesture
/// would reflow the timeline under the pointer. Thin
/// enough to read as a seam rather than a lane the user is meant to manage.
export const DROP_STRIP_HEIGHT_PX = 14;
/// The dashed rule sits on the strip/lane boundary (`intoLanePx = 0` when a
/// lane exists). A positive inset was tried to shrink the gutter under a
/// hairline that is almost invisible (`white/10` on `--track-lane`); it did
/// not change what the eye measures, because that empty 14 px strip still
/// groups with the 4 px clip pad. The hairline uses `--border-soft` (dashed)
/// so it actually splits that void the way a track `border-b` does.
export const DROP_STRIP_SEAM_OVERLAP_PX = 0;

export function computeTimelineExtent({
  durationUs,
  pxPerSec,
  viewportWidthPx,
}: {
  durationUs: number;
  pxPerSec: number;
  viewportWidthPx: number;
}): { widthPx: number; totalSec: number } {
  const contentSec = Math.max(durationUs / 1_000_000, MIN_TIMELINE_SECONDS);
  const contentWidthPx = contentSec * pxPerSec;
  const safeViewportWidthPx = Math.max(0, viewportWidthPx);
  const endPaddingPx = Math.max(
    MIN_TIMELINE_END_PADDING_PX,
    safeViewportWidthPx * TIMELINE_END_PADDING_VIEWPORT_RATIO,
  );
  const widthPx = Math.max(contentWidthPx, safeViewportWidthPx) + endPaddingPx;
  return { widthPx, totalSec: widthPx / pxPerSec };
}

export interface VisualTrack {
  track: TrackSummary;
  /// True on the first lane after a role/extra section change. Visual order
  /// always places extras above the A/B skeleton, so this is that cut.
  isRoleSectionStart: boolean;
}

/// Layer-overlap class, under the timeline's own name. Visual + Audio CAN
/// coexist at the same time — that is the AE-style "combined row" trigger. The
/// rule itself (and why a Group is visual) lives at `grid.ts`, the one seam the
/// actor's overlap scan and the ripple planner read it from too.
export type LayerOverlapClass = OverlapClass;

/// Kind-keyed form, for the one caller that has no layer to hand it: a Panel
/// previewing a drop from ANOTHER composition holds no summary for the clips
/// being carried, only their kinds (`layerDragStore.ts`).
export function overlapClassForKind(
  kind: LayerParamsView["kind"],
): LayerOverlapClass {
  return sharedOverlapClass({ kind });
}

export function layerOverlapClass(layer: LayerSummary): LayerOverlapClass {
  return sharedOverlapClass(layer.params);
}

/// The two source-window affordances a media-bearing clip can carry at its
/// right edge, as fractions of the clip's own width.
///
/// `overhangFromFraction` is where the source runs out: the clip is windowed
/// `[src_in, src_out)` 1:1 onto `[t_start, t_end)`, so content stops at
/// `(sourceDuration − src_in) / (src_out − src_in)` of the way across. Non-null
/// only when the window actually overhangs. `hasUnusedTail` is the opposite
/// case — the source runs longer than the window, so the out edge can still be
/// dragged out.
///
/// Both exist for Groups in particular (ADR 0052 §6: overhang is tolerated in
/// state and clamped at the gesture, because deleting a layer INSIDE a Group
/// shrinks its composition and must not be refused on account of a parent's
/// window). Written kind-agnostically because the arithmetic is the source
/// window's, not the Group's: a media clip whose file was replaced by a shorter
/// one is the same picture.
export interface SourceWindowTail {
  overhangFromFraction: number | null;
  hasUnusedTail: boolean;
}

export function sourceWindowTail({
  srcInUs,
  srcOutUs,
  sourceDurationUs,
}: {
  srcInUs: number;
  srcOutUs: number;
  /// The source's own length, or null when it is unknown (an unprobed media, a
  /// composition the summary has not delivered). Unknown draws NEITHER
  /// affordance: a guessed hatch would claim the clip renders nothing.
  sourceDurationUs: number | null;
}): SourceWindowTail {
  const span = srcOutUs - srcInUs;
  if (sourceDurationUs === null || span <= 0) {
    return { overhangFromFraction: null, hasUnusedTail: false };
  }
  if (srcOutUs <= sourceDurationUs) {
    return { overhangFromFraction: null, hasUnusedTail: srcOutUs < sourceDurationUs };
  }
  // Clamped at 0 for a window that starts past the end already — the whole clip
  // is then hatched, which is what "nothing renders here" looks like.
  const fraction = Math.max(0, (sourceDurationUs - srcInUs) / span);
  return { overhangFromFraction: fraction, hasUnusedTail: false };
}

/// A Group can carry both picture and audio. A disabled audio-only lane
/// needs its eye back so the editor can restore the whole track.
export interface TrackHeaderControls {
  showEye: boolean;
  hasAudio: boolean;
}

export function trackHeaderControls(track: TrackSummary): TrackHeaderControls {
  const hasAudio = carriesAudio(track);
  const hasVisual = track.layers.some((l) => layerOverlapClass(l) === "visual");
  return {
    showEye: !track.enabled || hasVisual || !hasAudio,
    hasAudio,
  };
}

/// Vertical slice the layer occupies within its track row:
///   - "full"   — uses the entire row height (default; no opposite-
///                class layer overlaps in time)
///   - "top"    — uses the top half (Visual layer paired with an
///                Audio layer at the same time slot)
///   - "bottom" — uses the bottom half (Audio layer paired with a
///                Visual layer at the same time slot)
export type LayerSlice = "full" | "top" | "bottom";

export function computeLayerSlices(
  layers: readonly LayerSummary[],
): Map<string, LayerSlice> {
  const slices = new Map<string, LayerSlice>();
  const visual: LayerSummary[] = [];
  const audio: LayerSummary[] = [];
  for (const layer of layers) {
    slices.set(layer.id, "full");
    (layerOverlapClass(layer) === "audio" ? audio : visual).push(layer);
  }
  if (!audio.length || !visual.length) return slices;
  const byStart = (a: LayerSummary, b: LayerSummary) => a.t_start_us - b.t_start_us;
  visual.sort(byStart);
  audio.sort(byStart);
  // In start order, an expired opposite span can never match a later clip.
  // Keep a matching span for the next clip too, including nested previews.
  function split(rows: LayerSummary[], others: LayerSummary[], slice: LayerSlice) {
    let i = 0;
    for (const row of rows) {
      while (i < others.length && others[i]!.t_end_us <= row.t_start_us) i++;
      if (i === others.length) break;
      if (others[i]!.t_start_us < row.t_end_us) slices.set(row.id, slice);
    }
  }
  split(visual, audio, "top");
  split(audio, visual, "bottom");
  return slices;
}

/// A chip's vertical band inside its lane, in lane-local px. The chip renderer,
/// the media-drop ghost, and the marquee's vertical hit-test all read this, so
/// the padding and the midline gap have exactly one definition and what is drawn
/// cannot drift from what is selectable.
///
/// The outer padding keeps the chip off the row edges. The 1 px the bottom slice
/// cedes at the midline is load-bearing rather than decoration: it visually
/// separates V from A in the combined-row case so the user sees the two are
/// hit-test independent. The 8 px floors keep a chip off zero height on a lane
/// squeezed to the minimum track height or a height that never went through that clamp.
export function layerSliceRect(
  laneHeight: number,
  slice: LayerSlice,
): { top: number; height: number } {
  const ROW_PADDING = 4;
  const interiorTop = ROW_PADDING;
  const interiorHeight = Math.max(8, laneHeight - 2 * ROW_PADDING);
  const halfHeight = Math.max(8, Math.floor((interiorHeight - 1) / 2));
  if (slice === "full") return { top: interiorTop, height: interiorHeight };
  if (slice === "top") return { top: interiorTop, height: halfHeight };
  return {
    top: interiorTop + halfHeight + 1,
    height: interiorHeight - halfHeight - 1,
  };
}

// Track rendering order is a simple reverse of the data-model. Convention
// (idx 0 = bottom of z-stack, last = top) maps directly to "last index renders
// at the top of the screen", matching the editor convention that the
// top-of-z-stack composites visually on top. See `docs/data-model.md`.
//
// Placement APPENDS a lane it had to create, so the role-less "additional"
// region is the TAIL of the data array and therefore the HEAD of the visual
// order — auto-created lanes accrete downward from the top of the screen, which
// is why the drop strip that spawns them sits above the first row.
//
//   data-model (bottom → top of z-stack)        visual (top → bottom of screen)
//   ┌─────────────────────────────────┐         ┌─────────────────────────────┐
//   │ idx 0 — A roll                  │         │ additional (newest)         │
//   │ idx 1 — A's separated audio     │   ⇄     │ additional / transient      │
//   │ idx 2 — B roll                  │ reverse │ B's separated audio (if any)│
//   │ idx 3 — B's separated audio     │         │ B roll                      │
//   │ idx 4 — additional / transient  │         │ A's separated audio (if any)│
//   │ idx 5 — additional (newest)     │         │ A roll                      │
//   └─────────────────────────────────┘         └─────────────────────────────┘
//
// The extra→role cut lands on the first role-stamped row, i.e. under the
// "additional" region at the top.
export function visualOrderedTracks(tracks: TrackSummary[]): VisualTrack[] {
  const reversed = tracks.slice().reverse();
  const out: VisualTrack[] = [];
  let prevSection: "role" | "extra" | null = null;
  for (const track of reversed) {
    // Role-stamped tracks (the reserved A/B skeleton + their separated
    // audio derivatives if any) form one section; everything else
    // (transient imports, spawned additional tracks) forms the section
    // above them.
    const section: "role" | "extra" = track.role !== null ? "role" : "extra";
    const isRoleSectionStart = prevSection !== null && section !== prevSection;
    out.push({ track, isRoleSectionStart });
    prevSection = section;
  }
  return out;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/// One track lane's MEASURED vertical extent, in client coordinates
/// (`getBoundingClientRect`). Feeds `trackIdAtClientY`.
export interface MeasuredTrackRow {
  trackId: string;
  top: number;
  bottom: number;
}

/// Which track a pointer at `clientY` is over, from measured lane rects.
///
/// LANDMINE: never answer this from an arithmetic y-offset table built out of
/// track heights. A row carries chrome the table cannot see — an expanded
/// track's keyframe sub-lanes sit BETWEEN its lane and the next one — so the
/// table drifts a full row or more per expanded track above the pointer, and
/// the drag hit-test then reports a foreign track. That is not a cosmetic
/// error: `useLayerDrag` treats a track change as edit intent, so a stale
/// table turns a plain click into a committed cross-track move. The DOM
/// already computed this layout; measure it.
///
/// Band rule: a row owns `[its own top, the next row's top)`. That hands the
/// sub-lane strip under an expanded track to the track that owns it, instead
/// of leaving a hole that would snap a mid-drag ghost back to its origin. The
/// last row owns only its own height. Above the first row or below the last
/// returns null — the caller keeps the layer on its origin track.
export function trackIdAtClientY(
  rows: readonly MeasuredTrackRow[],
  clientY: number,
): string | null {
  // Sorted so the band rule never depends on registration order.
  const sorted = rows.slice().sort((a, b) => a.top - b.top);
  for (const [i, row] of sorted.entries()) {
    if (clientY < row.top) return null;
    const next = sorted[i + 1];
    const bandEndY = next ? next.top : row.bottom;
    if (clientY < bandEndY) return row.trackId;
  }
  return null;
}

/// Height of the ruler row, border included. Time marks other than the
/// playhead start at its bottom edge: the ruler carries ticks only at its own
/// spacing, so a line through it reads as one more tick, at no tick's time.
export const RULER_HEIGHT_PX = 20;

/// Width of every Time mark (CONTEXT.md). A mark covers `timeMarkLeftPx(t)`
/// to that plus this width, i.e. it draws into the frame that begins at t, so
/// two marks at one time cover the same pixels.
export const TIME_MARK_WIDTH_PX = 2;

/// Left edge of a Time mark at `tUs`, on the time-mark overlay's axis. Marks
/// apply it as `left` and never shift themselves with a transform: `left` and
/// `translate` round a fractional x differently, and the marks part by a pixel.
export function timeMarkLeftPx(tUs: number, pxPerSec: number): number {
  return (tUs / 1_000_000) * pxPerSec;
}

/// A Time mark's box on the overlay, in CSS px placed on whole device pixels.
///
/// LANDMINE: Chromium rounds each edge of a box to device pixels on its own, so
/// at a fractional device pixel ratio (110 %, 125 % on Windows) a 2 px mark at
/// an arbitrary x comes out 2 device pixels at one x and 3 at the next, and a
/// moving mark visibly changes weight. Placing the left edge on a device pixel
/// and giving the width a whole number of them keeps every mark the same weight
/// wherever it is. The overlay's own origin and its scroll offset land on
/// device pixels already (Chromium snaps scroll offsets), so the mark's own
/// numbers are the only ones to round. `dpr` is `window.devicePixelRatio`.
export function timeMarkBoxPx(tUs: number, pxPerSec: number, dpr: number): { left: number; width: number } {
  return { left: onDevicePx(timeMarkLeftPx(tUs, pxPerSec), dpr) / dpr, width: markDevicePx(dpr) / dpr };
}

/// Left edge of a glyph `glyphWidthPx` wide that sits on the Time mark at
/// `tUs`, as the playhead's head sits on its line: centred on the mark's box,
/// so on the frame that begins at `tUs` and not across its start. At either
/// end of the time area the glyph keeps that place and its container clips
/// what falls outside, as at every other time.
export function timeMarkGlyphLeftPx(tUs: number, pxPerSec: number, dpr: number, glyphWidthPx: number): number {
  const box = timeMarkBoxPx(tUs, pxPerSec, dpr);
  return box.left + box.width / 2 - glyphWidthPx / 2;
}

/// Box of a time range drawn between two Time marks: from the near side of the
/// mark at its earlier end to the far side of the mark at its later end.
/// Accepts the ends in any order.
export function timeRangeBoxPx(aUs: number, bUs: number, pxPerSec: number, dpr: number): { left: number; width: number } {
  const lo = timeMarkBoxPx(Math.min(aUs, bUs), pxPerSec, dpr);
  const hi = timeMarkBoxPx(Math.max(aUs, bUs), pxPerSec, dpr);
  return { left: lo.left, width: hi.left + hi.width - lo.left };
}

/// The line at each end of a range: the outer part of that end's mark, split
/// so the two parts make one mark. A range with both ends at one time is
/// those two parts side by side, one mark wide, and a drag pulls them apart.
/// The earlier end takes the larger part when the mark is an odd number of
/// device pixels.
export function timeRangeEdgesPx(
  fromUs: number,
  toUs: number,
  pxPerSec: number,
  dpr: number,
): { from: { left: number; width: number }; to: { left: number; width: number } } {
  const mark = markDevicePx(dpr);
  const nearW = Math.ceil(mark / 2);
  const farW = Math.max(1, mark - nearW);
  const lo = onDevicePx(timeMarkLeftPx(Math.min(fromUs, toUs), pxPerSec), dpr);
  const hi = onDevicePx(timeMarkLeftPx(Math.max(fromUs, toUs), pxPerSec), dpr);
  const near = { left: lo / dpr, width: nearW / dpr };
  const far = { left: (hi + mark - farW) / dpr, width: farW / dpr };
  return fromUs <= toUs ? { from: near, to: far } : { from: far, to: near };
}

/// A Time mark's width in whole device pixels, never none.
function markDevicePx(dpr: number): number {
  return Math.max(1, Math.round(TIME_MARK_WIDTH_PX * dpr));
}

/// The device pixel a CSS x falls on.
function onDevicePx(cssPx: number, dpr: number): number {
  return Math.round(cssPx * dpr);
}

// Below this on-screen frame width the shadow reads as line jitter, not an
// area — hide it and let the playhead line stand alone.
const PLAYHEAD_FRAME_SHADOW_MIN_PX = 5;

/// One-frame-wide playhead shadow (Avid's position bar; Resolve's "Playhead
/// Shadow"): spans the DISPLAYED frame, from its start to its exclusive end,
/// making "the playhead shows the frame to its right" visible at frame-level
/// zoom. Exact grid boundaries per frame — a nominal `pxPerSec / fps` width
/// would drift at fractional rates (see `approxFrameDurUs`). Returns null
/// when the frame is too narrow on screen or inputs are degenerate.
export function playheadFrameShadowPx(
  tUs: number,
  fpsNum: number,
  fpsDen: number,
  pxPerSec: number,
): { leftPx: number; widthPx: number } | null {
  if (fpsNum <= 0 || fpsDen <= 0 || pxPerSec <= 0) return null;
  const startUs = displayedFrameStartUs(tUs, fpsNum, fpsDen);
  const endUs = inclusiveOutBoundaryUs(tUs, fpsNum, fpsDen);
  const widthPx = ((endUs - startUs) / 1_000_000) * pxPerSec;
  if (widthPx < PLAYHEAD_FRAME_SHADOW_MIN_PX) return null;
  return { leftPx: (startUs / 1_000_000) * pxPerSec, widthPx };
}

/// `docs/features.md#links`. Stable, deterministic hue per link id so all
/// members share an accent color across renders. Skips the yellow/green
/// band that conflicts with the selection highlight (ring token) on LayerBlock.
export function linkHue(linkId: string): number {
  let h = 0;
  for (let i = 0; i < linkId.length; i++) {
    h = (h * 31 + linkId.charCodeAt(i)) >>> 0;
  }
  const raw = h % 300;
  return raw < 60 ? raw : raw + 60;
}

/// Build the layer-id → link-id lookup used by every render path that
/// asks "what link is this in?". Built by a flat walk over each link's
/// `layer_ids`: `links` is small in practice (a handful), so nothing
/// incremental is worth keeping.
export function indexLinks(links: LinkSummary[]): Map<string, string> {
  const idx = new Map<string, string>();
  for (const g of links) {
    for (const lid of g.layer_ids) {
      idx.set(lid, g.id);
    }
  }
  return idx;
}

/// A member of a link whose lane is not rendered — the reveal target the
/// hidden-member badge cycles through.
export interface HiddenLinkMember {
  layerId: string;
  trackId: string;
}

/// What a link draws at its one on-clip anchor: the count of members the
/// display filter hides. `LayerBlock` receives it only on the
/// anchor member; every other member gets null.
export interface LinkTab {
  linkId: string;
  /// In link order, so "reveal the first hidden member" is stable across
  /// re-renders. Empty in All Tracks display by construction.
  hidden: HiddenLinkMember[];
}

/// The anchor member of every link — keyed by that member's layer id — for the
/// lanes actually rendered.
///
/// One anchor per link, its TOP-MOST rendered member: lowest visual row, and
/// inside a combined row the visual half over the audio half, then the earlier
/// clip, so the badge that counts filtered-out members sits where the eye lands
/// first.
///
/// `visibleTracks` is the rendered lane list in visual order (top row first),
/// so the A/B Roll filter is honoured structurally: a member whose lane is not
/// in it is `hidden`, and revealing that lane moves the member out of the
/// count with no second copy of the filter here. `allTracks` only resolves a
/// hidden member's lane for the reveal. A link with no rendered member has no
/// anchor and draws nothing.
export function indexLinkTabs(
  links: readonly LinkSummary[],
  visibleTracks: readonly TrackSummary[],
  allTracks: readonly TrackSummary[],
): Map<string, LinkTab> {
  const visibleTrackIds = new Set(visibleTracks.map((track) => track.id));
  const trackIdByLayerId = new Map<string, string>();
  for (const track of allTracks) {
    for (const layer of track.layers) trackIdByLayerId.set(layer.id, track.id);
  }
  // Rank of every rendered layer: row first, visual half before audio half,
  // then start time. Lower ranks anchor.
  const rank = new Map<string, [number, number, number]>();
  visibleTracks.forEach((track, row) => {
    for (const layer of track.layers) {
      rank.set(layer.id, [
        row,
        layerOverlapClass(layer) === "visual" ? 0 : 1,
        layer.t_start_us,
      ]);
    }
  });
  const before = (a: [number, number, number], b: [number, number, number]) =>
    a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];

  const out = new Map<string, LinkTab>();
  for (const link of links) {
    let anchorId: string | null = null;
    let anchorRank: [number, number, number] | null = null;
    const hidden: HiddenLinkMember[] = [];
    for (const layerId of link.layer_ids) {
      const r = rank.get(layerId);
      if (r !== undefined) {
        if (anchorRank === null || before(r, anchorRank)) {
          anchorId = layerId;
          anchorRank = r;
        }
        continue;
      }
      const trackId = trackIdByLayerId.get(layerId);
      // A member with no lane at all is not hidden, it is gone — a stale link
      // the next summary prunes.
      if (trackId !== undefined && !visibleTrackIds.has(trackId)) {
        hidden.push({ layerId, trackId });
      }
    }
    if (anchorId === null) continue;
    out.set(anchorId, { linkId: link.id, hidden });
  }
  return out;
}

/// Map a layer-local keyframe time (µs) to an x offset (px) within a clip
/// chip of `clipDurationUs` rendered `clipWidthPx` wide. Clamps out-of-range
/// keyframes (kept in data after trims) to the clip bounds.
export function keyframeXWithinClip(
  kfTUs: number,
  clipDurationUs: number,
  clipWidthPx: number,
): number {
  if (clipDurationUs <= 0) return 0;
  const u = clamp(kfTUs / clipDurationUs, 0, 1);
  return u * clipWidthPx;
}

/// Absolute x (px) of a keyframe on the timeline ruler: the clip start plus
/// the layer-local keyframe time, scaled by zoom. Used by the expanded
/// sub-lanes (which span the whole track, not one clip).
export function keyframeAbsoluteX(
  layerTStartUs: number,
  kfTUs: number,
  pxPerSec: number,
): number {
  return ((layerTStartUs + kfTUs) / 1_000_000) * pxPerSec;
}

// The header, lane and marquee share one descriptor order. Zoom and
// playhead updates leave the immutable layer list unchanged.
const keyframePropertiesByLayers = new WeakMap<TrackSummary["layers"], readonly ParamDescriptor[]>();

/// The keyframed-property union across a track's layers, in descriptor order
/// — one entry per property that at least one layer animates (Keyframed).
/// Drives the expanded sub-lane rows.
export function trackKeyframeProperties(track: TrackSummary): readonly ParamDescriptor[] {
  const cached = keyframePropertiesByLayers.get(track.layers);
  if (cached) return cached;
  const props = keyframedParams(track.layers);
  keyframePropertiesByLayers.set(track.layers, props);
  return props;
}

/// Nearest diamond id within `radiusPx` of `pointerX`, else null.
export function keyframeHitTest(
  diamonds: readonly { id: string; x: number }[],
  pointerX: number,
  radiusPx: number,
): string | null {
  let best: { id: string; d: number } | null = null;
  for (const dia of diamonds) {
    const d = Math.abs(dia.x - pointerX);
    if (d <= radiusPx && (best === null || d < best.d)) best = { id: dia.id, d };
  }
  return best?.id ?? null;
}

/// `mm:ss` for second-grain steps, `mm:ss.cs` (centiseconds) for
/// sub-second steps so the user sees a meaningful precision delta as
/// they zoom in. Rounding is done in integer milliseconds to keep
/// floating-point accumulation out of the label.
export function formatRulerLabel(seconds: number, majorSec: number): string {
  const sec = Math.max(0, seconds);
  const ms = Math.round(sec * 1000);
  const totalSec = Math.floor(ms / 1000);
  const mm = Math.floor(totalSec / 60);
  const ss = totalSec % 60;
  const ssStr = String(ss).padStart(2, "0");
  if (majorSec < 1) {
    const cs = Math.round((ms % 1000) / 10);
    return `${mm}:${ssStr}.${String(cs).padStart(2, "0")}`;
  }
  return `${mm}:${ssStr}`;
}
