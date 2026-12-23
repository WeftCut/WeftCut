# Desktop playback

The [loader](../../desktopEnvironment.ts) imports the [Electron adapter](electron.ts)
only in unpackaged builds with one of these values of `WEFTCUT_NATIVE_VIDEO`.
Pixi presents the preview in every mode.

| Value | Worker | Editor preload |
| --- | --- | --- |
| `1` | Inspection | Unchanged |
| `viewer` | Viewer, shared on eligible Windows stages, planes otherwise | Holds one picture |
| `copy` | Viewer, always planes | Holds one picture |

[createPlayback](index.ts) owns one [document attachment](../document/README.md).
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
the latest launch before HelloAck disables playback until app restart.
After negotiation a failure leaves the next edit free to launch again.
The attachment handles a finished producer and project refusals.

[Admission](admission.ts) listens before the first request. A denied stage
can retry on another owner's release, including a retiring predecessor's.
The governor coalesces releases, so the host filters the current session's
loans first. A return between a denial decision and the worker's reply
waits until the attachment receives the outcome.

## Viewer ownership

[Output providers](outputs.ts) allocate a fresh set per grant. The governor
charges it through the worker ledger's set lease. The limit in [policy.ts](policy.ts)
includes retired sets with unanswered loans across all launches. A stage
that exceeds the planes payload ceiling or fails adapter admission waits
for another edit or reset. A budget release cannot fix either refusal.

[Delivery](viewer.ts) binds Ready's actual output set to its launch and
session. The document forwards current pictures. The host also rejects
pictures from older playhead epochs. A monotonic delivery ID spans launches
and views. Open sets the new document's lower bound.

The [preload](../../../preload/nativeViewer.ts) holds the newest delivery
until its replacement arrives, including across seeks, play or pause and
new revisions of the same view. Its identity still names the original
revision, epoch and position. Main returns unsent loans when they go stale.
A refusal, denial, failure or view end clears the page through the last
delivery ID, including late shared sends. Unload releases the held picture
and closes the receiver. See the [IPC contract](../../../shared/nativeViewer.ts).

- Planes use one exact Uint8Array per destination. The wire reader copies
  pipe chunks into it. WebContents.send structured-clones that view into
  the preload, which keeps the received view. The matching frame returns
  its ID on release. Ending the view settles any remaining worker loans.
- Shared pictures each take a new import. Main drops its reference after
  send settlement. Chromium's final-reference callback returns the loan.
  Missing callbacks quarantine the entire set, still charged, through
  worker retirement and indefinitely afterwards. A confirmed GPU process
  loss invalidates imports and ends the shared view. In that case the host
  settles loans only after Ended or confirmed worker exit, so no Release
  can return those textures to the live writer. If the document and project
  remain open, the host immediately attaches a new view with fresh pools.
  Each GPU process loss can trigger one replacement. Chromium bounds GPU
  restarts and the same set limit applies while previous workers retire.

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

In E2E builds, `app.nativeVideoInspection()` returns recent events, worker
PIDs and budget snapshots. The [viewer spec](../../../../e2e/electron/native-viewer.spec.ts)
also reads the held identity and selected RGBA pixels through
`window.__weftcutTest.nativeVideoPicture(points)`. Shared reads take a
temporary VideoFrame and close it synchronously after canvas readback.
The viewer does no presentation and owns no page clock.
