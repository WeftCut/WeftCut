# Playback worker wire

Use one link for one launch. See the [worker guide](../../../../native/host/README.md)
for arguments, exit status and examples, and [Conversation](../../../../native/host/src/wire/conversation.rs)
for the duplex rules. This directory owns framing, the closed 11.0 schema, launch
identity and agreement, direction, contiguous serials, monotone acknowledgements
bounded by accepted sends, payload shape and terminal dispatch. The codec works
in both directions for scripted peers. Only the link speaks for main.

Stage carries a required positive u16 `renderDivisor` and a required
`pictures` list binding each layer ID to null or a key, width, height and
nullable frame. The required `sequences` list carries one decision per Motif
layer. Each `layerId` has a nullable `sequence`. Null skips the layer.
Supply a stable U `key` from the title key space, the trusted frame
`directory`, original `width` and `height`, positive
`frames` count, `grid` in frames per second, exact `startUs` and positive
`rate`. Each ratio uses `num` and `den`. The grid uses u32 numbers.
Start and rate use decimal U strings except for the signed I numerator
of `startUs`. Planned supplies the resulting picture dimensions and
storage quote for every delivery.

A host needs no frame inventory. The worker checks the plan before
submission. A missing drawn file produces session-zero Refused with
`reason.refused.absent` containing `key` (U), `layer` (string) and `ranges`.
Each range is a half-open interval of content frames with u32 fields
`start` and `end`. The worker sends sorted, disjoint ranges and merges
adjacent intervals. A later failed read reports a single-frame range.
See [viewer recovery](../desktop/README.md#stored-motif-pictures).
A change to the closed record shape requires a new major version on both peers.

Stage policy sets the input window in root frames with `pictureLead` and
`pictureBehind`. On PictureRequest the supervisor checks the granted scope
and binding. The link accepts one PictureAnswer per open request. Echo
request and dimensions. A null reason carries packed rows up to the input
ceiling, independent of the output ceiling. A refusal carries no payload.
The encoder copies the input view once into the frame. Wait for the upload's
PictureReceived before another upload. Other controls can proceed, including
refusals. PictureOwner moves a shared question without changing its ID.
See [ownership and withdrawal](../../../../native/host/README.md#supplying-pictures).

## Files

| File | Responsibility |
| --- | --- |
| [index.ts](index.ts), [model.ts](model.ts) | Public exports and closed record schema |
| [codec.ts](codec.ts) | Symmetric framing and validation |
| [reader.ts](reader.ts) | Incremental input and payload loans |
| [link.ts](link.ts) | Negotiation, numbering, output FIFO and terminal dispatch |
| [streams.ts](streams.ts) | Node pipes and writable backpressure |
| [testing/corpus.ts](testing/corpus.ts) | Test fixtures from the Rust record and conversation corpora |

## Connecting

Import from this directory. Pass binary streams to
`connect(stdout, stdin, { worker, mode, delivery, limits }, consumer)`.
Use the launch ceilings verbatim. Hello immediately offers the single
launched delivery, `bytes`, `shared-d3d11` or `shared-iosurface`. Respond to
HelloAck inside `record(header, payload, link)`. Switch on `header.kind`
and read `header.body`. The body is separate because some messages carry
their own member named kind. A `Body<'Planned'>` is the quote without
framing or serials. Use `link.send({ kind, body })` for each intention.
An accepted send returns its serial. A send racing termination returns
`undefined`. Every other refusal throws a `WireError` without consuming
a serial, queuing bytes, calling `fault` or ending the conversation. Catch
refusals where you send, including inside callbacks. For example, a Stage
over the header ceiling leaves the serving scene running.
Shutdown is single-use and bars Stage. The link checks the Bye echo.

- `picture(header, size)` returns an exact writable Uint8Array, null to
  decline storage, or a WireError for a bad admission. Omission declines
  storage. This callback sees the header **before** delivery. Never detach
  or mutate the loan or change the header here. If input stops mid-picture,
  reclaim the loan without publishing.
- For a Picture, `record` distinguishes the cases by `header.body.delivery`
  and `payload`. With `bytes`, payload is the original filled view or `null`
  if you declined storage. With either shared delivery, payload is an empty Uint8Array
  and the link never calls `picture`. The publication identifies a texture
  whose pixels are ready. Both kinds still require ownership bookkeeping.
- `checkBye(header)` may return a WireError for outstanding controller obligations.
  It runs after the Shutdown echo check and before terminal dispatch.
- `link.fail(new WireError(violation, path))` stops dispatch on a ledger
  violation. In `fault(error, report)`, call `report?.()` to queue the
  diagnosis. It returns false on reuse, EOF, exhausted serials or insufficient
  header allowance. An incompatible handshake has no report. Bye and a
  received ProtocolError are terminal before their callbacks. Extra input
  faults once without a reply. Check `link.terminal` and `link.error` for
  the original disposition and local error.
- `queuedRecords` and `queuedBytes` (bigint, including prefixes) count
  records awaiting transfer to the writable. Budget Node's writable buffer
  separately. `end(reason)` distinguishes bye, boundary and truncated.
  A peer diagnosis followed by EOF ends at a boundary. `io(error)` reports
  stream failure separately. The adapter leaves closing the pipes to you.
- Keep callbacks synchronous, nonthrowing and nonblocking. If a callback
  throws during input, `push` propagates the original exception and stops
  dispatch. Later input faults as `closed` without parsing or offering a
  diagnosis. Return a WireError from `picture` to reject admission.
  Only the adapter drives input and takes output on a connected link.
  For deterministic tests, use `new Link(launch, consumer)`, `push(chunk)`,
  `take()` and `end()` directly. Use `encode(from, header, limits, payload?)` and
  `decode(from, frame, limits)` for a scripted worker. Decode borrows the
  payload. A `Reader` handles arbitrary chunks from a single sender. Check
  its error after each push and partial at EOF.

## At the controller boundary

1. **Apply each delivery synchronously.** The instant delivery starts, every
   new send acknowledges that serial. Update the ledger before calling out.
   A deferred handler can send a reference to an already acknowledged
   retirement or withdrawal. The worker faults that reference. A crossing
   can be stale only while the retirement or withdrawal is unseen. Two
   records in one chunk have separate callbacks with no event loop turn
   between them.
2. **Own picture storage.** Check the actual binding and exact byte count
   before lending a destination. Keep it writable until completion. Discarding
   pixels still leaves the publication to settle. A pipe write never returns
   an output. Account for incomplete reads and surviving page readers even
   after replacement or process loss.
3. **Budget the FIFO and drain both pipes.** Sends never wait for room.
   The [Rust transport](../../../../native/host/src/transport/mod.rs) classifies
   Observe as lifecycle. Only worker Progress has replacement rights. Sample
   observations before sending if needed. Keep servicing stdout during
   backpressure and shutdown. Drain stderr independently.
4. **Preserve the first diagnosis.** A negotiated local protocol fault permits
   one matching ProtocolError. Never echo a peer diagnosis. Check Bye.fatal,
   reportingFailed and process status independently. Own deadlines, child
   termination, incomplete evidence and loan reconciliation on loss.

JSON.parse keeps the last duplicate key. Rust rejects duplicates. Send plain
JSON project objects, with their own spelling, number rules and nesting limit.
All protocol option fields require explicit nulls. U and I are bigint in memory.

## Controller ledger

Planned and Capacity carry `sourceKind` (`planes` or `d3d11`) on each
slot. Check `delivery` against the launch through HelloAck, Stage, Planned,
Ready and Picture. A viewer grant names it in `outputs.kind`. SourceFailed
suspends the serving scope until replacement or park. It does not settle
credits or end the session.

| Grant field | Required u32 range | Ready echo |
| --- | --- | --- |
| `decoderThreads` | 1 through slot count, zero without slots | Yes |
| `softwareThreads` | 1 through 16 regardless of slot count | No, it applies only to new software decoders |
| `maxActiveDecoders` | 1 through slot count, zero without slots | No |

For desktop capacity decisions see the [governor’s decoder credits by source kind](../governor/README.md#decoder-credits).

- **Graph.** Use separate increasing positive Stage and Park commands. Track
  one candidate and one serving scope. Block Stage until Ready or finalization
  and all Park receipts. Match command, view, revision, output, hardware
  policy, delivery and scope. Require increasing positive sessions and one
  quote with a positive plan. Keep serving the old scene through adaptation.
  Refused or Invalid with session zero settles immediately. Otherwise require
  one Ended per attempt, including rejected or unquoted attempts. Previous
  Ended precedes replacement Ready. Match Progress to the serving scope.
- **Questions.** Requests increase across plan, capacity and picture
  questions together. Answer each ID once. Grant and DenyPlan echo scope,
  command and plan. CapacityAnswer echoes scope. PictureAnswer addresses
  the request even if ownership changes. Capacity must name the live plan and distinct,
  nonempty quoted slots. Allow one foreground and one authorized single-slot
  spare question. A new question on that lane settles the previous acknowledged
  answer. Ready settles the plan. Withdrawn can void even an acknowledged
  answer before settlement. Undo provisional allocations and burn issued IDs.
  At Ended require all picture questions settled, withdrawn or transferred.
  Withdraw other unanswered questions and settle remaining answers.
- **Resources.** Validate owner and active decoder counts against slots,
  spare eligibility, fixed charges, mode, format, dimensions, packed size,
  byte payload ceiling, generation, count, distinct positive reservations and
  handles. Inspection has one synchronous destination. Match Ready to a valid
  grant by scope, plan, command, count, owner threads and delivery. Use its increasing
  positive outputSet, independent of the proposed ID. Grant one distinct new
  credit per slot in order, all above every prior batch in both lanes. Retain
  only a distinct subset of quoted credits covering the new demand. Transfer
  surviving approvals at old Ended. Reconcile Retired once at the final
  holder, including rolled-back answers, tolerating unacknowledged repeats.
  No held credits remain for an ended scope. Account separately for fixed
  reservations at attempt end and generation storage through last use.
- **Publications.** Match Picture or Inspection to mode, serving scope, actual
  set, available output index and increasing positive ticket. Only the owner
  returns the exact scope, epoch, set, output and ticket after the last reader,
  even across epoch changes. No Release for Inspection. Duplicate or mismatched
  live releases are stale. Settle locally after Ended. Send Observe to opening
  or live scopes, leaving sequence and expiry to playback. Late Observe,
  Release and scoped Fault can cross retirement only for that exact nonzero
  scope. A loop fault affects all attempts.
- **Retirement.** Park by Stage command before learning the session, including
  across Ready, or by known scope. Retry only the same target before seeing
  retirement. Pending retries share a receipt. Each distinct command earns
  one Parked with matching scope and retired set, even on non-park ends,
  session-zero rejection or a crossing Park. Expect the worker's automatic
  batch in command order immediately after retirement or a crossing request.
  Retire crossing history through main's acknowledged serial. Send Shutdown
  once, stop staging and require completed attempts, receipts and reports
  before the matching Bye.

### macOS shared pools

The [macOS binding](../../../../native/host/README.md#macos-shared-variant)
uses the grant's reservation IDs to match the ordered rights. No native
pointer or port name goes on the wire. Consumer lifetime follows the
same rule as Windows.

### Windows shared pools

Follow the [worker's Windows shared variant](../../../../native/host/README.md#windows-shared-variant)
for texture descriptors and failure timing.

- **Owner and route.** Launch directly from the pool owner. The worker pins
  its launch parent. Supply that process's numeric PID as `ownerPid` in the
  shared grant. There is no PID launch argument. Keep a picture count
  allowance even when both byte ceilings for pixels are zero. Require hardware
  and request RGBA8 for viewing. D3D11VA shares eight-bit NV12
  inputs and copies deeper inputs back as planes. Software and copy-back
  sources may share the same stage.
  Shared inspection uses the same decoder and adapter selection with an
  ordinary inspection grant and no textures.
- **Adapter and handles.** Wait for Planned. Create the device on its exact
  `adapterLuid` (eight lowercase hex digits per half, high:low) and echo it
  in the grant. Deny a shared viewer plan if that identity is null, the
  device is unavailable or the budget is insufficient. Allocate a fresh pool
  for each generation, with one distinct premultiplied RGBA8 texture per
  output at the quoted dimensions. Use read/write NT handles and a keyed
  mutex with key zero for acquire and release. Read eight-byte handles as
  unsigned little-endian bigint. Pair distinct nonzero handles with matching
  reservation IDs in output-index order.
- **Provisional grants.** Keep original handles open and unchanged through
  admission. Acknowledgement alone never permits reuse. Withdrawn voids the
  grant. Owner, adapter or duplication failures can reject a candidate while
  the old scene serves. Texture import can fail after the old scene has ended.
- **Consumer lifetime.** Resolve each publication through Ready's actual
  outputSet and output index. Count a separate reference before each import.
  Wait for its final-reference callback, even if the page bitmap is complete.
  Return the exact Release only while that generation is live. A late callback
  belongs to the old pool. Keep the pool and original handles until Ended or
  confirmed process termination has ended worker ownership **and** all imports
  have released their references. Quarantine and keep charging a retired pool
  with missing callbacks. A timeout cannot prove safe reuse.
