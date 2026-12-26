# Desktop playback

The [loader](../../desktopEnvironment.ts) imports the [Electron adapter](electron.ts)
only in unpackaged builds with one of these values of `WEFTCUT_NATIVE_VIDEO`.
Pixi presents the preview in every mode.

| Value | Worker | Editor preload |
| --- | --- | --- |
| `1` | Inspection, shared on Windows with a hardware adapter, bytes otherwise | Clock only |
| `viewer` | Viewer, shared on capable Windows and macOS hosts, bytes otherwise | Clock, bitmap conversion and picture service |
| `copy` | Viewer, always bytes | Clock, bitmap conversion and picture service |

[createPlayback](index.ts) owns one [document attachment](../document/README.md).
For each launch it pairs a [worker](../worker/README.md) with a fresh
[governor](../governor/README.md) on the application's shared budgets.
See [decoder credits by source kind](../governor/README.md#decoder-credits).
Inspection decodes and composes with a synchronous inspection destination.
The worker publishes source selections without sending pixels.

Only the viewer subscribes to playback resolution. Main reads the
setting at startup and after settings commits. Full, half and quarter
select Stage divisors 1, 2 and 4. Inspection keeps divisor 1.
Output providers, reservations and page picture identities follow the
worker's Planned extent. A resolution change keeps the last picture
visible while its replacement prepares on the same worker.

## Text pictures

Engine text and Pixi text may differ by rasteriser noise on stroke and shadow
edges when Chromium draws the two canvases on different backends.

[Text preparation](text.ts) groups the reachable layers by layout inputs.
Each cache miss sends one `describe` to the [editor](../../../renderer/render/native/text.ts).
The reply is a skip or a key, extent and placement frame. The editor keeps
the winning Pixi style until `forget` or a change to its resolved faces.
It observes the same index and registrations as the compositor, including
while preview drawing is suspended. A `fonts` notice names invalidated
description IDs. Main discards those entries and restages the revision.
Inspection omits the provider.

For each axis, let A(u) be the normalized block anchor from
`blockAnchorInBox` and T the rounded-up texture size. Pixi draws at offset
−T A(u). The engine frame therefore starts at T A(0) and has size
T (A(1) − A(0)). Vertical alignment changes this rectangle only.
The key includes a raster version, the resolved family stack, the drawing
and fit inputs, and the pixel extent. Main interns live keys as monotonically
allocated worker numbers. The latest preparation and each sent Stage keep
their description IDs live. Releasing a Stage drops only its own references.
Main sends `forget` when the last reference disappears. The per-picture
extent and byte ceilings apply independently of `viewer.storeBytes`.

The [worker ledger](../worker/README.md#host-pictures) pulls only when
the engine requests a missing input. The [viewer policy](policy.ts) requests three
root frames ahead and retains one behind. Main sends `raster` with the
corresponding description ID. Pixi's
canvas readback allocates straight RGBA8. A byte view shares that storage.
The context bridge and Electron IPC copy binary data, then the wire encoder
copies into the PictureAnswer frame. The worker shares the vector with the engine.
The page returns the canvas to Pixi immediately. Neither page nor main caches
the readback. Each request owns its ID and `viewer.textDeadlineMs` timer.
A pull and the next revision's description can finish in either order.
A failed catalog face refuses with `TextFaceUnavailable` so Pixi can
draw the fallback without caching it under the requested face.
Separate IPC turns allow input between layers. A withdrawal cancels the
corresponding pull. Timeout and page loss refuse with `TextTimeout` and `TextPageGone`.

## Stored Motif pictures

The same editor service handles a batch of reachable Motifs. It calls
[`motifFrameDescriptor`](../../../renderer/render/motifs/motifFrameDescriptor.ts)
on committed props and returns a cache key, extent, frame count, grid and
exact clock for each layer. A change to those answers on a catalog or font
update invalidates the batch. An unavailable package refuses by layer ID.

[Main](motif.ts) hashes the cache key and derives the directory from the
active frame store. Directory identities use the title counter and live
until detach. The worker checks the plan's drawn indices before submission
and reads files directly. A Stage or read refusal keeps Pixi presenting.
Main reports any stale inventory entries to the injected workspace store.
The viewer sends the batch ID, cache key and missing runs back to the editor
as `bake`. A shared key can have a combined layer label. The editor matches
the key, shows progress for those runs and adds the capture inputs under
`playback` in its [plan](../../../shared/motifs/baking.ts). The ID refers to
the runs held by the [workspace](../../motif/bakeWorkspace.ts) subscription.

The workspace promotes an engine-only key. For a key already in the plan,
it puts the runs first in clip order and keeps user demand and retries.
The first publication covering every named range wakes the same revision.
A disk pause or terminal error logs the runs and cause once. Only the
coordinator schedules retries. Preparation, parking and detach withdraw
the subscription and send `forget`. The workspace can restore the user
plan even if the editor exited before receiving that message.

E2E viewer and copy launches can override the two picture distances with
`WEFTCUT_E2E_VIDEO_PICTURE_LEAD` and `WEFTCUT_E2E_VIDEO_PICTURE_BEHIND`.
Both accept unsigned decimal u32 root frame counts, including zero.
The playback journal carries the worker's [sequence plan and publication
evidence](../../../../native/host/README.md#stored-picture-evidence) on the
corresponding planned event and picture row when present. The existing
worker, scope and page picture ID identify a paused submission.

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
- Detach stops observations and release notifications, aborts preparation and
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
waits until the attachment receives the outcome. A resource denial also
starts sampling the ledger after rollback. A decrease retries the same
revision. Preparation, parking and detach stop the watch. A fresh denial
sets a new baseline. A [shared decoder reduction](../governor/README.md#shared-decoder-limits)
stays inside planning. Only a subsequent admission denial can offer a yield.

## Viewer ownership

On Windows an adapter LUID enables `shared-d3d11` for inspection and
the viewer. The viewer also needs a GPU pool. On macOS the viewer opens
[a channel](iosurface.ts) with the [IOSurface addon](../../../../native/iosurface/README.md)
for each worker. A change to the clip mix keeps the launch and its output
provider.

### IOSurface fallback

- Missing addon or failed bootstrap registration selects bytes before spawn.
- Until HelloAck, a failed launch or peer check triggers a byte launch.
  A wire version mismatch stops playback on either delivery.
- After HelloAck, a host failure during the rights transfer, refusal of
  the hardware adapter or refusal of the output allocation triggers the
  same fallback. Other worker failures and ordinary admission denials
  follow the normal document rules.
- From Planned until Ready, a host Invalid or output failure for the
  binding session also triggers fallback. An already serving scene can
  end during a replacement. Its output failures belong to that scene.
- Only the current worker can trigger the change. Its replacement serves
  the same document on bytes for that worker's lifetime. Detaching cancels
  a pending replacement. The next independent launch tries a new channel.
  Adapter refusal describes one device creation attempt. Retrying at the
  next independent launch allows recovery after GPU loss or temporary
  device exhaustion without retrying on every edit.

[Output providers](outputs.ts) allocate a fresh set per grant. The governor
charges it through the worker ledger's set lease. The limit in [policy.ts](policy.ts)
includes retired sets with unanswered loans across all launches. A stage
that exceeds the byte payload ceiling or fails adapter admission waits
for another edit or reset. A budget release cannot fix either refusal.

[Delivery](viewer.ts) binds Ready's actual output set to its launch and
session. The document forwards current pictures. The host also rejects
pictures from older playhead epochs. A monotonic delivery ID spans launches
and views. Shared sends can cross one another, so the receiver rejects
a delivery ID behind one it has already started.

The [preload](../../../preload/nativeViewer.ts) serializes conversion to
premultiplied ImageBitmaps with colour conversion disabled. A same-renderer
MessagePort transfers ownership to the page. One bitmap may be in flight.
The page receipt allows the next conversion.
Worker ownership ends independently of the page's selection. See the
[IPC contract](../../../shared/nativeViewer.ts).

- Byte deliveries use one exact Uint8Array per destination. The wire reader copies
  pipe chunks into it. WebContents.send structured-clones the view into
  the preload. ImageData views the same straight RGBA8 bytes. Conversion
  premultiplies them. The matching frame acknowledges its delivery on
  completion or failure. Ending the view settles any unanswered loans.
- Shared textures already contain premultiplied RGBA8. The preload closes
  its temporary VideoFrame before releasing the import on either outcome.
  Main drops its reference after send settlement. Chromium's final-reference
  callback returns the loan.
  Missing callbacks quarantine the entire set, still charged, through
  worker retirement and indefinitely afterwards. A confirmed GPU process
  loss invalidates imports and ends the shared view. In that case the host
  settles loans only after Ended or confirmed worker exit, so no Release
  can return those textures to the live writer. If the document and project
  remain open, the host immediately attaches a new view with fresh pools.
  Each GPU process loss can trigger one replacement. Chromium bounds GPU
  restarts and the same set limit applies while previous workers retire.

## Page handover

Only the watched editor's main frame in a viewer mode can send
`nativeViewer:availability`. The [contract](../../../shared/nativeViewer.ts)
uses a string for lasting state and exactly `{ view, revision, reason }`
for a slowdown. Only a listed page condition or `available` can change
the lasting state. Only a progress failure can carry identifiers, which
must equal the current decimal strings. Navigation, reload and renderer
loss reset availability after detach.

The [gate](handover.ts) tracks decoder loans across launches, including
a project retiring during a parked replacement. A new view resets yield
suppression. A resumed revision in the same view keeps it. The gate
offers a yield only if subtracting the editor's share would admit the
denied request. See [Making room for the first picture](../../../../native/video/README.md#making-room-for-the-first-picture).
A newer preparation cancels a queued clear. The E2E journal samples `parked`
when the gate releases the clear and `resumed` just before preparation.
The main log records the park request even if its clear is superseded.

## Clock and evidence

[Main](playhead.ts) opens the clock on each serving scope with a first
epoch above its high-water mark across revisions, launches and documents.
The [page](../../../renderer/render/native/page.ts) observes the preview
target and the audio read at the playback tick. Seeks and requested state
changes interrupt continuity even when the next position looks continuous.
Preparation emits no intermediate paused sample. Playing corrections use
the raw position. Paused positions and edit previews use the grid. A
nested target sends only a discontinuity. Hidden or stopped ticks produce
no observations. Playing prediction expires in the worker.

Only the editor main frame can submit the current opening. The preload
keeps one invocation and the newest pending value. Main checks identity,
shape, range and order. Each new epoch gets an immediate send attempt.
Only corrections and retries within that epoch wait for the cadence.
Even with a break on every tick, main keeps one pending observation and
one retry timer. Observe is refused before wire acceptance when the FIFO
has queued records or stdin needs drain. A writable pipe can receive every
break. Control messages stay independent.
The worker uses its arrival time and echoes the page read and main send times.

[Selection](../../../renderer/render/native/selection.ts) owns the page's
bitmaps. Each tick borrows the newest due one. It can be exact, late,
a hold from before a break, or absent. The capacity includes the selection.
A break retires all queued pictures. A replacement selection closes the
hold. Clear, unload and a nested preview close everything. A paused epoch
has one observation and one publication. If conversion fails, there is no
retry and the selection stays on hold or absent until the next break.
Pixi retains presentation throughout.

Look for `[native-video]` in the main log for revisions, denials, sampled
source selections and process summaries. The serving line pairs the delivery
from Ready with the decode lanes from the worker's Planned clips. Match a
selection's clip index to a media ID in `sources`. A VAAPI render node is
identified by its device name. These are the serving plan's lanes. A clip
outside the observed range may never open a decoder.

In E2E builds, `app.nativeVideoInspection()` returns recent events, worker
PIDs and budget snapshots. Each granted `Planned` row includes the
`softwareThreads` and `decoderThreads` from the governor's answer.
`WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS` overrides the per-decoder count
in all three modes for E2E builds only.
The [viewer spec](../../../../e2e/electron/native-viewer.spec.ts)
reads the last tick, selected identity and RGBA pixels through
`window.__weftcutTest.nativeVideoPicture(points)` and records individual
ticks through `nativeVideoTicks(listener)`. The viewer summary includes
tick outcomes, median and maximum lag in frames, and unselected discards
by reason. Only intervals with a picture or a late, hold or absent tick
produce a viewer summary line.
