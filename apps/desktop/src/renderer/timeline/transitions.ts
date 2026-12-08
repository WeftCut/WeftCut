// Pure timeline-side transition helpers: cut detection for the right-click
// create gesture, the hardcoded 1 s frame-snapped default duration, chip
// geometry, and (kind, direction) wire-arg pairing for add/update_transition.
// Pure functions only — the components stay thin and these get unit tests.
// See ADR 0035 (render node) and ADR 0048 (overlap placement).

import type {
  CompositionSummary,
  LayerSummary,
  TrackSummary,
  TransitionDirection,
  TransitionKindView,
  TransitionSummary,
} from "../ipc";
import { frameIndexFloor, frameIndexRound, timeUsAtFrame } from "../frames";
import { VISUAL_LAYER_KINDS } from "../render/transitions/activeTransitions";
import {
  carriedCrossfadeRoomFrames,
  carriedCrossfadeTailRoomFrames,
  roomForWindowUs,
  tailRoomFrames,
  windowRoomFrames,
} from "../../shared/transitionRoom";
import { soundPartner } from "../../shared/soundPartner";
import { layerRateNumber, sourceOut } from "../layerTiming";
import { approximateTime } from "../timeMapping";

const US_PER_SEC = 1_000_000;

/// Click-tolerance band around the zero-width seam, in px. Matches
/// LayerBlock's EDGE_ZONE_PX so the two edge affordances feel like one.
export const CUT_CLICK_TOLERANCE_PX = 6;

export type TransitionKindName = TransitionKindView["kind"];

export const TRANSITION_KIND_NAMES: readonly TransitionKindName[] = [
  "Crossfade",
  "Wipe",
  "Slide",
];

export const TRANSITION_DIRECTIONS: readonly TransitionDirection[] = [
  "left",
  "right",
  "up",
  "down",
];

/// A hard cut between two same-track adjacent VISUAL layers — the only place
/// `add_transition` (adjacent case) is valid. `cutUs` is the shared boundary:
/// `from.t_end_us === to.t_start_us`.
export interface TransitionCut {
  fromLayerId: string;
  toLayerId: string;
  cutUs: number;
}

/// What the cut gate and the transition chips read of the open composition:
/// its transitions, links and every track (an audio partner may sit on any of
/// them), and its rate.
export type CutGateComposition = Pick<
  CompositionSummary,
  "tracks" | "transitions" | "links" | "fps_num" | "fps_den"
>;

/// The Audio layer a VideoClip plays its sound through (`soundPartner` among
/// its link's Audio members), as the add resolves it (`linkedAudioPartner`).
function linkedSound(
  comp: CutGateComposition,
  layer: LayerSummary,
): LayerSummary | null {
  if (layer.params.kind !== "VideoClip") return null;
  const link = comp.links.find((g) => g.layer_ids.includes(layer.id));
  if (!link) return null;
  const audio = comp.tracks.flatMap((t) =>
    t.layers.flatMap((l) =>
      l.id !== layer.id && link.layer_ids.includes(l.id) && l.params.kind === "Audio"
        ? [{ layer: l, media: l.params.media_id }]
        : [],
    ),
  );
  return soundPartner(layer.params.media_id, audio, (a) => a.media)?.layer ?? null;
}

/// The sound clips of the crossfade at the cut `from` | `to`, when their
/// linked sound already crossfades there: the one a picture edit at that cut
/// carries (`linkedAudioTransition`, ADR 0177).
function carriedCrossfade(
  comp: CutGateComposition,
  from: LayerSummary,
  to: LayerSummary,
): { from: LayerSummary; to: LayerSummary } | null {
  const a = linkedSound(comp, from);
  const b = linkedSound(comp, to);
  if (!a || !b) return null;
  return comp.transitions.some((t) => t.from_layer === a.id && t.to_layer === b.id)
    ? { from: a, to: b }
    : null;
}

