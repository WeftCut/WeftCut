# weftcut-host

`weftcut-video-host` hosts one playback producer for one desktop controller.
It can stay parked between edits. The controller owns resource policy,
project selection, trusted file resolution and page delivery.

## Launch

Start the executable with three separate pipes and the platform's FFmpeg
libraries available to its loader. Write application records to stdin, read
worker records from stdout and drain stderr independently. Stdout is binary
from the first byte. Stderr is for human diagnostics and can include decoder
messages. Keep reading while sending, including during replacement and
shutdown. After sending Shutdown you may close stdin immediately. Keep
reading stdout through Bye or process exit. A clean close after Shutdown
leaves the retirement and output deadline in force.
Once the worker queues Bye, it discards any records still in flight from
you, and you owe it nothing further for those records.

Every option is a required `--name value` pair, exactly once, in any order.
Numbers are unsigned decimal digits. There are no worker environment settings
or configuration files. The arguments below form one example, with an
allowance for two overlapping two-output HD grants.

```text
weftcut-video-host --worker 29 --mode viewer --delivery bytes
  --max-header-bytes 4194304 --max-payload-bytes 8294400
  --store-bytes 16777216 --lifecycle 64 --progress 2 --pictures 4 --picture-bytes 33177600
  --progress-us 100000 --retirement-ms 30000
  --seek-seed-us 1000000 --seek-min-us 250000 --seek-max-us 3000000
  --seek-history-weight 3
```

| Argument | Domain and meaning |
| --- | --- |
| `--worker` | Positive u64 process identity, also on handshake records |
| `--mode` | `viewer` or `inspection` for the process lifetime |
| `--delivery` | `bytes`, Windows `shared-d3d11` or macOS viewer `shared-iosurface` |
| `--rendezvous` | Only for `shared-iosurface`. Fresh, unpredictable bootstrap name registered by main |
| `--max-header-bytes` | Positive u32 bootstrap and offered JSON ceiling. Include the largest project, expanded quote and reports |
| `--max-payload-bytes` | 0 through platform isize maximum per Picture, positive for a viewer using bytes |
| `--store-bytes` | u64 packed input bytes to cache across requests. Zero disables retention |
| `--lifecycle` | 2 through 65535 FIFO records including inspection and automatic park receipts |
| `--progress` | u16 snapshot slots including the in-flight write. Zero skips all snapshots |
| `--pictures` | u16 queued and in-flight pictures, positive for every viewer |
| `--picture-bytes` | u64 total queued and in-flight payload bytes, positive for a viewer using bytes |
| `--progress-us` | u64 minimum interval between forwarded serving callbacks per session. Zero allows every callback |
| `--retirement-ms` | Positive u32 deadline for interruption, retirement and final delivery together |
| `--seek-seed-us` | u64 initial forward seek cost |
| `--seek-min-us`, `--seek-max-us` | u64 lower and upper bounds for the learned interval, minimum no greater than maximum |
| `--seek-history-weight` | u32 parts of history per new key interval. See engine `cursor::SeekPolicy` |

Size picture allowances across overlapping generations, including retired
ones, counting each picture and its payload bytes until its flush completes
or the worker applies its exact Release, whichever comes first. Budget at least
one lifecycle slot for each pending distinct park command **plus** the
retiring record, in addition to other queued records and the current write.
A full lifecycle batch ends the connection. An unqueueable picture returns
its unused lease and ends the attempt with `output.failed` carrying
`Full(Picture)`. Check the outer published counter for actual handoffs.
Progress can be skipped or replaced at an earlier FIFO position.

| Status | What the controller knows |
| --- | --- |
| 0 | Bye flushed after retirement, including when main closed stdin after Shutdown. Check fatal and reportingFailed |
| 2 | Launch or setup failure before any record. Read stderr |
| 3 | Application lost at a clean input boundary before Shutdown |
| 4 | Protocol fault, including negotiation failure |
| 5 | Truncated input, stream failure or exhausted lifecycle capacity |
| 6 | Retirement or output exceeded the deadline. A partial record is possible |

An uncaught panic or abort has the runtime's status. For any broken stream,
archive the latest evidence for each unfinished attempt, mark final counters
incomplete and reconcile remaining loans on process exit. Preserve the first
diagnosis. A process exit alone cannot identify a bad decoder or lost device.

## Speaking the private wire

