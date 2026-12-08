// How long a new transition window may be, read by the transition edits
// (main/state/mutations/transitions.ts) and the timeline's cut gate and
// transition chips (renderer/timeline/transitions.ts), so the timeline offers
// no cut and no duration the edits refuse. Structural types: a model `Layer`/`Transition` and
// a summary `LayerSummary`/`TransitionSummary` both fit.

interface Span { id: string; t_start_us: number; t_end_us: number }
interface TransitionWindow { from_layer: string; to_layer: string; duration_us: number }

/** A µs instant's composition frame index: the caller's `frameIndexRound` at
 *  the composition's rate. Passed in because this module sits below the eval
 *  leaf both sides read it from. */
export type FrameOf = (tUs: number) => number

/** How much of `layer` a new transition window at one of its edges may take:
 *  its length less the window of the transition it already plays on the other
 *  edge. Past that the new window runs into the old one, and the clip on its
 *  far side would cross the new partner with no transition between them. */
export function roomForWindowUs(transitions: readonly TransitionWindow[], layer: Span, otherEdge: 'in' | 'out'): number {
  const held = transitions.find((t) => (otherEdge === 'in' ? t.to_layer : t.from_layer) === layer.id)
  return layer.t_end_us - layer.t_start_us - (held?.duration_us ?? 0)
}

/** The most whole frames a window at the cut `from` | `to` may take when it
 *  ends on frame `endFrame`: what each clip has left beside the window it
 *  already plays on its other edge (roomForWindowUs), counted from that
 *  window's frame. The incoming clip moves left into the outgoing one and
 *  carries the clip its own outgoing window fades into (ADR 0048), so past its
 *  share that clip would land inside the outgoing one; past the outgoing
 *  clip's share the incoming clip would cross the outgoing clip's predecessor.
 *  Counted in frames because the window is measured back from the cut and the
 *  incoming clip's room forward from where it stands: at a fractional rate the
 *  same frames span a different µs length on either side, so a µs bound
 *  refuses the whole room by a microsecond. An `endFrame` that leaves `from`
 *  no length bounds nothing here: validate refuses that (InvalidLayerRange). */
export function windowRoomFrames(transitions: readonly TransitionWindow[], from: Span, to: Span, endFrame: number, frameOf: FrameOf): number {
  const toRoom = frameOf(to.t_start_us + roomForWindowUs(transitions, to, 'out')) - frameOf(to.t_start_us)
  const fromRoom = endFrame > frameOf(from.t_start_us)
    ? endFrame - frameOf(from.t_end_us - roomForWindowUs(transitions, from, 'in'))
    : Infinity
  return Math.min(fromRoom, toRoom)
}

/** The most whole frames the incoming sound of a crossfade a picture edit
 *  carries (ADR 0177) may move left with the incoming picture clip, while the
 *  outgoing sound's end moves `endFrames` with the outgoing picture clip's (a
 *  resize that borrows or returns tail; an add moves it none): the crossfade
 *  grows by both and must still fit its two sound clips (windowRoomFrames,
 *  read for the crossfade). Negative when the end's move alone overruns the
 *  incoming sound's room (carriedCrossfadeTailRoomFrames). */
export function carriedCrossfadeRoomFrames(transitions: readonly TransitionWindow[], crossfade: { from: Span; to: Span }, frameOf: FrameOf, endFrames = 0): number {
  const endFrame = frameOf(crossfade.from.t_end_us) + endFrames
  return windowRoomFrames(transitions, crossfade.from, crossfade.to, endFrame, frameOf) - (endFrame - frameOf(crossfade.to.t_start_us))
}

/** The most whole frames the outgoing sound's end may move right while the
 *  incoming sound stays: no further than the incoming sound's room
 *  (roomForWindowUs), the `endFrames` past which carriedCrossfadeRoomFrames
 *  turns negative, nor than the outgoing sound's own media reaches past its
 *  end (`tailFrames`, tailRoomFrames). */
export function carriedCrossfadeTailRoomFrames(transitions: readonly TransitionWindow[], crossfade: { from: Span; to: Span }, frameOf: FrameOf, tailFrames: number): number {
  return Math.min(tailFrames, frameOf(crossfade.to.t_start_us + roomForWindowUs(transitions, crossfade.to, 'out')) - frameOf(crossfade.from.t_end_us))
}

/** The most whole frames a clip ending at `endUs` may grow by into the
 *  `tailUs` of source it has left past that end: the frames whose boundary
 *  still lies inside it. Counted from the end's frame, as the edits move an
 *  end, so a clip ending off the frame grid (an audio clip on the sample
 *  grid) gets the same count the edit lands. `frameFloor` is the caller's
 *  frameIndexFloor at the same rate as `frameOf`. */
export function tailRoomFrames(endUs: number, tailUs: number, frameOf: FrameOf, frameFloor: FrameOf): number {
  return Number.isFinite(tailUs) ? frameFloor(endUs + tailUs) - frameOf(endUs) : Infinity
}