/// Whether an overlap add of `durationUs` at the cut `from` | `to` fits: the
/// window rounds to whole frames as the add rounds it, and takes no more than
/// either clip's room (`windowRoomFrames`) nor, when the clips' linked sound
/// already crossfades at the cut, the room that crossfade has to grow by it
/// (`carriedCrossfadeRoomFrames`) — the two bounds `add_transition` refuses
/// past. No tail-handle check: no source material is touched (ADR 0048).
function overlapAddFits(
  comp: CutGateComposition,
  from: LayerSummary,
  to: LayerSummary,
  durationUs: number,
): boolean {
  const frameOf = (tUs: number) => frameIndexRound(tUs, comp.fps_num, comp.fps_den);
  const frames = frameOf(durationUs);
  if (frames > windowRoomFrames(comp.transitions, from, to, frameOf(from.t_end_us), frameOf))
    return false;
  const carried = carriedCrossfade(comp, from, to);
  return !carried || frames <= carriedCrossfadeRoomFrames(comp.transitions, carried, frameOf);
}

/// Find the cut among `layers` (one track's) nearest to `tUs` within
/// `toleranceUs`, or null. Only exact adjacency counts (a pair already
/// overlapped by a transition no longer shares a boundary, so it naturally
/// stops matching). `durationUs` is the duration the caller intends to apply,
/// and a pair the add would refuse it for is simply not offered
/// (`overlapAddFits`) — prevention first, the mutation-layer refusal is the
/// backstop. Audio layers never participate.
export function findCutNear(
  comp: CutGateComposition,
  layers: readonly LayerSummary[],
  tUs: number,
  toleranceUs: number,
  durationUs: number,
): TransitionCut | null {
  let best: { cut: TransitionCut; dist: number } | null = null;
  for (const from of layers) {
    if (!VISUAL_LAYER_KINDS.has(from.kind)) continue;
    const dist = Math.abs(tUs - from.t_end_us);
    if (dist > toleranceUs) continue;
    if (best !== null && dist >= best.dist) continue;
    for (const to of layers) {
      if (to.id === from.id) continue;
      if (!VISUAL_LAYER_KINDS.has(to.kind)) continue;
      if (to.t_start_us !== from.t_end_us) continue;
      if (!overlapAddFits(comp, from, to, durationUs)) continue;
      best = {
        cut: { fromLayerId: from.id, toLayerId: to.id, cutUs: from.t_end_us },
        dist,
      };
      break;
    }
  }
  return best?.cut ?? null;
}

/// Find the cut nearest to `tUs` across ALL tracks, with no distance limit —
/// the target-resolution kernel behind every argumentless "apply transition"
/// surface (palette command, menus, Transitions panel card). The registry has
/// no parameterized-command shape, so the target must come from state; this is
/// where.
///
/// Selection preference: when any selected layer participates in a cut, only
/// those cuts compete — the user's selection names the join they mean, even
/// with the playhead parked elsewhere. A selection touching no cut falls back
/// to the global search rather than refusing.
///
/// Ties are deterministic: nearer wins, then the lower track index, then the
/// earlier cut. Same eligibility as `findCutNear` (adjacent visual pairs the
/// add of `durationUs` — the duration the surface will apply — fits; audio
/// never participates), plus: locked tracks are skipped — the add would
/// refuse TrackLocked, and prevention beats a status-bar refusal (#18).
export function findNearestCut(
  comp: CutGateComposition,
  tUs: number,
  durationUs: number,
  selectedLayerIds?: ReadonlySet<string>,
): TransitionCut | null {
  const { tracks } = comp;
  const pick = (restrictToSelection: boolean): TransitionCut | null => {
    let best: {
      cut: TransitionCut;
      dist: number;
      trackIndex: number;
    } | null = null;
    for (let trackIndex = 0; trackIndex < tracks.length; trackIndex++) {
      const track = tracks[trackIndex]!;
      if (track.locked) continue;
      for (const from of track.layers) {
        if (!VISUAL_LAYER_KINDS.has(from.kind)) continue;
        const to = track.layers.find(
          (l) =>
            l.id !== from.id &&
            VISUAL_LAYER_KINDS.has(l.kind) &&
            l.t_start_us === from.t_end_us,
        );
        if (!to) continue;
        if (!overlapAddFits(comp, from, to, durationUs)) continue;
        if (
          restrictToSelection &&
          !selectedLayerIds!.has(from.id) &&
          !selectedLayerIds!.has(to.id)
        )
          continue;
        const dist = Math.abs(tUs - from.t_end_us);
        const wins =
          best === null ||
          dist < best.dist ||
          (dist === best.dist &&
            (trackIndex < best.trackIndex ||
              (trackIndex === best.trackIndex &&
                from.t_end_us < best.cut.cutUs)));
        if (wins) {
          best = {
            cut: {
              fromLayerId: from.id,
              toLayerId: to.id,
              cutUs: from.t_end_us,
            },
            dist,
            trackIndex,
          };
        }
      }
    }
    return best?.cut ?? null;
  };
  if (selectedLayerIds !== undefined && selectedLayerIds.size > 0) {
    const preferred = pick(true);
    if (preferred !== null) return preferred;
  }
  return pick(false);
}

