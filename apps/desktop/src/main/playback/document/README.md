# Document attachment

Create one `createDocument(host)` per playback session. Attach the open
project after admission. The actor already satisfies `ProjectSource`.
The returned bigint identifies this view within the session. A new
attach detaches the previous view. Detach before close or replacement.
A replacement notification also detaches as a backstop.

`setRenderDivisor` participates in the same revision comparison as an edit.
The attachment retains the choice across views and parks. Preparation
sends it separately from the project on Stage, including on decoder retry.

- [contract.ts](contract.ts) defines the host and event stream.
- [project.ts](project.ts) walks the reachable picture and selects source
  inputs. Snapshots and all nested records must be immutable.
- [prepare.ts](prepare.ts) owns cancellable file and hardware work. Only
  completed proxy facts are cached per view. File versions use size and
  mtime in the same units as the project. Report filesystem-only changes
  with `reset()` if no material snapshot change accompanies them.
- [index.ts](index.ts) owns revisions and process selection. The
  [supervisor](../worker/README.md) owns graph serialization and loans.

## Host obligations

Provide a nonblocking scheduler such as `queueMicrotask`. The commit
subscriber saves the latest snapshot and schedules one projection for
the burst. Observations pause while a snapshot is pending. A worker
event or preparation completion that beats the scheduled turn checks
the latest snapshot before acting. An immaterial edit or coalesced undo
can keep the serving scope.

Choose `delivery` once for the launch. Resolve each source independently.
A D3D11VA choice becomes software under `bytes`. All other lanes keep
their resolved inputs under any delivery.

Set `requireHardware` for a hardware compositor with byte delivery. Both shared
deliveries require one. This is independent of decoder selection. Both
modes request RGBA8. The viewer requires it, and inspection needs only
selection metadata, so working-format output adds no information.

Supply trusted absolute project and derivative paths. For a selected
quick proxy, supply the probe's own size, mtime and media metadata.
`stat` checks a previous probe before reuse. Use the shipped hardware
resolver with the supplied file and class key. Declines and transient
unavailability should resolve to a negative answer. A rejected operation
fails preparation. A missing quick proxy selects the original when its
route carries a null path. A probe rejection for a selected path can
also mean project replacement, so it cannot authorize a source switch.
Stop underlying work on abort where possible. The attachment disconnects
its wait even when the operation ignores abort.

Independent sources prepare concurrently. Limit concurrent work at the
probe or resolver, and honor cancellation before admitting queued work.
Within a revision, aliases share one proxy probe per path and one
resolution per file version.

The launch function fills in the rest of the supervisor host and returns
the worker unchanged. Pass every event to the supplied callback, even
during launch and shutdown. A replacement can overlap a retiring process.
Keep each launch's reservations until the supervisor releases them.
See the [governor's decoder credits by source kind](../governor/README.md#decoder-credits).

An optional `pictures` provider receives the projected compositions and the
attempt signal. The prepared stage keeps the bindings across decoder retries.
The optional `holdPictures` callback pins the descriptions when Stage is
sent. Its release follows that command through rejection, Ended or worker
loss. A preparation PictureRefusal or page loss parks the worker. An engine
picture refusal reports its key and reason and the first matching layer ID
when known. For reachable Motifs, the viewer's `sequences` provider
supplies bindings. Its `miss` handler reconciles a structured Stage or
read refusal with the store and waits for the named ranges. Page invalidation
and restored coverage call `picturesChanged()`. This prepares the current revision again, keeping
the last submitted frame visible until the next opening delivers.

## Delivery

A revision starts at `preparing`. `staged` means the supervisor sent Stage.
Only `serving` enables observations. Supply a fresh sample on entry.
Inspection and Picture pass through unchanged. The sink owns the release
of a forwarded Picture, even across detach. The attachment releases
discarded pictures. Handle events synchronously without throwing.

Project refusals, denials and source failures leave the process available for
the next stage on the same delivery. A hardware source failure retries
the revision once with that file, version and accelerator excluded for the
session. Preparation reuses the other selections.

SourceFailed suspends the serving scene so its healthy decoders can transfer.
The engine waits for main. Granting the replacement ends the old scene.
Main parks it if the replacement is refused, denied or invalid, or if the
failed source has no retry. An explicit park also ends the suspension.
A page change retires the worker, and process loss discards the scene.

When the [governor](../governor/README.md#shared-decoder-limits) finds excess
shared demand, the attachment consumes the matching worker rejection before
parking the old scene or notifying the page. It stages the same revision
with a private copy of the compositions. Each moved layer points to its
own software pool entry named `sw:<layerId>`, prefixing another `sw:` until
the key is unused. Its `paths` entry resolves to the same file. Other layers
keep the original media ID. Multiple references to a composition expand
one authored layer into several clips. All of them move together.
The `staged` and `serving` records carry `degrade` with the layer IDs,
exceeded bounds and both requested and maximum sessions and pixels.

An unchanged fit takes one plan. Independent overlapping layers need at
most one further plan. Separating planes from shared textures can regroup
cuts and change slot maxima. Each further reduction removes at least one
remaining D3D11VA layer and therefore at least one hardware clip. For a
revision with L such layers, a pass takes at most L + 1 plans. A real
hardware failure starts a fresh pass with that failure excluded. A material
edit also starts fresh. Supply `hardwareLimits()`
from the same preview authority so a capacity wake reuses a reduced
stage while its bounds hold and reconsiders all eligible sources when
they change.

A denied plan carries the governor's original `planDenial`
alongside the worker's category. Signal `capacityChanged()` when a denied
request can try again. Other terminal outcomes wait for a different
picture, reset or attach.

A session-zero Refused with a host fault or exhausted identities means
the producer cannot accept another stage. The attachment retires that
process and resends the same prepared stage once on a fresh process.
A second such refusal retires the replacement and reports `failed`
with the event as its cause. Neither reply reports a project refusal.
A newer queued revision retains its own retry.

## Page availability

`availability(condition)` applies to the editor across project attachments.
A lasting park aborts the desired attempt and calls `worker.park()`. The
attachment keeps only the latest snapshot for the next projection. Worker
loss still invalidates the process, and capacity notifications cannot
retry an abandoned denial. Reset retires the process while parked and
leaves preparation for resume.

`availability('available')` schedules the ordinary projection turn. Edits
and repeated page edges in that turn share one preparation if it is still
wanted. A scoped slowdown first reconciles any pending edit, then parks
only a matching revision. It leaves the next edit free to schedule work.
A park removes the desired attempt, so even an unchanged projection gets a
fresh revision. The supervisor serializes Stage behind all Parked receipts.

Outside a lasting park a reset starts a fresh revision and process from the
latest snapshot. Hardware exclusions survive reset. Create a new session
to forget them.

Settled events include complete archives from retired processes while
the view remains attached. After detach the event stream is silent.
A host needing post-detach diagnostics can also record Settled in its
launch callback.
