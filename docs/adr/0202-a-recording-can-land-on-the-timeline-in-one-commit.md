---
status: accepted
---

# A recording can land on the timeline in one commit

Date: 2026-12-22

It amends ADR 0194 decision 5 ("no clip is added").

## Context

A recording went to the media pool only, so its length showed nowhere while it
ran and a voiceover had to be dragged onto the timeline afterwards. Putting the
take on the timeline as it records raises two questions: what the timeline
shows while the file does not exist yet, and when the project changes.

Writing a clip at Start and growing it as the take runs would put a layer on
media that is not in the pool, change the project every frame or every second,
and leave a half-made clip behind when the recording fails, is cancelled or its
project closes. The media drop path spawns a track and adds the clip in two
commits, and `add_media_layer` pairs a video's sound in three more, so reusing
them would give several undo steps for one take.

## Decision

1. **Placement is opt-in.** The Record dialog's **Place on timeline** switch is
   off by default and is remembered in localStorage with **Play timeline while
   recording**, a habit of the machine rather than an app setting. With it off
   a recording behaves as before.
2. **The destination is fixed at Start.** It is the composition being edited
   and a frame-aligned start time, prefilled from the playhead and editable in
   the dialog. Switching tabs or moving the playhead during the take does not
   change it.
3. **The placeholder is view-only.** While the take runs, the target
   composition's timeline draws a row at the top whose width is the recorded
   time the recording store already keeps; during a countdown it draws an
   insert line at the start time instead. Nothing reaches the project, its
   history or a save.
4. **One commit at the end.** After the normal finish and import, one
   `place_recording` commit adds a fresh top track, the clip and, for a video
   with sound, its paired audio and link on that track. It is one undo step,
   labelled with the recording's name; undo leaves the file in the media pool.
   A target composition deleted during the take, or a different project by the
   end, leaves the file in the pool with a warning row.

## Consequences

- A failed, cancelled or discarded take leaves nothing on the timeline to
  clean up: the placeholder is renderer state and goes with the recording.
- The placeholder costs one animation-frame loop that writes the row's width
  when it changes by a whole pixel; the track tree does not render for it.
- The clip appears only when the file is imported, a moment after Stop, where
  the placeholder stood.
- `add_media_layer` and the media drop keep their commit counts; only this
  path is one entry.
