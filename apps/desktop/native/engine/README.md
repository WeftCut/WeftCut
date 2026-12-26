# weftcut-engine

The engine schedules pictures for a scene, asks the host for resources and delivers committed copies to the host. It uses the clock and session from `weftcut-playback` and immutable snapshots from `weftcut-video`. See [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md) for the library boundary.

The [analysis example](examples/analyze.rs) supplies a synthetic NV12 clip, requests successive paused frames and prints a checksum of the rendered pixels. It works with a software Vulkan adapter. Use `AdapterPolicy::RequireHardware` to reject software devices. Producers share one process-wide wgpu instance. Each producer initializes its own graphics device on the producing thread during its first supported plan. The device, queue and compatible pipelines survive park and replacement. Scene targets are released on retirement. A replacement can inherit compatible decoder cursors.

On Windows the producer requires the high-resolution waitable timer available on Windows 10 version 1803 or later. If the event or timer cannot be created, `create` returns `ConfigError::Wait`. There is no fallback timer.

## A minimal host

1. Build a `Snapshot` from a typed scene. Choose `Timing` and `Policy`. Scheduling times are microseconds. The last argument to
   `Policy::new` is a finite GPU timeout in milliseconds, from 1 through
   `u32::MAX - 1`, for each readback, independent copy, publication fence
   or Windows keyed mutex wait. Use a positive playing observation expiry and a positive cut horizon if enabling preparation.
2. Call `create` with the decoder factory. It returns a producer, control endpoint and clock. The factory checks support without opening media. It must honor the named decode path and cooperate with interruption.
3. Use `MemoryGovernor::new(bytes, decoders)` and `Consume::new(copy, publish)` for synchronous analysis. The governor budgets direct textures, any waiting packed successors, aligned readback scratch and one packed output, with a separate decoder count. Budget provider-private memory separately. The copy closure returns an owned value. The publish closure receives it only after playback revalidates the frame. The sink returns the lease automatically.
4. Run `producer.run` once on a thread you choose. You can submit a stage and a paused observation before entering it. For continuous playback, keep the control and observation endpoints on your input thread. The governor, sink and reports run on the producer thread. Use `()` for reports if only the last final report matters.
5. Submit a `Stage` through `control.stage`. Keep the latest intent on `Busy` and resubmit when the pending command settles. Send observations through the returned writer using the engine clock at sampling time. Start epoch and sequence at one. Increase the epoch on seeks or mode changes. A replacement needs its own observation.
6. Park the session to release its resources. Wait for the parked notification if your next action depends on cleanup. Shutdown ends the loop. Dropping the last control endpoint signals host loss. Inspect `LoopExit` for the final attempt, fatal cause and reporting failure.

From the native workspace run `cargo run -p weftcut-engine --example analyze`.

## Scene planning and time

A stage carries the render scale in its snapshot. `Snapshot::new` uses
the original composition size. `Snapshot::scaled` takes a positive
`NonZeroU16` divisor. Each axis of the root, Group and transition targets
is divided by it and rounded up to retain a partial last pixel, including
on a one-pixel axis. Use the resulting plan dimensions for all output
storage. Decoder slots and layer coordinates keep their original units.

The askable pictures are the root grid positions in the half-open root
duration. For inspection, `Snapshot::passes`, `Snapshot::active` and
`Clip::source_us` select `Grid::nearest` for any in-range integer
microsecond, with ties going to the later frame. Outside that duration they
return no passes or samples. A clip's interval tests the selected position.

The planner intersects each layer with the visible part of its ancestors.
A Group may overhang its child's duration. Outside that duration, including
an empty child of duration zero, the Group is transparent. Positive rates
make the last reachable root frame the largest sample. The planner checks
its exact mapped time against each exclusive source end before staging.
A placement with no reachable frame makes no source request.

Clock composition retains fractions. The decoder receives the floor of
the exact instant in `[source_in, source_out)`. For fractional bounds this
identifies a microsecond bucket in `[floor(source_in), ceil(source_out))`.
For example, an instant of 7.75 µs requests bucket 7 even if the clip starts
at 7.5 µs. Animation reads the fractional layer clock.

Before expansion the planner counts scheduled layer and transition windows
over the reachable composition graph. Their combined count must fit the
scheduler's 16-bit index space. The clock evaluator supports 64 levels
including the root. `PlanError::Expansion` and `PlanError::Depth` report
these limits. For an authored description of D bytes with N path nodes,
planning uses O(D + 512 N + W H) bytes, where W is bounded by the index
space and H by the clock depth. Each path segment emits at most 512 samples.
Only clocks, placement identities, drawing records and resource indices
scale with placements. Keyframes, path tables and source strings are shared.
The GPU and decoder quote is separate.

