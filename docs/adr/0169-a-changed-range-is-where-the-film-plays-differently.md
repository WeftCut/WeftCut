---
status: accepted
---

# A changed range is where the film plays differently

Date: 2026-11-16

## Context

The entity diff (ADR 0116) lists what an agent touched, and the mini timeline
painted each change's footprint as a band. That band answered "where should I
watch again" with entity data: a ripple painted every displaced clip as
modified, a removal had no current place and its baseline footprint overlapped
what slid in, and a picture track rippled without its music read as clips that
merely moved. Text diffs avoid the first problem by aligning lines, but a
timeline has parallel tracks whose relative time is content, so aligning one
track at a time would hide desync. Once composited, the film is
one-dimensional: what plays at each instant already holds every track's
relative timing.

## Decision

- **Review compares what plays, aligned as a sequence.** Each composition, on
  both sides, becomes slices over which the same layers and transitions play,
  split where a layer's playback can change (its ends, fades, keyframes, a
  Group's own slices). A disabled layer, a layer on a disabled track or a muted
  audio layer is in no slice. Switching one off removes its contribution.
  Two stretches play the same
  when the same things play on the same content time, picture in track order
  (which stacks it) and sound in none (a mix has no order, so a sound moved
  to another track plays the same), with equal values where they affect
  playback — the content signature a tack also records (ADR 0117), with
  no entity identity, so a razor split or a copy of a clip plays the same. A
  thing is its kind and what it plays, at every Group depth: a medium by its
  file's content hash (by its id while the hash is pending; a hash landing
  between the two sides is no change), a Group by its composition, a Motif by
  its revision. A text, a colour and a still image play on their own clock,
  not on content time: an image is still unless its probe found more than one
  frame, a duration a placement keeps, or the APNG container. Equal stretches are matched in order on both
  sides; a tie between equal content prefers the same entity, then the least
  displacement. Times compare exactly in µs.
- **Each input carries its own transition.** Compare the direction, kind,
  duration and phase on the content being faded. Picture transitions require
  both inputs. An audible side of an audio crossfade keeps its envelope even
  when the other side is muted. Each copy in the mix counts once. A role
  contributes its gain. Labels, editing metadata, disabled effects and effect
  ids do not contribute.
- **What stays unmatched between two matches is a changed range**, classified
  by its sides: `removed` where nothing plays now (a cut point when it has no
  width), `added` where nothing played. Where both sides play, each side's
  layers are paired with what plays the same on the other, one to one and by
  what plays, never by which layer plays it: `removed` when only the baseline
  has layers left unpaired (a lift over a music bed, a clip's tail trimmed off
  over one), `added` when only the current side has, else `modified`. A
  stretch whose layers moved apart (below) stays `modified`. An entity
  change's own class never decides: a trim is a modified clip and a removed
  second of picture, and a razor split leaves a range's class and edges as
  they were. Silence lengthened or shortened is a `gap` range. Where nothing
  played, each stretch that plays now is its own addition. A cut point is the
  comparison's result — where baseline content stops matching — not a seam
  inferred from neighbours, which ADR 0116 still forbids in the entity diff.
- **A modified range qualifies its sync.** Where the layers playing in it
  moved by different amounts, it states the largest spread, the sound's lag
  against the picture when all sound moved as one and all picture as one, and
  that sound's role; when what plays apart is all picture or all sound, it
  says which, so it never speaks of sound where none is. Bound sync is broken (`sync_bound`) when members of one
  link, or dialogue and picture, play apart. Displacement follows content:
  each layer is followed to where the other side plays what it plays,
  whichever layer plays it there (the same layer first, then the nearest),
  and a layer answers for a stretch of its content once, so a copy laid over
  its original is not the original. A colour, a text or a still has no
  source to follow; its pieces are looked for as far off as the followed
  content, or any such layer, went. A range is *out of sync* only
  (`only: 'sync'`) when everything playing on either side plays with the
  same values somewhere on the other, and so does every transition, save
  baseline content gone at the onset of the desynced stretch, within the
  offset: the hole the rest closed up over. A residual is compared piece by
  piece between slice edges and between the edges of what content went
  where, so its ranges do not depend on where a layer was razor split.
  Adjacent pieces join only when they state the same sync. This qualifies a range the alignment
  already found; it changes neither the alignment nor the classes.
- **A range's list is borrowed, never computed.** A range lists the entity
  changes that play in it (layers, transitions, role gains, a composition's
  track order, and what a Group shows there), whoever made them (ADR 0197). A
  match to another copy can leave the unchanged original in a residual.
  In that case the range borrows the displaced change crossing it. A
  range with no entity change is a bug
  in one of the two comparisons and is logged, never skipped. Which of those
  changes make the range play differently is computed (ADR 0195): a listed
  layer that plays the same in it on both sides (`same_ids`) is no cause of
  it.
- **The range diff replaces the entity band** on the mini timeline and is drawn
  on the editor's ruler: a range is a stretch of the film's clock, and the
  Review lane stays the agent's tacks. A loose desync (out of sync only, no
  bound sync broken) is drawn as one fact: a dashed foot only, the ruler's
  body left to its ticks, with a light wash under the pointer or the focus;
  every desync marks its onset with a tick, and with ⇄ where the
  ruler has room. The mini timeline's band is too thin to say more and draws
  every modified range alike. A press there still scrubs; the hover names the range.
