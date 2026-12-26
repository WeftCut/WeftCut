# Hosting one playback worker

Import `startWorker` and its types from this directory. Each call launches
one child. Keep the returned `Worker` until `Settled`. To recover, create a
new worker with a fresh launch identity and choose the revision to stage.
Keep charging the first worker's loans independently.

[contract.ts](contract.ts) defines the host boundary. See the
[worker guide](../../../../native/host/README.md) for the launch domains
and [wire guide](../wire/README.md) for record fields. The
[integration test](worker.integration.test.ts) is a complete host with
a scripted clock and recorded stdout.

## Files

| File | Responsibility |
| --- | --- |
| [index.ts](index.ts), [contract.ts](contract.ts) | Public entry point, intentions and host types |
| [process.ts](process.ts) | Launch, diagnostics, deadlines and exit |
| [ledger.ts](ledger.ts) | Graph, receipts, events and attempt history |
| [pictures.ts](pictures.ts) | Concurrent pulls, cancellation, upload ordering and receipts |
| [resources.ts](resources.ts) | Admission, grants, credits, storage and reader holds |
| [testing/scripted.ts](testing/scripted.ts) | Test child, clock, governor and protocol examples |
| [worker.integration.test.ts](worker.integration.test.ts) | Real worker, prefix replay and seeded viewer interactions |

## Host inputs

- Supply the executable, its entire environment including loader paths,
  and every `Launch` value. The default spawner is Node's `spawn`. Both it
  and an injected spawner receive `windowsHide: true`. A substitute
  must return a Node-style child with separate binary pipes, asynchronous
  `spawn` or `error`, then `exit` and `close` after the pipes drain.
  Both optional hooks take Node's numeric PID.
  A launcher’s Windows job can prevent the app from assigning a child to
  its own job. If `guard` returns false or throws, the host receives
  `GuardError` and the worker continues. Closing the parent's end of stdin
  still ends an unguarded worker. Only a successful guard gets a matching
  `release` at confirmed exit. A failed release also emits `GuardError` and
  leaves the exit status intact.
- Supply `after(ms, callback)` returning a cancellation function. Use a
  monotonic clock. Schedule asynchronously, even for zero. The four
  `deadlines` are bigint milliseconds. Handshake starts at launch.
  Each sent Stage runs to Ready, rejection or Ended. Each distinct Park
  runs to Parked. Repeated calls leave that deadline unchanged. Shutdown
  runs from send to Bye. Bye starts the exit deadline.
- `queue.records` and `queue.bytes` bound queued control records after each send.
  Bytes include framing. Budget Node's writable buffer separately. Send
  only the observations you want delivered. Every accepted one is FIFO.
- `stderr(line, truncated)` receives UTF-8 lines without line endings,
  including an unfinished last line. `tailBytes` bounds both the raw suffix
  decoded into the archive and the prefix retained for each line. On
  overflow the sink immediately gets the complete characters that fit and
  `truncated` set to true. The reader discards the rest through the newline.
- Use bigint for 64-bit identities, serials, times and byte counts. Slot and
  output indices, dimensions and counts are numbers. Pass plain JSON for
  the project. Treat specs, launch values, loan descriptors, event bodies
  and questions as immutable. Keep callbacks nonblocking. Only `pullPicture` can return a Promise.
  Events can issue intentions and return pictures immediately. Governors,
  lease releases and the scheduler must be nonthrowing and must not reenter
  the worker. Handle sink errors in the host, including returning any
  picture whose readers are finished.

## Host pictures

Choose `launch.storeBytes` for reuse across seeks and revisions. Zero
disables caching. The queue allows one bounded binary PictureAnswer
separately from `host.queue`. Size the control queue for Stage headers
and other outstanding controls. The output ceiling `launch.maxPayloadBytes`
applies only to Picture.

