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
shows while the file does not exist yet, and when the project changes. Reading
a voiceover against the timeline raises three more: how playback starts with
the recording, what happens when playback and capture compete, and where the
voice lands, since the speaker and the microphone each add latency.

Playback and display capture compete for the same machine. A contention study
(local maintainer notes, 2026-12-20) found the recording file intact in every
take, but where playback already stalled the display capturer delivered fewer
pictures, in one take a 29 s freeze; pausing playback gave the capture back
within a second. Playback start is asynchronous (the preview's audio prepares
before the clock runs), so it cannot be scheduled to cross a moment exactly.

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
   end, leaves the file in the pool with a warning row. The command returns
   the spawned track, which the timeline reveals as it does a dropped clip's.
5. **Play timeline drives the transport for the take.** It is offered only
   while the preview draws the destination, since the one transport plays what
   the preview draws; switching the preview was rejected as surprising. Start
   stops playback and seeks one count before the destination (0 at the
   earliest); playback starts at the count's start, or within it for a
   destination nearer 0 than the count, or with the clock without a count.
   Pause, Resume, Stop and Cancel follow the recording; a cancelled count
   restores the playhead. Once anything else stops playback (the user, the
   material's end, a failure, the guard) the take lets go and never restarts
   it. The editor does not minimize, whatever the setting says: a minimized
   editor is throttled and shows nothing.
6. **The guard stops playback, never the recording.** The underrun
   indicator's store lighting while a placed take records against playback
   stops playback, adds a line to the work pill's row and one warning row. It
   acts on the store's off-to-on edge only. The tracker resets the indicator
   when a play session starts, so an episode left from before the take's
   playback cannot fire it; an episode lit during the count is acted on when
   the clock starts. No start-up grace is added: the store does not tell a
   priming ring from a real stall, and the study's stalls were sustained, not
   transients of the first frames.
7. **The take is aligned by measurement, not by scheduling.** When playback
   starts playing, the transport's audio clock anchor gives the moment its
   rendering reaches the destination, in the page's `performance.now()`; the
   Worker posts slot 0 as epoch milliseconds, since its time origin differs
   from the page's. A take that records the microphone starts at destination + (clock start −
   crossing) − (output latency + input latency): output latency is the audio
   context's `baseLatency` + `outputLatency`, input latency the microphone
   track's `latency` setting, each 0 where the platform does not report it.
   This compensates device latency the app cannot remove. A start before 0
   trims the head through `place_recording`'s `srcInUs`; a start between
   frames goes to the next frame and trims the remainder, since layer edges
   sit on the frame grid. A take paused, or playback stopped, before the
   crossing, and a take without the microphone, land at the destination:
   system sound alone is no voice answering the timeline, and on Windows its
   capture leaves out the app's own output altogether.

## Consequences

- A failed, cancelled or discarded take leaves nothing on the timeline to
  clean up: the placeholder is renderer state and goes with the recording.
- The placeholder costs one animation-frame loop that writes the row's width
  when it changes by a whole pixel; the track tree does not render for it.
- The clip appears only when the file is imported, a moment after Stop, where
  the placeholder stood.
- `add_media_layer` and the media drop keep their commit counts; only this
  path is one entry.
- The alignment is as good as the platform's latency reports. Where a
  latency reads 0, the voice lands that much late. Each resume after a pause
  restarts playback, and the time it takes to start again is not measured.
- A stalling preview stops playback for the rest of the take; the user may
  play it again by hand, and the guard leaves that playback alone.