Use the Rust documentation for [Record, Kind, Message and Conversation](src/wire/mod.rs)
as the framing, field and ordering specification. [Transport](src/transport/mod.rs)
describes the queue. In particular, compute `seen` when accepting a send from
the highest peer serial **applied** at that point. Use separate increasing
serials per direction. Preserve the serial and acknowledgement of a replaced
progress snapshot. Use decimal strings for wire U and I values and send
explicit nulls for nullable members. Planned includes `adapterLuid`, the
compositor adapter as eight lowercase hex digits per half (`high:low`),
or null where unavailable. Project is the adapter's JSON object.

The worker offer is version 11.0 with the launched mode and limits, no features
and only the launched delivery. Wait for HelloAck before sending
numbered records. The application should supply a schema-8 document with
probed media and a trusted path per used media ID. Select a decode path
explicitly for every used viewer video. A layer's media ID is independent
of its path. See [project adapter](../project/README.md) and the
[engine hosting guide](../engine/README.md) for scene, policy and quote details.

Changes to the closed record shape require a matching major version.
Stage requires `pictures` and `sequences` arrays (empty when unused) and a `renderDivisor`
integer from 1 to 65535. Use 1 for the original size. Both modes honour it.
For viewer delivery allocate from Planned's `width`, `height` and
`outputBytes`, including for shared outputs. The packed payload ceiling
applies to a single planned byte output.

Every Grant includes the following u32 counts. Invalid counts reject the
candidate before it can replace the serving scene.

| Field | Domain and meaning |
| --- | --- |
| `decoderThreads` | Foreground owner ceiling, 1 through the slot count or zero without slots |
| `softwareThreads` | 1 through 16 FFmpeg threads for each new software decoder, even on a reused owner. Required for every plan. Hardware ignores it |
| `maxActiveDecoders` | Foreground cursor ceiling, 1 through the slot count or zero without slots |

Ready echoes the owner ceiling. Software decoders can open later, and
retained decoders keep their original counts.

### Supplying pictures

The `pictures` list binds each Text `layerId` once to a nullable `picture` with key, width,
height and a nullable frame with fractional x, y, width and height. A null
picture means skip. Bindings alone suffice to plan the scene. MissingPictures
identifies omitted Text decisions. PictureExtent names a key with conflicting
extents in the plan. Each key promises identical pixels and extent across
all stages of this worker.