## Sources and pictures

For a presentation-ordered decoder, implement `weftcut_engine::cursor::Storage` and wrap it in `cursor::Cursor::new(storage, input, policy)` to get a `FrameSource`. The cursor handles at-or-before selection, repeated pictures, opening gaps, seek decisions and cancellation. Use `cursor::SeekPolicy::default()` for the desktop key-interval estimate or supply your own bounds and weights. Only the decoder needs to know how to retain frames, verify a landing and materialise the selected picture.

Declare each source's exact `InputRequirements` in `FrameSourceFactory::supports`. A stage can mix planes and keyed textures. The engine assigns each slot a `SourceKind` and reuses it across cuts only for that kind. A shared input requires a hardware adapter with the Windows bridge. A planes-only stage can use a software adapter without opening the bridge. Choose how to publish the composite in your `Sink` independently of these declarations.

Set `Grant::software_threads` to the per-decoder count for new software sources. The factory receives it in `OpenContext` on every open, including preparation on a spare. Retained cursors keep their original settings, even if another cursor opens on their worker with a different count. Decode-ahead uses the bound cursor.

The engine opens and drops each cursor on the same decoder thread, which can also serve other cursors. Keep the descriptor stable. For planes supply tightly packed NV12 or little-endian I420p10. Return `Decode::Frame` for the last picture at or before the requested time. For a target strictly before the first picture, return `Decode::Opening` with that picture’s true timestamp. Reuse a content ID only for the same materialized picture. Record seeks, vetoes and decoded frames in the per-call `DecodeWork`, including on interruption or error. Leave unknown quantities at zero.

With `decode_ahead`, a slot requests at most one successor after the current import. It uses the next grid position only if the same clip is still visible. The next demand can consume that job only with the same clip index, cursor incarnation and exact mapped source time under a live token. Otherwise the engine interrupts and drains it. The engine reports a source failure even if no picture is due.

The source can have one decoded selection beyond the imported picture. For planes the engine retains the provider's packed frame by reference. The slot quote includes its packed length (1.5 bytes per pixel for NV12 or 3 for I420p10) in addition to the GPU planes and converted texture. For shared input the decoder writes the same keyed surface after the current import copy has been issued. Both surfaces are already in the quote. Budget the decoder's private cursor, buffers and excess allocation capacity separately.

### Windows shared input

