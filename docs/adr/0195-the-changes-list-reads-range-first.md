---
status: accepted
---

# The Changes list reads range first

Date: 2026-12-11

## Context

Review had two lists of one diff. The Changes tab listed entity changes
(ADR 0116) grouped by composition, and the changed ranges (ADR 0169) lived on
the ruler, the mini timeline and one bar above the list. Reviewing means
watching: "where does the film play differently, and have I seen each of
them". The list answered "which entities changed", and a range's changes were
framed only while it was focused, among rows of every other range.

Three more gaps showed when the ranges were made the list's rows:

- A range listed every entity playing in it (ADR 0169, "a range's list is
  borrowed"). The left half of a clip split at a later cut plays the same in
  every range it crosses, yet was listed by each, so four ranges each named it
  and one cause read as four.
- Nothing said which ranges the user had already looked at.
- A tack about an edit carried only a time range. The agent reading it later
  could not tell which of its edits the user meant, least of all after more
  edits moved or undid them.

## Decision

- **A changed range is a group of the Changes list,** built as a session's
  group is in the Tacks tab: a heading that says what the range is (its
  line), then its actions as icons at the heading's end — its open tacks, a
  new tack, confirmed (an empty ring unconfirmed, a ticked ring confirmed:
  two shapes, so the state reads without comparing shades); under it a line
  with where it starts and the names of the changes that make it, and a pill
  counting them. The ranges of the timeline on screen are listed in time
  order, unnumbered (the ruler and the bar place them). Focus and opening are
  two things. A press on a heading focuses the range (ADR 0169's range
  focus), as a band pressed on the ruler does: its band washes and a scrubber
  opens under the heading, the range's own play span drawn across its width,
  so a long film's few seconds can be scrubbed frame by frame; a double press
  plays it. The pill opens the group onto its changes, as many groups as the
  user opens; a change focused from the timeline or stepped to opens its group
  too, and the pill closing that group hands the focus back to the range.
  Open, its changes are the group's rows, at the list's own inset; a press on
  one steps to it, Esc steps back and then lets go. The way to the neighbours
  stays the bar's above the list, which also plays the focused range and can
  hide the confirmed ones.
- **A row lists the range's causes, not every entity playing in it.** Main
  marks, per range, the listed layers that play in it the same on both sides
  (`ChangedRange.same_ids`), compared piece by piece with the comparison the
  alignment uses, aligned from the range's start or from its end. The causes
  are the range's own changes less those (`rangeCauses`); they are its rows,
  what a step walks and what the range outlines. The same comparison classes
  the range (ADR 0169): a title laid over a clip trimmed elsewhere is an
  addition, green, not a modification. Twins pair one to one, so a copy laid
  over its original is a cause of its range. A range keeps its own
  changes when every one plays the same (a range made by a shared kind alone).
  The rest go unmentioned there: each is listed where it does make playback
  differ (or among the changes that play the same), and the range outlines only its
  causes, so nothing on screen points at them. A change that is a cause of
  several ranges is listed in full under each and names the others by where
  they start, as
  badges on a line of their own inside its row (an arrow and the timecode,
  the tooltip saying "This change also affects 00:00:10:30"),
  which open it there; beside the row's text they would take its width.
- **A shared kind is a row of each range it is a cause of.** A role's gain,
  a composition's track order and a Motif's files make every range they play
  in differ, so they are listed under those ranges with a badge saying how
  far the edit reaches: Global for a gain or an order, Source for a Motif's
  files (an edit of the package, wherever it is used). A shared kind is a
  cause only where a use of it plays on both sides (a new use is the new
  layer's change), and a track reorder only where two tracks it reorders
  both play; a gap's cause is the changed layers at its later edge, else its
  earlier one.
- **The rest of the list closes it.** After the ranges, each other timeline
  with ranges to confirm has a line counting them that opens it (the film, or
  a Group); the agent view shows only the film, so there the line leaves it
  for the editor. A Group's range asks for no confirm of its own when every
  cause of it is a cause of a range of the film and the film's changed
  ranges together cover the Group's full stretch on both sides. Main
  projects those ranges through Group placements in source time. Partial
  coverage leaves the whole Group range to confirm (`reviewObligationRanges`). In the
  Group it is still listed and on the ruler, saying it is confirmed with the
  film, with no ring; the stat, the confirm key and the walk to the next
  range to confirm pass it. Then come
  other timelines' changes that make no range, by composition, then the
  list's end behind a
  hairline: a line counting this timeline's changes that are a cause of no
  range and that the user sees outside playback (names, markers, the media
  pool, a lock or switch) with a text switch that shows them under it,
  closed until asked for or until one of them is focused from the timeline,
  since they hold little to review; a line counting the structure edits
  leave, which no range has as a cause and no one reads row by row (a
  split's pieces, a clip only displaced, links, tracks and a Group's
  composition added or removed; main marks them `Change.structural`), so a
  pause cleanup does not bury a rename under its pieces, and a timeline
  with only such changes left gets no section; the retention note. Lines,
  not a group, so none reads as one more range. A structural change takes no
  focus and no cut mark and is not counted by a Group's line.
- **The stat counts the ranges left to confirm.** The toolbar's `+ − ~`
  figures count this timeline's Review ranges not yet confirmed, by the class
  their headings show, bare (their tooltips name the class); a confirm takes
  one off, so the figures are the review's progress. Changes that make no
  range are not in it (nothing of theirs to watch). Once every range here is
  confirmed the stat says so in words, and how many are left on other
  timelines. The tab's badge counts the ranges left to confirm across the
  project, as the timelines' lines do (a Group range the film covers is not
  one); with no range it counts the changes the list shows as rows. Once
  none is left the badge is a tick and Approve all takes the primary style:
  approving is what is left, and stays the user's press. The confirmed
  ranges' bands fade on the ruler and the mini timeline.
- **A range speaks of playback, a change of its thing.** A range and the
  changes that make it are classed by one comparison, baseline against now,
  on two units, and often differ: a cut point is less film made by trimming
  clips, a title laid over a trimmed clip is more. So they share the class
  hues (the ruler band and the clip mark stay one colour system) but not the
  words, and the change's badge keeps Added, Removed, Modified. A range that
  changes the film's length says how much, verb first: "Cut 1.0 s",
  "Inserted 1.5 s" (删减、插入). One in place says what plays differently,
  picture or sound when only one does, then the stretch's length as a span:
  "Picture added · 1.5 s", "Sound removed · 3.0 s", "Content changed ·
  3.0 s → 4.0 s" (增加画面、移除声音、更改内容) — seconds after a verb would
  read as an amount. A heading shows its head in its class hue until it is
  confirmed, so the coloured headings are what the stat counts.
- **A focused range is one column down the timeline.** Its wash runs from
  the ruler's band through the marker and Review rows and the drop strip to
  the last track, as a range is a stretch of the film's clock and every row
  shares that clock. It is drawn once on the Time mark overlay, as a tack's
  range is: a piece per row rounded each edge on its own and stepped at the
  seams. Its edges are the ruler band's and the clips', `[start, end)` on the
  clock, not a Time mark range's, which runs on by its end mark's width.
- **A focused change shows on its own clips alone.** Its outline, its ghost
  when removed, or a "before" frame where a modified clip was; no wash across
  the lanes for its stretch of the clock, which the ruler's ranges already
  carry and which would read as a range of its own. The timeline still
  scrolls to it. A removed clip whose lane is gone keeps its footprint wash,
  having no ghost to show it.
- **A hover points at one thing.** A change row under the pointer outlines
  its clips and raises, on the ruler and the mini timeline, the bands of the
  ranges it makes differ (`rangeMadeBy`: its causes, or every range a shared
  kind plays in), never every range its clip plays across. With its range
  open it raises none: that range already washes, and the badges name the
  others. A badge under the pointer raises the one range it names, and a
  range's heading its own band. A focused change selects the same ranges.
- **A focused change shows itself in A/B Roll.** A change focused from the
  list (a row, or a step inside a range) unfolds the hidden lane its clip,
  ghost or old place sits on, as Locate's inline reveal does but selecting
  nothing and seeking nowhere. A range as a whole unfolds nothing: it is a
  stretch of the film, read on the ruler. Letting the focus go folds that
  lane again, unless another reveal has taken its place. One lane at a time,
  as the reveal is.
- **Confirmed is a mark main holds, derived on read.** The ring on a range's
  heading marks it, as does the confirm key (`toggleConfirmChangedRange`,
  Alt+Enter) on the focused range; on a confirmed range either takes the
  mark back. Confirming the focused range moves the focus to the next one
  left to confirm, in time order, past the last the first, or lets go when
  none is left. A play never
  marks it, however far it runs: an editor watches a stretch again and again
  for its feel, and one watch is no judgement. The
  mark records what plays in the range as a tack records its range (ADR 0117),
  and where the range stood in the baseline. It holds while a range stands
  exactly there and plays the same: an edit inside, a change that widens it, a
  cut that takes more of the baseline makes it unconfirmed, and an undo of that
  edit makes it confirmed again. A gap or a cut at the film's end plays no
  layer to follow, so its mark holds while a range with its baseline span
  keeps its length and still plays nothing where it now starts: an earlier
  ripple moves it without taking the mark. Marks are runtime state of the Review baseline:
  not in the project, not recorded, allowed under the history lock, and a new
  baseline (approve all, a re-pin, a reset) drops them all. Updates applied
  to every snapshot keep the marks and recheck playback. A mark moves the
  view's content revision but not its version, so a reader takes a view of the
  same version whose content revision is later.
- **A tack opened from a range keeps the range's changes.** Tack on a range's
  heading opens the new-tack card over the range (a cut point: the cut). The tack
  it becomes keeps that range as it was then, and its causes as facts (entity
  key, class, details and a removed one's name), on `project://tacks` as `review`. Main reads them from its own Review
  state at creation, by the range's span; a range that changed meanwhile adds
  nothing and the tack is a plain one. The record never changes after: it is
  what the user meant, whatever happened since. A range's head counts the
  open tacks placed over it, whoever opened them and however.

## Consequences

- An agent reading a user's tack about an edit gets the edit itself, and the
  user writes about what they watched without naming it.
- The Changes list is read the way review is done: watch a range, look at
  what made it, mark it, write about it, go to the next.
- ADR 0169's "a range's list is borrowed, never computed" holds for which
  changes a range lists; which of them are causes is computed.
- `same_ids` costs a second comparison over each range's pieces after the
  alignment. Ranges are few and short next to the timeline, and the slices
  are the alignment's own.
- A confirmed mark is replayed against every review view read, one replay per
  mark whose baseline span matches a range; replays are cached per timeline
  like a tack's.
- Not in this decision: playing a range as the baseline had it, alone or
  beside the current one. A range row is where that control will go.

Rejected: a reference to a change in another range drawn faint (read as a
passive change, though that range does play it differently); @-mentions of
changes and clips in a tack's text (the range already names what the tack is
about, and mentioning anything would ask for mentions of media next); a
confirmed list kept by the renderer, matching ranges by their spans and change
ids (an edit of a value inside the same clips kept the mark); a link from a
tack to the range it came from, resolved again on each read (the range is
recomputed on every commit, and the user meant the edit as it was).
