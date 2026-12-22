# Desktop inspection

In an unpackaged app, set `WEFTCUT_NATIVE_VIDEO=1` before launch. The
[loader](../../desktopEnvironment.ts) imports [the Electron adapter](electron.ts)
only in that case. In development, `viewer` and `copy` log a warning. Pixi
continues to present the preview throughout inspection.

[createInspection](index.ts) owns one [document attachment](../document/README.md).
For each launch it pairs a [worker](../worker/README.md) with a fresh
[governor](../governor/README.md) on the application's shared budgets.
Inspection decodes and composes with a synchronous inspection destination.
The worker publishes source selections without sending pixels.

## View and lifetime

A view belongs to one loaded editor document and one admitted open project.
Either can arrive first. Repeated load or open notifications keep the view.

- [Main](../../index.ts) calls `startInspection` and passes the editor's
  WebContents to `watch`. The adapter calls `editorLoaded` on successful
  load and `editorGone` on cross-document main-frame navigation, renderer
  loss or destruction. Reloading starts a fresh view.
- Main calls `workspaceChanging` first on close or replacement and
  `workspaceOpened` when admission reopens. An actor replacement also
  detaches the view if it arrives independently. Ordinary edits flow
  through the attachment's project subscription.
- Main calls `filesChanged` for disk changes outside project operations.
  This resets the attachment against the current snapshot. [Proxy waits](files.ts)
  and [hardware resolution](hardware.ts) belong to the preparing revision.
  Inspection reads the shipped capability store and discards writes.
- Detach stops polling and release notifications, aborts preparation and
  requests worker shutdown synchronously. The adapter calls `quit` on
  `will-quit` to close admission permanently and detach. The application
  owns quit. The worker can receive Shutdown, lose stdin on parent exit or
  be stopped by the process guard. A guard refusal warns and leaves the
  child running. Disposable probes retain their parent deadline.

[policy.ts](policy.ts) owns launch and loader settings, limits and timing,
including the shared probe defaults. A missing executable or a failure of
the latest launch before HelloAck disables inspection until app restart.
After negotiation a failure leaves the next edit free to launch again.
The attachment handles a finished producer and project refusals.

[Admission](admission.ts) listens before the first request. A denied stage
can retry on another owner's release, including a retiring predecessor's.
The governor coalesces releases, so the host filters the current session's
loans first. A return between a denial decision and the worker's reply
waits until the attachment receives the outcome.

## Clock and evidence

[Playhead polling](playhead.ts) starts immediately on serving and stops
when the revision leaves that state. Only changed reports for the attached
root composition count. A play-state change, paused move, backwards move
or forward jump outside the tolerance for 1× playback starts an epoch.
Continuous motion advances the sequence within the epoch.

The editor supplies no seek identity. A short forward seek can look like
ordinary playback. Conversely, playback at speeds other than 1× can look
like a series of seeks.

Look for `[native-video]` in the main log for revisions, denials, sampled
source selections and process summaries. The serving line pairs the transport
from Ready with the decode lanes from the worker's Planned clips. Match a
selection's clip index to a media ID in `sources`. A VAAPI render node is
identified by its device name. These are the serving plan's lanes. A clip
outside the observed range may never open a decoder.

In an E2E build with inspection
enabled, `app.nativeVideoInspection()` returns JSON with recent events,
worker PIDs and budget snapshots for the
[Electron spec](../../../../e2e/electron/native-inspection.spec.ts).
Production builds omit this hook.

A viewer needs a page clock with explicit discontinuities, a pixel output
provider and transport limits sized for overlapping generations. Replace
immediate picture release with a release after the last page reader.
