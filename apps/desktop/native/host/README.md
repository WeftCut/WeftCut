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

Every option is a required `--name value` pair, exactly once, in any order.
Numbers are unsigned decimal digits. There are no worker environment settings
or configuration files. The arguments below form one example, with an
allowance for two overlapping two-output HD grants.

```text
weftcut-video-host --worker 29 --mode viewer --transport planes
  --max-header-bytes 4194304 --max-payload-bytes 8294400
  --lifecycle 64 --progress 2 --pictures 4 --picture-bytes 33177600
  --progress-us 100000 --retirement-ms 30000 --software-threads 2
  --seek-seed-us 1000000 --seek-min-us 250000 --seek-max-us 3000000
  --seek-history-weight 3
```

| Argument | Domain and meaning |
| --- | --- |
| `--worker` | Positive u64 process identity, also on handshake records |
| `--mode` | `viewer` or `inspection` for the process lifetime |
| `--transport` | `planes` or `shared-d3d11`. A shared launch currently offers no route and fails negotiation, even on Windows |
| `--max-header-bytes` | Positive u32 bootstrap and offered JSON ceiling. Include the largest project, expanded quote and reports |
| `--max-payload-bytes` | 0 through platform isize maximum per record, positive for a planes viewer |
| `--lifecycle` | 2 through 65535 FIFO records including inspection and automatic park receipts |
| `--progress` | u16 snapshot slots including the in-flight write. Zero skips all snapshots |
| `--pictures` | u16 queued and in-flight pictures, positive for a planes viewer |
| `--picture-bytes` | u64 total queued and in-flight payload bytes, positive for a planes viewer |
| `--progress-us` | u64 minimum interval between forwarded serving callbacks per session. Zero allows every callback |
| `--retirement-ms` | Positive u32 deadline for interruption, retirement and final delivery together |
| `--software-threads` | 1 through 16 FFmpeg threads per software decoder, independent of the grant's decoder owners |
| `--seek-seed-us` | u64 initial forward seek cost |
| `--seek-min-us`, `--seek-max-us` | u64 lower and upper bounds for the learned interval, minimum no greater than maximum |
| `--seek-history-weight` | u32 parts of history per new key interval. See engine `cursor::SeekPolicy` |

Size picture allowances for the sum of all outputs that can overlap through
write completion, including those from retired generations. Budget at least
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
explicit nulls for nullable members. Project is the adapter's JSON object.

The worker offer is version 1.0 with the launched mode and limits, no features
and only the launched supported transport. Wait for HelloAck before sending
numbered records. The application should supply a schema-8 document with
probed media and a trusted path per used media ID. Select a decode path
explicitly for every used viewer video. A layer's media ID is independent
of its path. See [describe](../project/src/lib.rs) and the
[engine hosting guide](../engine/README.md) for scene, policy and quote details.

### Worked example

For the viewer launch above, take a 320 × 240, 30/1 composition with one
software video at position zero. The following IDs are illustrative. Echo
the IDs actually received. The arrows give the order for this example.
Progress may interleave.

1. Main sends Hello with worker `"29"`, mode `viewer`, transports
   `["planes"]`, the launch ceilings and no features. The worker sends HelloAck.
2. Main sends Stage command `"1"`, view `"8"`, revision `"9"`, the document
   and paths, `planes`, `rgba8`, requireHardware false and policy
   `{"leadFrames":0,"observationExpiryUs":"1000000","cutLookaheadUs":"0","decodeAhead":false,"prepareNext":false,"gpuTimeoutMs":10000}`.
3. Planned supplies scope `{"view":"8","revision":"9","session":"1"}`,
   plan and request `"1"`, one slot and the resource quote. Main reserves
   the approved resources, then sends Grant echoing scope, command, plan and
   request with decoderThreads and maxActiveDecoders 1, allowSpare false,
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
The caller runs the producer, governor, sink and reports. A reader dispatches
input, an adapter thread compiles and submits stages, and the transport
thread writes records. Decoder threads belong to the engine. The adapter
also watches producer retirement. Supply an `on_stuck` function that
terminates the isolated process if the producer cannot return. A blocked
stream can outlive the library call. Close the peer pipes to release it.

Planes supports software and named copy-back decoders available on the host.
There is no automatic retry on a different decoder, D3D11VA over planes,
shared output, handle import or cross-process clock calibration.
