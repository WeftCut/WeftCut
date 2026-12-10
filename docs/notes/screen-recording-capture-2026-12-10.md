# Screen capture into WebCodecs: what the capturer delivers and what a slot pump makes of it

Probe, 2026-12-10. Question: can `getDisplayMedia` + WebCodecs + mediabunny
produce a constant-frame-rate MP4 on every platform, including while the
recording window is minimized? **Answer:** yes, when frame times come from a
slot clock and not from the capturer. Passing capture timestamps through fails
everywhere.

## Probe and environment

- Electron 44.11.3 (Chromium 152), mediabunny 1.65.2, ffmpeg 8.1. A standalone
  Electron app: `desktopCapturer` source → `getDisplayMedia` →
  `MediaStreamTrackProcessor` read in a Worker → H.264 High `VideoEncoder` →
  fragmented MP4 → `ffmpeg -c copy +faststart`.
- Two pumps. **Slot:** a picture takes the nearest slot of the chosen rate, an
  empty slot repeats the previous picture, a Worker `setInterval` settles
  overdue slots. **Passthrough:** each picture is encoded at its capture time.
- Every file was checked with ffprobe before and after the remux: frame count
  against `duration × rate` (±1), distinct packet spacings, `r_frame_rate`
  against `avg_frame_rate`, three seeks.
- Hosts: Windows 11 (i5-13400, RTX 3050, 1920×1080 at 110 %), macOS (M1, 8 GB,
  2560×1600), Linux X11 (2 cores, no GPU encoder, 1920×1080). "Motion" is a
  full-window animation; "4K" is a canvas stream, since no host has a 4K
  display.

## Result

| Case | Windows | macOS | Linux |
|---|---|---|---|
| Display, 30 fps, idle, 10–60 s | CFR | CFR | CFR |
| Display, 60 fps, motion, 60 s | CFR | CFR | CFR |
| Display, 30 fps, window minimized, 400 s | CFR, 12 000 frames | CFR, 12 000 frames | CFR, 12 001 frames |
| Window source, 30 fps | CFR | CFR | CFR |
| Window resized while recording | CFR; frames change size | CFR; frames change size | not run |
| Display scaled to 720p, 60 fps | CFR | CFR | CFR |
| 4K, 30 fps | CFR, hardware and software | CFR | not run |
| 4K, 60 fps | CFR; about 5 % of pictures skipped (software) | CFR; 521 of 615 pictures skipped | not run |
| Passthrough, 30 fps | `355/12`, 275 spacings | `117/4`, 51 spacings | `60000/1001`, 175 spacings |

"CFR" means every check passed: one packet spacing and `r_frame_rate` =
`avg_frame_rate` = the chosen rate.

## Facts worth keeping

- **The capturer is change-driven.** An idle display gave 39 pictures in 10 s
  on Windows and about one a second on macOS (430 in 400 s); Linux X11
  delivers near the requested rate. `frameRate` in the constraints is a
  ceiling, not a clock.
- **A Worker timer is not throttled when the window is minimized or hidden.**
  The longest gap between ticks in the 400 s runs was 44–60 ms across the
  three hosts (`backgroundThrottling` left on).
- **Hardware H.264 has size limits `isConfigSupported` reports.** The Windows
  host accepts hardware at 4K30 and refuses it at 1440p60 and 4K60; encoding
  on a refused configuration closes the codec.
- **A resized window changes the frame size mid-stream.** The encoder scales
  such a frame to the configured size, which stretches it; fit it first.
- **Colour tags differ by source.** Display captures on Windows and Linux are
  I420 tagged BT.601 limited; window captures and every macOS capture are
  BT.709 limited. The tags reach the file unchanged.
- **Without Screen Recording access, `desktopCapturer.getSources` fails on
  macOS in one of two ways.** While the system's prompt was open it did not
  return, and answered once access was granted; with no prompt open it
  rejected within milliseconds ("Failed to get sources."). In both states
  `getMediaAccessStatus('screen')` read `denied`, so that value alone does not
  say whether macOS was ever asked.
- **macOS attributes screen access to whatever started the process.** The same
  Electron with access granted read `denied` when started from an ssh session
  and listed its sources when started through LaunchServices (`open -a`). A
  test on a Mac has to start the app that way.
- **On Windows one uncapturable window spoils every thumbnail.**
  `desktopCapturer.getSources` with a thumbnail size captures each window
  before it answers. With a 1×1 window on the desktop whose display affinity
  is `WDA_EXCLUDEFROMCAPTURE` (a remote-desktop tool keeps one while a session
  is connected), the call took 5.5 s instead of 0.6 s and every other
  application's window came back with an empty thumbnail; Chromium logged
  "Both PrintWindow() and BitBlt() failed" and "Timed out after waiting 5000
  ms for the first frame". The same call with a zero thumbnail size took
  0.4 s, and a capture of any one of those windows still worked. So the
  prompt lists names only and previews the picked source with a capture of
  its own. On macOS the listing took under 0.1 s either way, and without
  access it was rejected the same with and without thumbnails.
- **A capture of such a window holds the captures after it.** Captured by
  itself, the excluded window gave its first picture after 5.3 s where every
  other window took 0.3 s. Closing that capture, during the wait or after it,
  made the next window's capture answer after 9 to 10 s or show no picture for
  as long, and a window capture that was already running got no picture for
  9.1 s from the moment of the close. While the slow capture stayed open
  nothing else was delayed, and the source list answered in 0.2 s throughout:
  the wait is in Chromium's capture, at the close, not in listing. The window
  cannot be recorded in any case, so on Windows the source list leaves
  out every window whose display affinity is not `WDA_NONE`
  (`native/src/window_capture.rs`).
- **The fragmented file imports without a frame count** (`nb_frames` absent);
  the remuxed file reports it.

## The app's own windows in the picture

A second probe, same day and hosts: what a recording shows of a small
always-on-top window of the recording app, and whether a global shortcut
reaches the app while another application is in front.

| Case | Windows 11 | macOS 26.5 | Linux X11 |
|---|---|---|---|
| Display recording, plain always-on-top window | in the picture | in the picture | in the picture |
| Display recording, `setContentProtection(true)` | absent, background intact | absent, background intact | in the picture (`isContentProtected()` false) |
| Window recording, another window overlapping it | absent | absent | absent |
| Global shortcut, another application focused | fires | fires (see below) | fires |

- **Content protection is the only thing that keeps an own window out of a
  display recording**, and Electron implements it on Windows and macOS only.
  The excluded window leaves no hole: the capture shows what is behind it.
- **A window source is the window alone**, whatever overlaps it on screen.
- **A function-key chord is a poor global shortcut on a Mac.** ⌘⇧F9 pressed
  through a remote desktop never arrived; ⌘⌥⇧R pressed the same way fired.
  Function keys are media keys there unless Fn is held, and remote desktops
  drop them.
- On Linux X11 the shortcut fired for a synthesized key press only when sent
  as raw key codes; a tool that adds modifiers of its own did not match.

## Not covered

Wayland (the portal picks the source; no always-on-top or window positioning,
global shortcuts go through a portal), multi-display hosts, HDR displays, a
real 4K display, and a hardware encoder that fails after `isConfigSupported`
accepted it.