Pass bindings with each `stage(spec)`. The optional `spec.pictures` maps
layer IDs to null for an empty layer or to `{ key, width, height, frame? }`.
Keep each key (u64 bigint) stable for the same immutable pixels and extent.
Implement `host.pullPicture({ key, width, height }, signal)` to return a
`Uint8Array` of [packed rows](../../../../native/video/README.md#supplied-pictures)
or null when unavailable. Either result can be a Promise. Honour the
AbortSignal to stop obsolete work. Main releases the input after encoding.

The optional frame is the rectangle the layer's anchor refers to, in
raster pixels. See [placement](../../../../native/video/README.md#supplied-pictures).

The ledger keeps bindings by attempt. Only a granted candidate or serving
scene can request a bound key and extent. The worker coalesces shared
requests. A PictureOwner transfer keeps the same pull running. A withdrawal
aborts it, discards late results and leaves a crossing upload charged until
its receipt. Staging a new revision leaves serving pulls alone.

Each pull has the graph deadline. Missing providers, null results, wrong
lengths, errors and timeouts become refusals. A PictureRefusal preserves
the provider's reason. The worker includes key and reason in Ended.
Completed rasters wait for the previous upload's PictureReceived.
Controls, including refusals, can proceed throughout. Every answer has
a receipt watchdog. A candidate waiting for its own pictures uses the
pull and receipt deadlines until its opening can proceed.

## Intentions and events

Methods return true for an accepted intention, including one waiting for
negotiation or graph settlement. False means unavailable, refused or
failed. No method waits for pipe progress. Events are synchronous and
ordered by delivery. A synchronous spawn error can report through Settled
before `startWorker` returns.

1. `HelloAck` opens the link. `stage(spec)` may run earlier. Only the latest
   unsent spec survives. A superseded candidate gets one Park by Stage
   command. The next Stage waits for candidate settlement and all Park receipts.
   A local encoding refusal emits `Unsent` with view, revision and wire error.
   The current scene continues serving.
2. For a quoted attempt the governor answers before `Planned` is emitted.
   `Ready` installs the actual output set. An older scene's `Ended` always
   precedes replacement `Ready`. A rejection is `Refused` or `Invalid` with
   `previousSceneUsable`. Session zero finishes there. Every other attempt
   owes `Ended`, including an unquoted attempt. Its body carries origin,
   reason, secondary causes and final counters. If the application sent
   DenyPlan, Refused, Ended and the archived attempt carry `planDenial` with
   the original local denial object. Only its reason and detail cross the
   wire. The worker echoes only the category.
   A withdrawn answer can appear here even if a different cause ended
   the attempt.
3. `observe(sample)` uses the serving scope, falling back to a known opening
   scope. It refuses a missing scope. Playback owns sequence and expiry.
   Serving events include `Progress`, `Picture` and `Inspection`.
   `fault(problem)` requires the exact live scope or null for the whole loop.
   The host logs its own fault kind and capacity denial details.
4. `park()` clears the unsent spec and parks both candidate and serving
   scene if present. Repeating `park()` for a target with a pending receipt
   is a no-op, including across Ready. Each Park earns a `Parked` after retirement,
   including crossings with Ready, rejection or spontaneous end.
5. `shutdown(reason)` is single-use and closes public intentions immediately.
   Outstanding questions, returns and reports continue to settle. `Bye`
   requires all attempts and receipts finished. Check `fatal` and
   `reportingFailed` independently of the status.
6. A terminal failure emits one `Failure` with the first diagnosis. An
   eligible local protocol error queues one matching report. A peer
   diagnosis gets no echo. A deadline, overflowing queue or broken link
   cancels all operation deadlines, stops new work immediately and requests
   SIGTERM. Only the exit deadline remains. If the child remains
   alive for the exit interval, the supervisor requests SIGKILL. Neither
   signal releases resources. Use Failure to stop waiting for an operation.
7. After confirmed exit and pipe drain, `Exit` gives the status classification
   and `Settled` delivers the only archive. It records each public attempt's
   first terminal event, including a downstream Fault or process failure.
   `complete` means final counters arrived. Otherwise the last progress, if
   any, is incomplete evidence. Process evidence includes exit, Bye, first
   failure and stderr tail. `retained` lists each outstanding picture by
   scope and full publication. Late returns still work and emit no events.

## Governor and lifetime

Both methods must decide immediately. Deny with a wire category and
detail when capacity would require waiting. Stage again when the host
knows capacity has changed. Each new lease must be a distinct object.
The ledger calls its original `release()` exactly once.

- `plan(quote, existing)` receives a map from eligible quoted credit IDs to
  their original leases. Return decoder threads and maximum active decoders
  in 1 through the slot count, both zero for no slots. Supply
  `softwareThreads` in 1 through 16 independently of the slot count.
  Each new software decoder uses that grant for its lifetime. Allow a spare only
  when preparation is possible. Approve a distinct subset in
  `retainedCredits`. The host certifies that each reservation covers the
  entire destination slot, including later clips and decode-ahead. Only
  surviving approvals transfer at old Ended. Grant also supplies a fixed
  lease and one output-set lease. The ledger allocates reservation IDs and
  a proposed generation. Use Ready's actual generation for pictures.
- Fresh decoder credits arise only in `capacity(question)`. Supply one
  lease per slot in question order or deny the whole batch. The
  [desktop governor](../governor/README.md#decoder-credits) owns the
  charges for each source kind. The ledger issues increasing IDs across
  both lanes. Retired returns each credit at its final holder.
  A fixed reservation lasts until Ended, including when its retirement
  notice arrives earlier.
- An incompatible plan grant returns its loans before DenyPlan. The
  `resource` denial detail names the failed check. An unencodable grant
  also returns its loans immediately. Withdrawn
  reverses an unsettled answer even after acknowledgement. IDs stay spent.
  On process loss, confirmed exit and pipe drain settle remaining worker
  ownership. Timeout and a successful pipe write prove nothing about reuse.
- Supply `inspection` with just a lease for its one synchronous destination.
  Inspection has no return function. For `bytes`, supply nonoverlapping
  writable views of exactly the quoted packed RGBA8 size. Keep each
  attached and writable. The delivered `bytes` is that same filled view.
  A truncated picture never reaches the sink.
- For `shared-d3d11`, launch directly from the Windows pool owner, require hardware
  and follow the [shared variant](../../../../native/host/README.md#windows-shared-variant).
  Use the quoted adapter LUID, numeric owner PID and distinct nonzero bigint
  handles in output order. A null adapter cannot authorize a viewer pool.
  Keep the handles unchanged for the lease lifetime. Bind each publication
  by actual generation and index. There are no picture bytes.
- On `SourceFailed`, stage a replacement or park the suspended scope.
  Its decoder credits remain live through the replacement decision.
- For `shared-iosurface`, pass the launch rendezvous and require hardware.
  The supervisor authenticates the spawned PID at HelloAck before staging.
  Supply the count and a synchronous sender that transfers rights tagged
  with the ledger's reservation IDs before Grant. See the
  [macOS binding](../../../../native/host/README.md#macos-shared-variant).
- For every viewer delivery call `event.release()` after the last reader
  or import reference ends, even for discarded frames. Repeated calls do
  nothing. While live, this sends the original scope, epoch, generation,
  index and ticket. After retirement it settles locally. The whole set
  stays charged until both worker ownership and all reader holds end,
  even across replacement and exit. Keep the return functions for
  quarantined sets. The archive is a snapshot, never a release authority.