/// The chip menu's quick-duration ladder, in seconds. Arbitrary values stay
/// with edge drag and the inspector timecode field — these are the common
/// grabs, not a complete range.
export const TRANSITION_DURATION_PRESETS_SEC = [0.5, 1, 2] as const;

/// `seconds` snapped DOWN to a whole composition-frame count, minimum
/// 1 frame.
///
/// The µs value comes from `timeUsAtFrame`, not local arithmetic, so the UI
/// proposes a whole-frame duration that `applyAddTransition`'s own grid snap
/// accepts unchanged — which is also what makes the preset checkmark a plain
/// `===` against the stored `duration_us`.
export function presetTransitionDurationUs(
  seconds: number,
  fpsNum: number,
  fpsDen: number,
): number {
  if (fpsNum <= 0 || fpsDen <= 0) return Math.round(seconds * US_PER_SEC);
  const wholeFrames = Math.max(1, Math.floor((seconds * fpsNum) / fpsDen));
  return timeUsAtFrame(wholeFrames, fpsNum, fpsDen);
}

/// Default duration: the 1 s preset. Hardcoded — no settings entry.
export function defaultTransitionDurationUs(
  fpsNum: number,
  fpsDen: number,
): number {
  return presetTransitionDurationUs(1, fpsNum, fpsDen);
}

/// One chip on a track lane. The window is the incoming layer's first
/// `duration_us` µs — under the default overlap placement that head is the
/// moved-left start; under extend placement it is the old cut. Either way the
/// chip spans exactly the overlap the transition renders (ADR 0048).
export interface TrackTransitionChip {
  transition: TransitionSummary;
  /// Outgoing participant (A) — the right edge's subject: its spans bound the
  /// left-edge clamp and its media tail bounds the right-edge ghost.
  fromLayer: LayerSummary;
  toLayer: LayerSummary;
  /// Window start == `toLayer.t_start_us`.
  startUs: number;
  /// `startUs + duration_us` — equals `fromLayer.t_end_us` by validate's
  /// overlap === duration rule.
  endUs: number;
  /// How far each edge may be dragged before the window runs out of clip:
  /// the outgoing clip's start, or the end of the transition it already plays
  /// there (left edge); the incoming clip's end, or the start of the
  /// transition it already plays there (right edge, and the left edge's bound
  /// on how much of the incoming clip the window may take). `roomForWindowUs`,
  /// the rule `add_transition` and `update_transition` read.
  leftLimitUs: number;
  rightLimitUs: number;
  /// How many whole frames each edge may move outward before the sound
  /// crossfade at the cut, which follows the window (ADR 0177), runs out of
  /// room: the left edge moves the incoming sound with B
  /// (`carriedCrossfadeRoomFrames`), the right edge the outgoing sound's end
  /// with A's, into the incoming sound's room and the outgoing sound's own
  /// media tail (`carriedCrossfadeTailRoomFrames`) — the bounds
  /// `update_transition` refuses past. Infinite with no such crossfade.
  soundRoomFrames: { left: number; right: number };
}

