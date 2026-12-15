---
status: accepted
---

# A tack is outdated when its range plays differently

Date: 2026-10-17

## Context

A tack is a review comment on a stretch of the film, and the one question it
must answer is whether what it comments on is still what plays there. Per-end
clip anchors remembering the clips on two tracks missed most of what changes a
range (other tracks, content added or moved out, transitions, Group
contents), outdated a tack over a trim of a clip's far end, and needed three
placement states. Comparing the layers a range covered by layer id fixed
those but read a razor split as a change: the right half is a new layer
playing the same frames, which Review (ADR 0169) already reads as no change.
Holding the whole project as it was at creation and aligning it with the
current one on every read is Review's full cost per tack per commit; tracking
each edit makes an edit and its undo two paths to one project that could read
differently.

## Decision

- **A tack anchors to content, not to layer ids.** At creation the store
  records the range's content signature, the one Review compares: for its
  composition, what plays in the range (picture in track order, sound in
  none, nothing switched off: ADR 0169), each layer by kind and
  content (a medium by its file's content hash, by its id while that is
  pending; Group composition; Motif and its revision; a text or colour by
  kind) on the same content time (a text, a colour or a still image on its own
  clock instead, ADR 0169), with the values that affect playback
  from the range's start, the transitions playing there, role gains, and what
  each Group shows over the stretch it shows. Stretches compare across both
  sides' boundaries, so pieces that continue one another's content and values
  play as one. A razor split is no change. Tacks and Review share
  `state/playbackComparison/`.
- **Status reads the record against the current project only**: *current*
  while the range, where it now sits, plays what it recorded; otherwise
  *outdated* (changed, or nothing of it plays there). Never latched, never
  derived from the edits between: an edit then its undo, or a move and a move
  back, read current.
- **The range keeps its length and moves with its content.** Content with a
  source is found by the layer it was recorded on while that layer still shows
  the content time the covered part started on; else by the same content in
  the tack's composition, nearest where it played — a file imported again
  shows the same content. A text or a colour is found by its layer id, and a
  still image by its layer id then by its content, displaced along the clock
  (from its start or its end) under which more of it plays what it played,
  then the smaller move — Review's two displacements for these kinds. The
  first participating layer in track order that the range covers and that
  is found places the range, in µs without frame snap, and into another
  composition too, as a clip moved into a Group takes its anchored markers.
  If nothing is found, the range stays where it was recorded; a tack whose
  composition is gone is listed, outdated, and cannot be located.

## Consequences

- `TackView.follows` names the layer the range moves with now — after a split,
  the half that plays the covered start — or null. `affected_tacks` reports
  `moved` or `outdated`; `tacks_to_review` lists the client's open outdated
  tacks.
- A clip moved to an empty track plays the same if its stacking order stays
  the same. A transition follows the content it fades, including which side
  fades in or out, the kind, duration and phase. Reassigning a fade to
  different content can change playback even when its timing stays fixed.
- A change under an opaque upper layer still outdates a tack: the comparison
  is of the model, not of pixels.
- A text or colour with no keyframes or presets plays the same at every
  offset, so Delete start and a tail trim leave the same layer and a tack on
  it stays where it was in both.
- A tack over pure gap follows nothing and is outdated as soon as anything
  plays there, including content carried in by an upstream ripple.
- The record holds the layers it covered and nothing else of the project, so
  it does not grow with later edits.

Rejected: anchoring each end to a clip (misses other tracks and added
content); comparing by layer id (a razor split reads as a change); holding the
creation-time project and running Review's alignment per read (its cost on
every tack and commit); updating tacks per edit (status would depend on the
edit path); a placement rule for gap-only ranges; a pixel comparison.
