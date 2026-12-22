---
status: accepted
---

# A screen recording is constant frame rate by construction

Date: 2026-12-10

It builds on ADR 0037/0038 (the frame grid), ADR 0151/0153 (files under
`Media/`), ADR 0155 (guarded ffmpeg children) and ADR 0156 (no silent
outcomes).

## Context

The editor places media on a frame grid and reads a file's rate from
`r_frame_rate`. A screen is not a camera: Chromium's capturer delivers a
picture when the screen changes, not on a clock
([note](../notes/screen-recording-capture-2026-12-10.md)).

- An idle 1080p display delivered 39 pictures in 10 s on Windows and about one
  a second on macOS. With motion, the gaps between pictures still spread from
  17 ms to over 100 ms.
- Encoding each picture at its own capture time (what `MediaRecorder` and a
  timestamp passthrough do) gave files the import read as `355/12` and
  `60000/1001`, with 51–275 distinct packet spacings in 30 s.
- The fragmented MP4 a recorder can append to imports with no frame count.
- Hardware H.264 is refused above some sizes (1440p60 and 4K60 on the Windows
  bench), and at 4K60 every encoder tried fell behind.

## Decision

1. **Frame times come from the grid, never from the capturer.** The recorder
   owns slot numbers at the chosen rate (30 or 60). A picture takes the slot
   nearest its arrival; an empty slot repeats the picture before it; a Worker
   timer settles slots no later picture can take, so the count holds while the
   window is hidden. Frame `n` is stamped by the shared `frameTimeUs`.
2. **An overloaded encoder costs pictures, not time.** When the encode queue
   is over its bound, the new picture is skipped and the slot repeats. The
   file keeps its length and rate; the skipped count is reported.
3. **The encoder is asked before it is used.** Hardware H.264 first, then
   software, each through `isConfigSupported`; with neither, the recording is
   refused before a byte is written.
4. **The file is staged, then finished.** The page appends a fragmented MP4 to
   a temp file through main. Stop runs one guarded FFmpeg pass copying video into a
   plain MP4 with its index first, and the result enters `Media/` under a new
   name. A failed finish keeps the staging file and names it.
5. **The recording is imported media.** It goes through the normal import; no
   clip is added, and no project state knows it was a recording.
   *Amended by ADR 0202: with Place on timeline on, one commit after the
   import puts it on a fresh top track.*

## Consequences

- A recording is exactly `duration × rate` frames with one packet spacing on
  all three platforms, and the project never sees a variable-rate file from
  this path.
- A still screen costs repeated frames. They encode to almost nothing, so no
  dedupe is done.
- A picture is shown up to half a frame from its capture time. Audio, when
  enabled, uses the same slot clock. Each input (system sound, microphone)
  reaches the Worker as its own track's timestamped packets; the Worker
  converts each to the recording's layout and to 48 kHz, places it by its
  timestamps and sums the inputs at their own level, clipping at full scale.
  A Web Audio mix is not used: its packets carry arrival times, and that
  jitter made the Worker drop sound under load. Each active segment starts
  at the first picture or Resume and ends at its final slot boundary. Sound
  captured before that boundary reaches the Worker tens of milliseconds after
  Pause or Stop, so the segment stays open until every input has reached the
  boundary, at most `RECORDING_AUDIO_MAX_LAG_MS`. The Worker trims overlaps and fills gaps with silence, writing signed 16-bit
  PCM beside the staging video. The finishing pass encodes this track as AAC.
- A recording without picture (Video off) keeps the slot clock and
  encodes no frame: the clock starts at Start instead of the first picture,
  so pauses and the sound's length follow the same rule, and the finishing
  pass encodes the PCM alone as MP3. System audio has no such path: Chromium
  gives it only with a display or window capture.
- A pause is the slot clock stopped, not a gap in the file: no slot is claimed
  while paused, the next slot follows the last, and its frame is a keyframe
  showing the newest picture the still-open capture delivered. Audio must stop
  on the same clock.
- A crash loses nothing already appended: the staging file plays as it is.
- The status log row carries the encoder kind and the repeated, skipped and
  fitted counts, so a recording that looks choppy explains itself.