/// Chips whose BOTH participants live on `track`, one of `comp`'s tracks
/// (possibly with its layers at their drag landings). Reconcile guarantees the
/// invariant at the commit seam; a mid-refresh mismatch simply drops the chip
/// for a frame instead of drawing it detached. `mediaDurationUs` looks up a
/// media item's duration, for the outgoing sound's tail.
export function transitionChipsForTrack(
  track: TrackSummary,
  comp: CutGateComposition,
  mediaDurationUs: (mediaId: string) => number | null | undefined,
): TrackTransitionChip[] {
  const { transitions } = comp;
  if (transitions.length === 0) return [];
  const frameOf = (tUs: number) => frameIndexRound(tUs, comp.fps_num, comp.fps_den);
  const frameFloor = (tUs: number) => frameIndexFloor(tUs, comp.fps_num, comp.fps_den);
  const out: TrackTransitionChip[] = [];
  for (const tr of transitions) {
    const toLayer = track.layers.find((l) => l.id === tr.to_layer);
    if (!toLayer) continue;
    const fromLayer = track.layers.find((l) => l.id === tr.from_layer);
    if (!fromLayer || fromLayer.kind === "Audio" || toLayer.kind === "Audio") continue;
    const sound = carriedCrossfade(comp, fromLayer, toLayer);
    out.push({
      transition: tr,
      fromLayer,
      toLayer,
      startUs: toLayer.t_start_us,
      endUs: toLayer.t_start_us + tr.duration_us,
      leftLimitUs: fromLayer.t_end_us - roomForWindowUs(transitions, fromLayer, "in"),
      rightLimitUs: toLayer.t_start_us + roomForWindowUs(transitions, toLayer, "out"),
      soundRoomFrames: sound
        ? {
            left: carriedCrossfadeRoomFrames(transitions, sound, frameOf),
            right: carriedCrossfadeTailRoomFrames(
              transitions,
              sound,
              frameOf,
              tailRoomFrames(
                sound.from.t_end_us,
                layerTailHandleUs(sound.from, mediaDurationUs),
                frameOf,
                frameFloor,
              ),
            ),
          }
        : { left: Infinity, right: Infinity },
    });
  }
  return out;
}

// ── chip edge-drag kernels (spec D6) ─────────────────────────────────────────
// Renderer twins of the main-process geometry in
// `main/state/mutations/transitions.ts` (applyUpdateTransition + tailHandleUs),
// pinned against it by transitionEdgeClampGolden.fixture.json — both legs read
// the ONE fixture, so a drift on either side fails a test. Backend validation
// stays the correctness layer; these only shape the ghost and the one commit.
// Vocabulary as over there: window [B.start, A.end], d = duration_us,
// e = extended_us, S = A.end − e (A's sacred end).

/// Tail handle of the outgoing layer: source media remaining past src_out_us
/// for media-bearing kinds; free-duration kinds and unknown durations are
/// unlimited (mirrors the mutation's null-duration tolerance).
export function transitionTailHandleUs(
  kind: string,
  srcOutUs: number,
  mediaDurationUs: number | null | undefined,
): number {
  if (kind !== "VideoClip" && kind !== "Audio") return Infinity;
  if (mediaDurationUs === null || mediaDurationUs === undefined) return Infinity;
  return Math.max(mediaDurationUs - srcOutUs, 0);
}

/// `layer`'s tail handle in timeline µs: `transitionTailHandleUs` at its
/// source out, over its rate. `mediaDurationUs` looks up a media item's
/// duration.
export function layerTailHandleUs(
  layer: LayerSummary,
  mediaDurationUs: (mediaId: string) => number | null | undefined,
): number {
  const params = layer.params;
  if (params.kind !== "VideoClip" && params.kind !== "Audio") return Infinity;
  return transitionTailHandleUs(
    params.kind,
    approximateTime(sourceOut(layer)),
    mediaDurationUs(params.media_id),
  ) / layerRateNumber(params);
}