The `sequences` list binds a Motif `layerId` to null for skip or to a
`sequence` with a key, trusted directory, original width and height, positive
u32 frame count, grid, exact start and rate. Main assigns a stable key
from the same namespace as titles. Bindings sharing a sequence key must
agree on directory and original extent, including across replacements.
The directory contains immutable `<frame>.wfrm` files numbered from zero.
A matching key, frame and divisor permit both texture and row reuse.
The worker uses [the stored frame reader](../motif-frame/README.md) at
divisors 2 and 4 and reads full size for every other render divisor.
The worker checks the exact [drawn runs](../video/README.md#supplied-pictures)
before submitting a Stage. A host needs no inventory. Missing files refuse
the Stage at session zero and leave the previous scene usable. The
`refused.absent` value carries `key`, `layer` and `ranges` for the first
incomplete key. Each range has an inclusive `start` and exclusive `end`
in content frames. Ranges are sorted, disjoint and adjacent holes merge.
The worker names the layer from the attempt's binding. Shared keys use
the binding's combined layer label. The plan excludes hidden ends and indices
skipped by a fast clock. Holds require the held index only once.

Presence is remembered per key and frame across Stages and read divisors.
The [presence check](src/worker/pictures.rs) probes a bounded number of
unknown indices individually. Larger sets use one directory listing,
matching regular files by exact name. A fully remembered plan makes no
filesystem calls for presence. Decoding and extent validation happen on read.
A lost, unreadable, corrupt or mismatched frame, including a failed
prefetch, invalidates that index and ends the attempt with the same
`refused.absent` shape and a single-frame range.
No sequence rows travel on the wire.

Stage policy sets `pictureLead` and `pictureBehind` in root frames.
The engine requests the draw first and then frames in order of use.
The tail retains existing textures without requesting missing ones.
`Planned.sceneBytes` includes the peak charge for that window. Include
the request round trip, rasterisation, queueing and texture upload in the
lead time. A longer lead costs more when several titles overlap the window.

The engine asks for each needed input through `Governor::picture`. A hit
shares the cached allocation immediately. A title miss sends PictureRequest with
the granted candidate or serving scope, governor request ID, key and extent.
Several requests can coexist. Another waiter for the same key and extent
joins that request. If the owner leaves first, PictureOwner gives the
remaining scope the same request ID. The last waiter leaving before an
answer sends Withdrawn with kind `picture`.

Reply once with PictureAnswer carrying request, width, height and either
a null reason and [packed rows](../video/README.md#supplied-pictures) or a
reason string and no payload. A refusal, bad extent, conflicting cache entry
or wrong length ends each waiting attempt with `refused.picture` containing
key and reason. A crossing answer to an unseen withdrawal gets a receipt
and has no other effect. Before Ended the worker receipts, withdraws or
transfers each question owned by that scope.

PictureReceived echoes the request for every answer. Wait for the matching
receipt before sending another binary payload. Refusals and other controls
can proceed. The wire input ceiling is 64 MiB per picture for every delivery.
The reader reads one payload into a vector outside the control lock.
Waiters and the cache share that allocation. The cache evicts by oldest
demand, including hits, independently of answer order. A picture larger
than `--store-bytes` passes straight through. Titles and stored frames share this limit.
Additional packed bytes can be live in the wire payload, engine replies
awaiting upload and a single active file read.

A sequence miss starts one reader thread on first use. A single wake
slot signals a map of live requests. Withdrawal removes the request
immediately. An active read checks cancellation between bands and
discards its result if withdrawal won the race.

### Stored picture evidence

`Planned.sequences` is null without a sequence. Otherwise it lists the
compiled layer IDs, shared picture keys, logical sizes and frame counts,
the actual picture lead and tail, and the plan's peak `pictureBytes`.
That charge includes one conversion slot shared by all supplied pictures.

`Picture.inputs` is null when there were no resident supplied pictures.
`drawn` counts distinct textures required at the dispatched root index.
`hits` counts those already on the device before issuing that draw's requests.
`peak` counts the most textures resident simultaneously since the preceding
publication. Repeated layers can use the same texture.

Each stored upload contributes one arrival with the key, content frame
and original `firstUse`. The following times use one monotonic clock.

- `totalUs` runs from the instant the engine issues the demand to texture
  installation. It includes any delay before the producer takes the reply.
- `file.waitUs` runs from that same demand to the start of the reader job.
  `file.readUs` includes open, read, decode and scaling. On a packed row
  hit `file` is null.
- `uploadUs` covers waiting for the preceding upload slot, writing the
  rows and submitting conversion. The next draw can sample in queue order.
  Completion of this conversion and display are outside the interval.
- `margin` subtracts the predicted root index at installation from
  `firstUse`. A negative value means the clock has passed first use.

These counters are always on. The engine retains arrivals through skipped
publications. The wire carries a fixed 32 slots per batch, null padded,
without allocating a collection per draw. Further arrivals set `overflow`
until the next publication. The benchmark refuses that window. Withdrawn
requests that never install a texture have no arrival.

### Worked example

For the viewer launch above, take a 320 × 240, 30/1 composition with one
software video at position zero. The following IDs are illustrative. Echo
the IDs actually received. The arrows give the order for this example.
Progress may interleave.

1. Main sends Hello with worker `"29"`, mode `viewer`, deliveries
   `["bytes"]`, the launch ceilings and no features. The worker sends HelloAck.
2. Main sends Stage command `"1"`, view `"8"`, revision `"9"`, the document
   and paths, empty pictures and sequences, `renderDivisor` 1, `bytes`, `rgba8`, requireHardware false and policy
   `{"pictureLead":3,"pictureBehind":1,"leadFrames":0,"observationExpiryUs":"1000000","cutLookaheadUs":"0","decodeAhead":false,"prepareNext":false,"gpuTimeoutMs":10000}`.
3. Planned supplies scope `{"view":"8","revision":"9","session":"1"}`,
   plan and request `"1"`, one slot with `"sourceKind":"planes"` and the resource quote. Main reserves
   the approved resources, then sends Grant echoing scope, command, plan and
   request with decoderThreads and maxActiveDecoders 1, softwareThreads 2,
   allowSpare false,
   retainedCredits empty, fixedReservation `"11"` and outputs
   `{"kind":"bytes","outputSet":"90","width":320,"height":240,"format":"rgba8","alpha":"straight","count":1,"bytesPerOutput":"307200","reservationIds":["12"]}`.
4. Ready reports the **actual** outputSet, say `"1"`. Main sends Observe
   for that scope with epoch and sequence `"1"`, audibleUs `"0"`, playing
   false, pageObservedUs and mainSendUs null. Sender clocks are echoed
   only. Observations use arrival time on the worker clock.
5. Capacity asks for a foreground slot. Main reserves the decoder and sends
   CapacityAnswer echoing scope and request with `{"granted":["21"]}` as
   decision. Keep the real reservation until retirement or withdrawal.
6. Picture carries 307200 straight RGBA8 bytes in row order. Transfer them
   to the page. After the last byte reader finishes, return Release with
   the exact scope, epoch, outputSet, output and ticket from that picture.
   A successful write never returns ownership. Close obsolete deliveries
   too. After processing Ended settle any outstanding consumers locally.
7. Main sends Park command `"1"` targeting `{"scope":...}`. Retired returns
   decoder credit `"21"` and fixed reservation `"11"` in separate records.
   Ended freezes the attempt. Parked acknowledges cleanup. Main can now
   stage again or send Shutdown with a command and reason. Bye echoes both.

In inspection mode grant `{"kind":"inspection","outputSet":"90","count":1}`.
Inspection has selection metadata and no payload. Consumption is synchronous,
so main sends no Release. Inspection also accepts working-format output.

### macOS shared variant

Launch directly from the surface owner with `--delivery shared-iosurface`
and `--rendezvous` as described [here](../iosurface/README.md).
Keep the picture count positive. Both output byte allowances can be zero.
Use `shared-iosurface` throughout negotiation and Stage. Require hardware
and RGBA8. Software and VideoToolbox inputs remain planes. There is no
adapter LUID. After Planned, send one surface right per reservation before
writing Grant. For a pair of outputs the binding looks like this.

```json
{
  "kind": "shared-iosurface", "outputSet": "90", "width": 320, "height": 240,
  "format": "rgba8", "alpha": "premultiplied", "reservationIds": ["12", "13"]
}
```

The worker receives the rights on the reader thread, drops withdrawn
answers and imports the surfaces on the producer thread. A missing or
mismatched right invalidates the grant. Picture has no payload. Resolve
it by Ready's actual set and the publication index and return Release
after the last read, as in the Windows variant.

### Windows shared variant

Start the worker directly from the process that owns the pool. Use
`--delivery shared-d3d11` and offer only that delivery in Hello. The
worker pins its parent process once at launch. A missing or inaccessible
parent, an ambiguous parent creation time or an unsupported platform
fails launch with status 2 before any output. There is no PID argument.
The picture count allowance still applies. Both `--picture-bytes` and
`--max-payload-bytes` may be zero even when main supplies rasters.

For the same example, change the Stage delivery to `shared-d3d11`, require
hardware and keep software decoding or select `{"lane":"d3d11va"}`. For a viewer request
`rgba8`. Wait for Planned before allocating the pool. Use its **exact**
`adapterLuid` for the D3D11 device. A null identity cannot authorize a
shared grant. Deny the plan if the device or budget is unavailable.

Create one distinct texture per destination at the quoted width and height.
Use `DXGI_FORMAT_R8G8B8A8_UNORM`, one mip, one array slice, sample count
one, quality zero, default usage, no CPU access, shader-resource and
render-target bind flags. Set both `D3D11_RESOURCE_MISC_SHARED_NTHANDLE`
and `D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX`. Obtain a read/write NT handle
from `IDXGIResource1::CreateSharedHandle` for each texture. Use key zero
for both acquire and release. A texture of the wrong kind or size fails
during binding with an output error after the previous scene has already
ended as replaced.

For example, replace the Grant outputs in step 3 with the following object.
The PID is the owning process's numeric PID. Handles are its unsigned
decimal **strings**, in output-index order. Read any native eight-byte
handle buffer as a little-endian unsigned integer without passing through
a JavaScript Number.

```json
{
  "kind": "shared-d3d11", "outputSet": "90", "width": 320, "height": 240,
  "format": "rgba8", "alpha": "premultiplied",
  "adapterLuid": "00000000:00000001", "ownerPid": 4200,
  "handles": ["420", "424"], "reservationIds": ["12", "13"]
}
```

Keep the original handles open and unchanged while the grant is provisional.
The reader checks the grant against the quote, checks the owner PID and
duplicates the handles from the pinned owner. Failure here produces Invalid
with the category in its detail followed by Ended and leaves the serving
scene intact. The producer checks each texture during import and closes
the duplicates. Ready identifies the actual generation and reports two
outputs. Withdrawn voids the provisional grant. Never reuse a provisional
handle value merely because the worker acknowledged the grant's serial.

In step 6 a Picture has `"delivery":"shared-d3d11"` and zero payload bytes.
For `publication.outputSet: "1"` and `publication.output: 0`, select the
first texture of the generation installed as `"1"` by Ready. Its
premultiplied RGBA8 pixels are complete when the record arrives. Keep the
whole publication identity, including scope, epoch and ticket. Each picture
needs its own consumer import. Count that reference before importing and
release it on the consumer's final-reference callback. Only then send the
exact Release if the generation is still live. Completion of a page bitmap
alone says nothing about outstanding GPU readers.

Keep the original pool and its handles alive until **both** worker ownership
has ended and every consumer import has released its reference. Ended or
confirmed process termination ends worker ownership of an installed pool.
Use a fresh pool for replacement. A late callback belongs to the old pool
and cannot release a replacement slot. Quarantine and keep charging a
retired pool with missing callbacks. A timeout cannot establish safe reuse.

Shared inspection uses the same decoder and adapter selection with the
ordinary inspection grant above. It needs no output textures.

### Replacements and failures

Keep one candidate and continue servicing the old scope during adaptation and
quotation. Before a session is known, park by `{"stageCommand":"1"}`.
Wait for all park receipts before another stage. A session-zero rejection
settles a command immediately. Every engine attempt has its own Ended,
including after a nonzero Refused or Invalid. Previous Ended precedes
replacement Ready. Approve only retained credits covering the entire new
slot demand and keep the original reservations until their final retirement.

Main answers each question once, with no blocking on graph changes. Keep
grants provisional even after acknowledgement. Withdrawn voids an answer
the engine did not accept. A filled capacity reply rolled back by the
engine instead produces Retired. Fixed reservations return at attempt end.
Output reservation IDs remain in main's generation ledger while readers
still own storage. Keep denial detail and fault kind in the application
log. The engine carries the denial category or host message and the worker
preserves the fault origin on Ended.

A scoped fault ends that attempt. A loop fault interrupts all attempts.
After a fatal loop exit the worker remains available for Shutdown, rejects
further stages and includes the cause in Bye. A negotiated protocol error
can produce one ProtocolError from the detecting endpoint. Never echo it.
An incompatible handshake closes without a numbered diagnosis.

## Embedding and threads

Call `worker::run(input, output, launch, factory)` once with owned streams
and an `Arc` factory. Use `Launch::offer` for the application's Conversation.
On Windows set `Launch::owner` to `Some(HandleOwner::current()?)` for an
in-process shared consumer, or `Some(HandleOwner::parent()?)` for the
launch parent. Use `None` for byte delivery. An ownerless launch offers no shared
route. The caller runs the producer, governor, sink and reports. A reader
dispatches input and duplicates shared handles, an adapter thread compiles
stages and watches producer retirement, and the transport thread writes
records. The optional file reader supplies stored frames. Decoder threads belong to the engine. Supply an `on_stuck` function
that terminates the isolated process if the producer cannot return. A
blocked stream can outlive the library call. Close the peer pipes to release it.

Software and named copy-back decoders supply `planes` under any delivery.
D3D11VA requires `shared-d3d11` delivery. Its eight-bit SDR inputs use
`d3d11` from NV12 surfaces. HDR and deeper inputs use `planes` from the same
adapter through copy-back. Decoder preflight makes this choice from the
[source declaration](../video/README.md#colour) before the engine quotes
the slot. A viewer can mix both source kinds. Planned and
Capacity include `sourceKind` on every slot. Grant selects the viewer's
delivery in `outputs.kind`. Inspection always uses an inspection grant.

When a D3D11VA source fails with other credits live, SourceFailed suspends
the scene in either inspection or viewer mode. Stage a replacement or
park it. The old session still owes Ended and can transfer healthy
decoders to the new session.