Use planes for [HDR sources](../color/README.md#hdr-sources) at every depth.
For `InputRequirements::Shared`, declare the exact source extent and
`ColorDesc { alpha: Alpha::Opaque, ..ColorDesc::RGBA8_PREMULTIPLIED }`.
Supply full-range eight-bit RGB with BT.709 primaries, BT.1886 transfer
and alpha 255 everywhere. The engine validates the declaration and checks
the opened descriptor against it at open and on each selection.

Create one `DXGI_FORMAT_R8G8B8A8_UNORM` texture on the adapter named at
open. Fail if no LUID is available. Use one mip, one array slice, sample
count one, quality zero, `SHARED_NTHANDLE` and `SHARED_KEYEDMUTEX`. Keep
the texture and a duplicable NT handle from `IDXGIResource1::CreateSharedHandle`
valid until source close, including across seeks and revisions. The engine
checks the LUID, opens its own duplicate with `ID3D11Device1::OpenSharedResource1`
on its D3D11On12 device, checks the texture description and requires
`IDXGIKeyedMutex`.

Hold key zero for the entire write, flush the immediate context and
release to zero before returning `Pixels::Shared`. The whole texture must
retain that content until the next materialisation or close. Repeats keep
the same content ID. The engine issues any needed import copy before its
next request to that source, holding key zero through the copy and flush
and releasing to zero. Obsolete results and already imported content can
skip the copy. The engine trusts the source's pixel values, content IDs,
resource lifetime and write ordering.

## Decoder capacity and cuts

A slot whose clip ended keeps its decoder and credit until reuse, reclamation after a denial, or scene retirement. Inactive bindings count against `Grant::max_active_decoders`. A batch over that limit records a request and a `Sessions` denial without calling `Governor::capacity`. An external governor can deny a batch for other reasons.

On denial the engine withdraws or cancels an unnecessary spare first. It then reclaims one inactive slot per denial, leaving slots with a reachable clip inside `cut_lookahead_us` until last. Lower slot indices go first within each group. Zero disables proximity retention. The engine retries the batch only after returning credit. For example, if the governor needs two more decoder credits and there is no spare to shed, it denies the batch twice. Each denial frees one eligible slot. The governor can then grant the third request for the same batch. If nothing can be reclaimed the denial ends the scene. The governor receives `retired` only after the owning thread destroys the source. Scene retirement joins every departing worker and drains any continuing worker before returning the remaining credits.

With `prepare_next` and `Grant::allow_spare`, budget up to `Grant::decoder_threads + 1` owner threads from configuration through retirement. The extra thread stays alive between loans and after denials. The engine can request one independent loan.

Preparation covers changes of source in a bound slot. A clip starting in a vacant slot opens its decoder on its first frame. The engine chooses the earliest reachable change of source inside the horizon, breaking ties by slot index. Only a slot with an exclusive worker can exchange workers. The spare opens and validates the incoming binding in advance. At the cut the engine uses that cursor for the first decode and exchanges the complete binding, including its credit and import. The displaced owner closes asynchronously. Ordinary rebinding without a spare closes the previous cursor before opening its replacement.

Denying a loan leaves foreground playback available. A denied cut is eligible again only after the renderer returns capacity, the cut leaves and reenters the window, or a different cut becomes the earliest eligible one. The renderer cannot observe capacity another consumer returns to the host. That return, an ordinary wake or a seek within the same window alone will not trigger a retry. Discontinuities and prediction expiry interrupt existing speculation.

## Replacing a scene

Submit a replacement with its own observations. The current scene can keep rendering while the governor considers the new plan. Refusal, invalid grants, denial and withdrawal before acceptance leave the current scene intact.

`Plan::clips` lists every video placement in the order `Selection::clip_index` counts in, each with the decoder slot it holds after alignment with the current scene. `Plan::grid` is the root frame grid.

`Plan::retained` lists proposed transfers in priority order. Each entry identifies a destination slot, a cursor incarnation and its existing foreground credit. Set `Grant::retained` to the distinct credit IDs you approve. For example, to accept every proposal use `plan.retained.iter().map(|r| r.credit).collect()`. An empty vector declines all. An unquoted or repeated ID invalidates the grant. Check that each reservation can cover the **whole new slot demand** in `plan.slots`, including later clips and any change to decode-ahead storage. The memory governor approves every proposal because it budgets decoder count separately from the full texture quote. The candidate peak still includes the previous footprint and the complete candidate inputs. A proposal gives no discount on new scene resources.

The engine considers every grid-reachable clip in a slot. It settles all matches at aligned slot indices before relocating any cursor. Each pass considers visible clips first, then other clips, in ascending slot order and timeline order. Each cursor and destination appears at most once. The final proposal order puts visible matches first and sorts each group by destination slot, including relocated matches. Visibility uses the grid position nearest the latest accepted candidate observation at planning time. If none has arrived, the engine uses the current scene’s latest accepted observation, falling back to zero only when neither exists.

The full source and input requirements must match, including path, version, named decoder and colour. The device and output format must stay the same. Shared input stays on the same adapter LUID. A change in adapter policy permits reuse if the cached device satisfies the new policy. Preflight refuses an incompatible device.

Acceptance permits a transfer. A cursor that changed or retired while the answer was pending cannot move. The engine takes the remaining approved proposals in plan order up to `max_active_decoders`. Each cursor keeps its thread. Once `decoder_threads` different workers have been selected, further cursors can join only on those workers. Unassigned slots go to the worker with the least assigned coded area. If retained cursors share a worker, a larger grant starts additional threads only for slots that can use them. A retained inactive cursor is subject to ordinary reclamation. Missing active slots ask for capacity in the usual batch.

At replacement the engine cancels and drains outstanding calls, ends the spare loan, and closes rejected cursors on their owners. If draining old work fails, the old report records the failure and the engine closes the pool. Departing threads join before new ones start. Keep each credit reserved until `Governor::retired`. Transfers count as `credits_transferred` in the old report and `credits_retained` in the new scene. They add nothing to `credits_retired` or `credits_granted` at transfer. Once moved, a credit belongs to the replacement even if it stops or fails before becoming ready.

## Supplied pictures

Build the snapshot from the description alone. For [supplied pictures](../video/README.md#supplied-pictures),
set `Policy::with_picture_window(PictureWindow { lead, behind })`.
Both distances count root grid frames. The default covers the draw itself.
At render index `i` the window includes every `PictureId` drawn from `i - behind`
through `i + lead`, inclusive. This uses the frame the scheduler dispatched,
including its playback lead. A seek, startup or recovery jump can enter
a window partway through. The engine drops departing views and bindings
before uploading anything new. It waits through the last use before
eviction or handover. There is one upload source per scene. Each arrival
waits for that slot to clear before allocating, even when several replies
arrive at the same tick. GPU waits use the host's operation timeout.
Request missing frames for the current
draw first, then upcoming frames in order of first use. The tail only
retains resident frames. Startup and seeks never fetch past draws.

Implement `Governor::picture` on the producer thread. The default answers
with a failure. The callback receives a `PictureDemand` with session,
identity, logical and packed extents, and a move-only `PictureReply`.
The identity includes key, content frame and divisor. `first_use` gives
the root frame of first use in the issuing window. Supply
the packed extent negotiated in the description. Answer once immediately
or move the reply to another thread and return promptly. More than one
question can be open, including for different sessions. Use `reply.id()`
to track each one. Call `reply.answer(Ok(rows))` with an `Arc<Vec<u8>>`
of tightly packed top-down straight sRGB RGBA8, or
`reply.answer(Err(detail))` with a diagnostic. The producer validates the
length, uploads and converts the rows on its device and releases its CPU
reference after upload. A failure or invalid length ends the attempt with
`EndReason::Refused(Refusal::Picture { key, reason })`. A sequence reader
can report a missing picture with `reply.absent()`. The engine returns
`Refusal::Absent(PictureId)` so the host can identify the binding.

Only draws requiring an unanswered frame wait. Other frames proceed while the
producer collects replies, including during idle polls. A reply wakes the
producer. Paused and seek draws wait for their exact frame.
During play the scheduler discards a completion behind the current grid
position and recovers on its ordinary schedule. It never substitutes another
frame from the sequence.
A seek outside the window, prediction expiry or retirement closes obsolete
requests. `Governor::withdrawn` runs on the producer for unanswered ones.
A crossing answer can be discarded. Answering a closed request drops the
value and returns `Err(Closed)`. Dropping a live reply without answering
signals host loss.

After a replacement grant, the producer checks the opening draw against
the serving textures before retiring the old scene. It uses the candidate's
latest observation, falling back to the old render position and then zero.
The old scene can continue rendering while missing rows arrive. A failure
here leaves it usable. A successful handover keeps only matching identities and
extents in the new window on the same device. Each inherited resident texture
counts towards `stills_reused`. Subsequent failures end the installed attempt.
The scene quote includes the [peak picture charge](../video/README.md#supplied-pictures).
The candidate peak still includes the old footprint in full.

### Measuring stored pictures

The engine keeps the issue instant and original first use with each
pending demand. A host answering with `PictureReply::stored` supplies
only the rows and optional file interval. The producer samples its
predicted position immediately after installing the texture. A blocking
read can outlive the draw that asked for it. Using that draw's index
would hide late arrivals.

`PublicationInfo.pictures` borrows the scene's `PictureStats`. Each draw
counts distinct required textures and how many have matching extents on
the device before requests go out. The peak counts simultaneous resident
textures, including speculative uploads. The producer reserves arrival
space when creating a scene with pictures and reuses it after publication.
Discarding a late completion leaves its measurements for the next picture.
See the [worker fields](../host/README.md#stored-picture-evidence).

## Still files

A replacement on the same device inherits the preceding scene's converted
stills, even when canvas dimensions or output format change. The gap between
the last old picture and the first new one includes decode, upload and
conversion only for new or changed stills. The producer compares paths,
extents, lengths and modification times before opening pixels. It also checks
file and change identity on Unix and creation time on Windows. The host must
make file changes observable in that metadata. The producer checks the
scene token between stills. A single file read or decode can still block.
`stills_decoded` and `stills_reused` count distinct sources per scene.

The retiring renderer moves the still collection through the same handover
as the cursors. Unmatched images drop before any new image is decoded.
Park, abandonment and failed configuration release the collection.
`candidate_peak_bytes` conservatively includes the entire installed footprint
and all candidate textures, including images eligible for reuse. The old
surface is gone before the candidate opens. Only matching images survive
while new files decode. The quote charges each distinct path and extent
once per scene, regardless of placement count or media key. It reserves
eight bytes per pixel for working storage and eight for a possible RGBA16
upload. All decoded images can wait together for the last file to pass
validation. Each occupies its own upload allowance until conversion. Allow for
codec scratch, upload staging, driver allocations and in-flight work separately.

File failures end the candidate with
`EndReason::Refused(Refusal::Still(StillFailure { path, reason }))`.
The path is the one supplied in the scene so a host can find every placement
of that file. `StillError::Io` carries the I/O error kind, including
`NotFound` and `PermissionDenied`. Truncation and corrupt image data yield
`StillError::Decode`. Unsupported declarations use `Format`, `Colour`,
`Precision` or `Extent`. Graphics errors remain separate.

## Decoder imports after replacement

A source failure ends the scene by default. A lone credit retires before
retry admission because there are no other decoders to preserve. With
multiple live credits the engine calls `Reports::source_failed`. Return
true to suspend rendering and keep healthy cursors eligible for transfer.
Submit a replacement or park the scene. The original session still reports
its ending.

Every replacement rebuilds its compositor and imports. The first demand on a matching cursor calls `frame_at_or_before` with the new clip's mapped time. Even at an unchanged position this costs one selection call and a fresh upload or shared copy. A provider can reuse a materialized frame. An advanced or interrupted cursor may need to seek. The engine neither forces a reset nor caches a frame across revisions.

## Picture access

The queue orders drawing before the independent copy. `draw_record_submit_total_us`
measures CPU time spent recording and submitting draws. Readback waits for mapping, texture copies
wait for their submission, and Windows shared publication waits for the fence after
the On12 flush. Only a secured copy can be published.

Choose `OutputFormat::Working` for premultiplied working-space RGBA half floats and call `Picture::read_working`. Choose `OutputFormat::Rgba8` for premultiplied RGBA bytes and call `Picture::read_rgba`. These methods return independent vectors. To reuse storage across pictures, pass a mutable vector to `Picture::read_working_into` (half-float bits in `Vec<u16>`) or `Picture::read_rgba_into` (`Vec<u8>`). Each method replaces the contents and grows the vector only when needed. The engine reuses an aligned staging buffer for the lifetime of the target. To keep a picture on the device, allocate a texture with `Target::allocate` at bind time and use `Picture::copy_to` in the copy callback.

On Windows, shared input and output use keyed RGBA8 surfaces on the producer's DX12 adapter. Supply an owned NT handle and its adapter LUID. For shared output bind each destination using `SharedOutput::bind`, call `write` during copy, and drop the bindings in `unbind`. The shared input is already eight-bit opaque working RGB. Use the plane route to retain ten-bit input precision.

On macOS choose `AdapterPolicy::RequireHardware` and `OutputFormat::Rgba8`.
At bind, pass `SharedOutput::bind(target, storage.clone())` a retained
`objc2_io_surface::IOSurfaceRef` per destination. Use the planned picture extent,
no planes, four bytes per pixel and the `RGBA` fourcc. Keep each surface
exclusive to one slot. The engine wraps it on the canvas Metal device.
Call `slot.write(&picture)?` in `Sink::copy`. On return the GPU has
finished writing premultiplied RGBA8. The consumer may read it at publish.
Drop bindings in `unbind` and keep the consumer's storage through release.

Run `cargo run -p weftcut-engine --example analyze -- --iosurface` on macOS
to compute the same checksums from a [single in-process slot](examples/analyze/iosurface.rs).

## Asynchronous hosts

A governor can move a reply to another thread. Answer each request once or deny it. A withdrawn answer returns its resources. Capacity is a batch of distinct reservations in demand order. Keep those reservations until retirement. The plan quotes resource maxima before any decoder opens. Add the chosen output count, host storage, optional spare and backend-specific costs to the quote.

Bind independent outputs per generation. Copy must finish all synchronization needed to secure the destination. Borrowed pictures expire when copy returns. A copy may be discarded before publication. Publish transfers a unique release capability to the consumer. Call `release` only after the last reader finishes, including across seeks and retirement. Losing a capability leaves the output unavailable. Keep retired storage alive while consumers still refer to it.

Callbacks must return promptly and must never wait for the producer or a consumer. Device calls can delay retirement. During retirement the producer cancels the scene scope. The renderer then waits without a timeout for owner replies and thread joins. Sources must check `Cancel` during open and decode, interrupt or bound blocking I/O, return from outstanding calls and finish destruction on the owner thread. A stuck source can block park, replacement and shutdown indefinitely. Hosts needing a hard deadline must isolate providers and enforce that deadline themselves.

A preflight refusal leaves the current scene usable. After destructive replacement begins, failures retire the affected renderer. Each accepted attempt gets one `ended` callback during the run, including refusals. The report distinguishes playback commits from successful sink publications and records cleanup failures separately.

When the producer detects device loss as the terminal cause, it closes ingress, interrupts all sessions, drains their resources and returns `EndReason::DeviceLost` in `LoopExit::fatal`. Further `Control::stage` calls return `SubmitError::Closed` with the stage. Observation writers on retired sessions return `Rejected::Closed`, and parking a retired session returns `Closed`. The host must call `create` to obtain a new producer and control endpoint, then stage the scene again.
