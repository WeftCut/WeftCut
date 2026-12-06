// How long a new transition window may be, read by the transition edits
// (main/state/mutations/transitions.ts, which count it in frames) and the
// timeline's cut gate (renderer/timeline/transitions.ts, in µs), so the
// timeline offers no cut the add refuses. At a fractional rate the µs reading
// can withhold a cut at exactly the bound by a microsecond, never offer one
// past it. Structural types: a model `Layer`/`Transition` and a summary
// `LayerSummary`/`TransitionSummary` both fit.

interface Span { id: string; t_start_us: number; t_end_us: number }
interface TransitionWindow { from_layer: string; to_layer: string; duration_us: number }

/** How much of `layer` a new transition window at one of its edges may take:
 *  its length less the window of the transition it already plays on the other
 *  edge. Past that the new window runs into the old one, and the clip on its
 *  far side would cross the new partner with no transition between them. */
export function roomForWindowUs(transitions: readonly TransitionWindow[], layer: Span, otherEdge: 'in' | 'out'): number {
  const held = transitions.find((t) => (otherEdge === 'in' ? t.to_layer : t.from_layer) === layer.id)
  return layer.t_end_us - layer.t_start_us - (held?.duration_us ?? 0)
}

/** The longest window an overlap-placement add may open at the cut `from` |
 *  `to`: each clip gives what the window on its other edge leaves. The
 *  incoming clip moves left into the outgoing one and carries the clip its own
 *  outgoing window fades into (ADR 0048), so past its share that clip would
 *  land inside the outgoing one; past the outgoing clip's share the incoming
 *  clip would cross the outgoing clip's predecessor. */
export function overlapPlacementMaxUs(transitions: readonly TransitionWindow[], from: Span, to: Span): number {
  return Math.min(roomForWindowUs(transitions, from, 'in'), roomForWindowUs(transitions, to, 'out'))
}