- **A range is reviewed as a whole.** A double press on the ruler, or a press
  on the mini timeline's band, focuses the range itself, not one of its
  changes; after every recompute it is found again by the changes of its own
  it shares (its layers and transitions, never a composition's track order or
  a role's gain, which every range they play in lists; most shared, then
  nearest span) and goes when none is left. It is the film's, not a row's: it
  stays while the bands of the timeline on screen paint it, whichever tab the
  panel shows, and goes with another timeline. In the Changes tab the focused
  range is the list's open row, which holds its controls (ADR 0195). In the
  Activity tab the panel heads
  its framed rows with one flat bar: play, the range's line, which of the
  timeline's ranges it is between the way to its neighbours; a press on that
  count (or Esc) goes back to all of them. With no
  range focused the bar stays, in the tab whose list the bands paint: how
  many ranges the timeline on screen has and how long they run now (a cut
  point counts and adds no time; cut points alone are named as such), Review
  to start, and the walk from the playhead. It is the one place that count
  and length are told, and they are the walk's own list. In a Group's
  timeline it names the Group's own and offers the film's, which opens the
  root timeline: the root's ranges hold what every Group shows. A press on
  a framed row points at that change with the range kept as context; Esc
  steps back, then lets go. Alt+↑/↓ walk the ranges of the timeline on
  screen without wrapping, and unlike a focus they seek: the playhead parks on
  the range's start, a cut point on the cut. A walk names where it landed (or
  that none is left that way) in the status line and leaves the panel as it
  is. Shift+Space (and the bar's play or Review) plays the focused
  range; with none focused it focuses and plays the one left to confirm
  (ADR 0195) under or after the playhead, past the last the first, or with
  all confirmed any range so found. A play runs from 1 s before the range to
  0.5 s after (a cut point 2 s either side); the transport pauses there, any
  play, pause, seek or scrub drops that stop, and in and out points are left
  alone.
- **The agent view watches the film.** It has no timeline tabs nor preview
  lock, so while it holds the window its preview, mini timeline, bands and
  walk are the root's, whatever the editor focused or locked; leaving it
  finds the editor as it was. Its Jump carries an item inside a Group out
  through the placement that plays it, to the first moment the film shows any
  of it; an item the film shows none of has no Jump.
- Clip marks, the change list and the entity stat stay with the entity diff:
  every change keeps its mark, its row and its class. A mark and a row are as
  loud as the ranges that list the change: a solid edge where a changed range
  does, a faint hairline where none does (displaced only, or a change with no
  playback effect: "plays the same") or only a loose sync range lists a
  modified change ("out of sync only"): the clip itself plays what it did, and
  the ruler already marks the relation. Weight is read from `change_ids`,
  never from time overlap, and never hides, reorders or counts a change. The
  stat counts entities only, like the list under it; ranges are counted on
  the range bar. Removed clips keep a track ghost only where
  their track is empty now. A selected activity's ranges are found between its
  own snapshots and placed where that content plays now.
- Not on MCP yet.

## Consequences

- A ripple across every track reads as one cut point; desync reads as one
  modified range over the whole stretch it affects, stating the offset. A
  music bed that starts before a rippled hole stays put by ripple's rule, so
  the tail after the cut reads "Out of sync · Music 2.0 s later than
  picture", drawn quietly unless the bed is linked to the picture or is
  dialogue. A razor split inside a desynced stretch leaves its ranges as they
  were.
- Another file placed under a layer's own id is other content: where it
  plays there is nothing of it to be out of sync with, and the stretch reads
  as picture removed, changed and added.
- A change to a layer that is switched off, or on a track switched off, is
  listed and plays in no range. The same holds for edits to a muted audio
  layer. Track and role mute and solo are monitoring preferences outside
  review (ADR 0115).
- After a clean ripple the clips that slid keep a faint edge that says they
  play the same, not the solid edge of a clip that changed; Revert all still
  moves them.
- A razor split, or reused material playing the same, is no range while the
  entity list still lists the new layer. So is a clip placed again from a file
  imported twice, and a still image placed from another offset.
- The comparison reads the model: a file overwritten outside the app keeps the
  hash its item records (ADR 0153), so it is no range; the pool reads it as
  changed. An animated WebP probes as a still one does (no frame count, no
  duration), so it reads as still, as its placement does, though the renderer
  loops it.
- A Motif edited inside a Group is a range wherever the Group shows it. A
  stretch where an edited Motif plays is never out of sync only.
- Two diffs answer two questions and can disagree by design: a Group whose
  changed part is trimmed away has a "contains changes" badge and no range on
  the outer timeline.
- Each snapshot reuses its composition timelines. When every slice on the
  smaller side has a complete match in order on the same entities at the
  same displacement, alignment takes a linear pass. Ambiguous repeats
  require searching for the best ordered chain of matching stretches.

Rejected: per-entity "moved only" as a fourth stat or class (misses desync,
contradicts 0116's classes); a toggle between the entity band and range band
(one place, two meanings); entity-id signatures (a razor split reads as added);
a frame tolerance (hides sub-frame desync; uniform shifts are already
unchanged); a strip in the Review lane (a second meaning in the tacks' row, and it took
the chips' room); a fourth "desync" class (out of sync only is a qualifier on `modified`,
defined only once the alignment has fixed both sides of a range, by following
each layer's identity to where the other side plays its content; the two
sides alone do not give it); a range focus that points at its first change
(a range of five changes named one); aligning each track on its own (hides a picture
rippled without its sound); the range count beside the entity stat (two units
in one row read as related figures, and it repeated the bar's "3 of 15").