/// Left edge = B's timeline start; A.end is pinned. Snap the DESTINATION to
/// the frame grid (never the delta), then clamp so
/// d′ = A.end − L ∈ [max(1 frame, e frames), min(len_A, len_B)] — current
/// layer spans, since this edge MOVES B without resizing anyone. `aStartUs`
/// is the chip's `leftLimitUs`: A's start, or where the transition A already
/// plays on its in-edge ends, past which B would cross A's predecessor.
/// `bEndUs` is the chip's `rightLimitUs`: B's end, or where the transition B
/// already plays on its out-edge starts, since B carries that transition's
/// incoming clip along and past it that clip would land inside A. The e floor
/// is the mutation's e′ ≤ d′ gate seen from this edge: the drag pins A.end by
/// sending the CURRENT `extendedUs` explicitly, so a d′ below the live borrow
/// would commit e′ > d′ — the ghost may never offer a target the commit
/// refuses. `soundRoomFrames` is the chip's `soundRoomFrames.left`: B carries
/// its linked sound, so L may move left no further than the sound crossfade
/// at the cut can grow. All bounds are computed in frame indices between
/// canonical boundaries (the fractional-rate discipline the mutation side
/// documents on wholeFrameDurationUs).
export function transitionLeftEdgeClampUs(args: {
  targetUs: number;
  aStartUs: number;
  aEndUs: number;
  bStartUs: number;
  bEndUs: number;
  extendedUs: number;
  soundRoomFrames: number;
  fpsNum: number;
  fpsDen: number;
}): number {
  const { fpsNum: num, fpsDen: den } = args;
  const endFrame = frameIndexRound(args.aEndUs, num, den);
  const bStartFrame = frameIndexRound(args.bStartUs, num, den);
  const minLenFrames = Math.min(
    endFrame - frameIndexRound(args.aStartUs, num, den),
    frameIndexRound(args.bEndUs, num, den) - bStartFrame,
  );
  const eFrames =
    endFrame - frameIndexRound(args.aEndUs - args.extendedUs, num, den);
  const target = frameIndexRound(args.targetUs, num, den);
  const frame = Math.max(
    endFrame - minLenFrames,
    bStartFrame - args.soundRoomFrames,
    Math.min(endFrame - Math.max(1, eFrames), target),
  );
  return timeUsAtFrame(frame, num, den);
}

/// Right edge = A's actual end; B.start is pinned. Snapped destination,
/// clamped to R ∈ [B.start + 1 frame, min(A.end + tailHandle, B.end)] — pass
/// `Infinity` tail for free-duration outgoing kinds (no tail cap; B.end still
/// binds). `bEndUs` is the chip's `rightLimitUs`: B's end, or where the
/// transition B already plays on its out-edge starts, past which A would cross
/// B's successor. The B.end term is validate's d′ ≤ len_B seen from this edge
/// (R − B.start ≤ B.end − B.start): without it the ghost would knowingly
/// offer a target the commit refuses. The tail bound floors onto the
/// canonical grid because the tail is raw media µs, not a boundary; B.end is
/// already a boundary. `soundRoomFrames` is the chip's
/// `soundRoomFrames.right`: A's linked sound borrows the same frames, so R
/// moves right no further than the sound crossfade at the cut can grow nor
/// than that sound's own media reaches.
export function transitionRightEdgeClampUs(args: {
  targetUs: number;
  bStartUs: number;
  bEndUs: number;
  aEndUs: number;
  tailHandleUs: number;
  soundRoomFrames: number;
  fpsNum: number;
  fpsDen: number;
}): number {
  const { fpsNum: num, fpsDen: den } = args;
  const lower = frameIndexRound(args.bStartUs, num, den) + 1;
  const target = frameIndexRound(args.targetUs, num, den);
  const tailUpper = Number.isFinite(args.tailHandleUs)
    ? frameIndexFloor(args.aEndUs + args.tailHandleUs, num, den)
    : Infinity;
  const upper = Math.min(
    tailUpper,
    frameIndexRound(args.bEndUs, num, den),
    frameIndexRound(args.aEndUs, num, den) + args.soundRoomFrames,
  );
  const frame = Math.max(lower, Math.min(upper, target));
  return timeUsAtFrame(frame, num, den);
}

/// The single commit a chip edge drag sends at pointerup (one undo step).
/// Distinct from `TransitionUpdateArgs`: both fields are REQUIRED — the
/// explicit pair is what gives the edges their invariant semantics.
export interface TransitionResizeArgs {
  transitionId: string;
  durationUs: number;
  extendedUs: number;
}

/// Left-edge patch for clamped target L: d′ = A.end − L with the CURRENT `e`
/// sent explicitly — that is what pins A.end (omitting it would let the D5
/// shrink routing return borrow and move A.end left: the wrong edge).
export function transitionLeftEdgeDragArgs(
  transition: TransitionSummary,
  aEndUs: number,
  newStartUs: number,
): TransitionResizeArgs {
  return {
    transitionId: transition.id,
    durationUs: aEndUs - newStartUs,
    extendedUs: transition.extended_us,
  };
}

/// Right-edge patch for clamped target R — ONE formula for the whole travel:
/// R > S grows the borrow (the one consented breach), S ≥ R returns it, and
/// R < S goes negative — a genuine tail trim of A riding the same commit.
export function transitionRightEdgeDragArgs(
  transition: TransitionSummary,
  aEndUs: number,
  bStartUs: number,
  newEndUs: number,
): TransitionResizeArgs {
  const sacredEndUs = aEndUs - transition.extended_us;
  return {
    transitionId: transition.id,
    durationUs: newEndUs - bStartUs,
    extendedUs: newEndUs - sacredEndUs,
  };
}

/// Flat (kind, direction) wire args for add/update_transition. The backend
/// REJECTS Wipe/Slide without a direction and Crossfade WITH one
/// (`parseTransitionKind`), so the pairing is assembled here once: Crossfade
/// omits direction; Wipe/Slide always carry one, defaulting to 'left' when
/// the caller has none (e.g. kind change away from Crossfade).
export interface TransitionKindArgs {
  kind: TransitionKindName;
  direction?: TransitionDirection;
}

export function buildTransitionKindArgs(
  kind: TransitionKindName,
  direction?: TransitionDirection | null,
): TransitionKindArgs {
  if (kind === "Crossfade") return { kind };
  return { kind, direction: direction ?? "left" };
}

/// Current direction of a wire kind, or null for Crossfade.
export function transitionDirectionOf(
  kind: TransitionKindView,
): TransitionDirection | null {
  return kind.kind === "Crossfade" ? null : kind.direction;
}

/// `update_transition` wire args, as assembled by the chip menu's three
/// submenus. Pure so the menu semantics get unit tests — Base UI's
/// submenu-open is hover-intent machinery jsdom can't drive, so the component
/// test stops at "the submenu triggers render" and these carry the contract.
export interface TransitionUpdateArgs {
  transitionId: string;
  durationUs?: number;
  kind?: TransitionKindName;
  direction?: TransitionDirection;
}

/// Kind pick: Wipe↔Slide keeps the current direction; switching to Crossfade
/// drops it; switching out of Crossfade takes the 'left' default — all of
/// which is `buildTransitionKindArgs`'s contract. Null = picked the current
/// kind, nothing to commit.
export function transitionKindUpdateArgs(
  transition: TransitionSummary,
  next: TransitionKindName,
): TransitionUpdateArgs | null {
  if (next === transition.kind.kind) return null;
  return {
    transitionId: transition.id,
    ...buildTransitionKindArgs(next, transitionDirectionOf(transition.kind)),
  };
}

/// Direction pick: kind rides along (the wire contract pairs them). Null =
/// picked the current direction, or the kind is Crossfade (which the menu
/// prevents by hiding the submenu — this is the belt to that suspender).
export function transitionDirectionUpdateArgs(
  transition: TransitionSummary,
  direction: TransitionDirection,
): TransitionUpdateArgs | null {
  if (transition.kind.kind === "Crossfade") return null;
  if (direction === transitionDirectionOf(transition.kind)) return null;
  return { transitionId: transition.id, kind: transition.kind.kind, direction };
}

/// Duration pick. Null = the preset already matches (the checkmarked row).
export function transitionDurationUpdateArgs(
  transition: TransitionSummary,
  durationUs: number,
): TransitionUpdateArgs | null {
  if (durationUs === transition.duration_us) return null;
  return { transitionId: transition.id, durationUs };
}

// Structured backend errors are parsed by the app-wide
// `errors/parseCommandError.ts` and rendered by `errors/formatCommandError.ts`;
// transition call sites report failures through `logMutationFailure`.
