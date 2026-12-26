# Desktop playback governor

Call `createDesktopGovernor(options)` once per launch and pass the result
to [`startWorker`](../worker/README.md). Both admission calls are synchronous.
A plan reserves the scene and output set. After Ready, each Capacity
question borrows a whole batch of decoder credits. A refusal rolls back
only that call. The worker owns the resulting leases.

## Files

| File | Responsibility |
| --- | --- |
| [index.ts](index.ts) | Public types, plan admission and inspection outputs |
| [hardware.ts](hardware.ts) | Empty-pool fit and layer selection |
| [decoders.ts](decoders.ts) | Decoder batches and retained credit eligibility |
| [reservations.ts](reservations.ts) | Charges, rollback, release and notifications |
| [testing/budgets.ts](testing/budgets.ts) | Isolated budgets and a test resource ledger |
| [governor.integration.test.ts](governor.integration.test.ts) | Inspection with a real worker |

## Host inputs

Pass one `GovernorOptions` object.

- Supply [`previewGpuBudget`](../../previewGpuBudget.ts) as `preview` and
  [`gpuBufferBudget`](../../gpuBufferBudget.ts) as `buffers`. The preview
  authority must use **that same buffer budget**. Share both instances
  across launches, including workers still settling.
- Pass [`reserveResources` and `resourceSnapshot`](../../resources.ts) as
  `resources.reserve` and `resources.snapshot`. Supply
  `resources.limitMiB: () => resourceAllocation().work_mib` from the
  [resource policy](../../../shared/resource-policy.ts). The ledger makes
  the admission decision. The snapshot and limit explain a refusal.
  Supply `resources.onRelease` for decreases in reserved MiB.
- Set `delivery` to the launch delivery, `bytes`, `shared-d3d11` or `shared-iosurface`.
  A quote for another delivery is refused. Capacity omits this field.
- Supply an `outputs` provider matching the launch mode and delivery.
- Return current settings from `policy()` on every question. Keep the
  budget settings getters live too. A lower limit leaves existing loans
  intact and applies to new admissions.
- Desktop admission uses `track` to record each committed reservation
  until its charges return and `wakes` to filter returns by owner before
  notifications coalesce.

| Policy field | Meaning and range |
| --- | --- |
| `decoderThreads` | Positive safe integer maximum for foreground decoder owner threads. For each plan, [desktop policy](../desktop/policy.ts) defaults to `max(2, resourceAllocation().task_threads)`. |
| `softwareThreads` | 1 through 16 threads per newly opened software decoder. Viewer and copy use the current `task_threads`. Inspection uses one while Pixi decodes the same sources. |
| `maxActiveDecoders` | Positive safe integer maximum for foreground decoders, including inactive bindings. |
| `allowSpare` | Boolean. Allow one extra owner thread and a separate spare loan only when the quote permits preparation. Turning this off also refuses new spare questions. |
| `outputCount` | Integer from 1 through 65535 for viewers. Exactly 1 for inspection. |

Both foreground maxima are capped at the quoted slot count. With no slots
the grant sets both to zero and disables the spare. A transfer keeps an
offered live credit only when its storage kind still matches and its
reserved area and rounded buffer bytes cover the entire destination slot.

## Output providers

Use `inspectionOutputs` for inspection on either delivery. Its single
synchronous destination needs no host storage.

A viewer provider declares `kind` and implements `acquire(quote, count)`.
The governor charges the set before calling it. Use the quoted dimensions,
format, delivery and adapter. Return fresh `Outputs` with the declared
kind, exactly the requested count and one lease for the whole set. On
refusal, clean up any partial allocation and return a `Denial` with detail.
Keep acquisition and release synchronous and avoid reentering the worker.

All viewer routes require packed RGBA8. For `bytes`, supply `bytes` with
nonoverlapping writable views of exactly `outputBytes` each, within the
launch payload limit. For `shared-d3d11`, supply `shared-d3d11` with the quoted
adapter LUID, the owner PID and distinct live handles in output order.
Require hardware and refuse a null adapter for D3D11.
For `shared-iosurface`, allocate a fresh packed RGBA pool synchronously.
Return its count, lease and a sender for the ordered reservation IDs.
The GPU charge is identical to D3D11. Follow the
[worker's storage rules](../worker/README.md#governor-and-lifetime).
Keep all storage valid until the set lease releases, even across replacement
or process exit while readers remain.

## Charges and lifetimes

Let `N` be the output count and `A` a slot's coded pixel area. The GPU
budget charges the resource ledger for each buffer itself. Direct ledger
claims use zero threads and round up to whole MiB.

| Quote field | Authority | Amount | Lease |
| --- | --- | --- | --- |
| `sceneBytes` and `targetBytes` | GPU buffers, `preview` | Sum of both byte counts | Fixed |
| `readbackBytes` | Resource ledger | Aligned staging bytes | Fixed |
| `outputBytes` | GPU buffers, `preview` | `N × outputBytes` on every route | Output set |
| `outputBytes` on the byte route | Resource ledger | `2 × N × outputBytes` for worker packets and main views | Output set |
| Output size, format and adapter | Output provider | One complete set | Output set |
| `retained` | Existing decoder reservations | No additional charge for an approved transfer | Original credit |
| `spareBytes` | Same decoder authorities | Actual slot demand only when a spare is borrowed | Spare credit |
| `candidatePeakBytes` and total `codedPixels` | Existing and new reservations | Aggregate estimates, no separate charge | Underlying leases |
| Slot count and `preparationPossible` | Thread policy | Foreground maxima and spare permission | Grant |

### Decoder credits

Each slot holds a pool of `4A × ceil(inputBytes / (4A))` bytes, where
`A = width × height = codedPixels`. This rounds up to whole RGBA surfaces.
The buffer budget also reserves the pool's memory on the ledger. The
separate decoder estimate comes from [`previewDecoderMiB`](../../previewGpuBudget.ts).

Charge each slot by its `sourceKind`. Sum these charges across both kinds
and add the fixed and output charges above. Delivery only affects outputs.

| Source kind | Input pool | Preview sessions and coded area | Decoder memory on the ledger |
| --- | --- | --- | --- |
| `planes` | GPU buffers, kind `preview` | Neither. The user's decoder limit does not apply. | `previewDecoderMiB(A, 'copy')` |
| `d3d11` | Same GPU buffers through the preview budget | One session and `A` pixels, subject to both live limits | `previewDecoderMiB(A, 'shared')` (24 bytes per pixel) |

Only the shared preview authority limits the pool to 1 through 16
surfaces. Planes require a nonempty pool. Both kinds keep the area
and actual pool size for retained credits. The engine's foreground
ceiling applies for both kinds.

Fixed charges last through Ended. Decoder credits return at final
retirement. Withdrawal unwinds a provisional answer. On process loss
the worker settles its ownership after confirmed exit and pipe drain.
Reader holds still apply.

## Shared decoder limits

Before any reservation, [hardware.ts](hardware.ts) compares the number and
summed coded area of the plan's D3D11 slots with both maxima from the live
preview snapshot. Each slot counts once, including a proposed transfer.
Current usage matters only at Capacity. A retained shared pool keeps its
original charge, so transfers can spend only the area left after accounting
for the destination slots.

Keep the largest coded slots on hardware first to save the most software
decoding work. Break ties by ascending authored layer ID, which survives
slot renumbering. A layer spanning several slots ranks by its largest
slot and must fit in full under both maxima. Count only slots not already
kept across a cut. Skip an unfit layer and try the next one.

An over-limit quote returns a denial whose local `degrade` names the selected
layer IDs and the two comparisons. The [document](../document/README.md)
requests a new quote. The worker sees only the ordinary DenyPlan category
and detail. The discarded quote holds no output set or decoder credits.

## Denials and retry

The wire reasons are `sessions`, `area`, `bytes`, `resource`, `threads` and
`refused`. Limit details name the condition and show `asked`, `held` and
`limit` in the relevant units. Only shared textures can be denied `sessions`
or `area`. Preview budget denials identify the slot and input bytes.
Planes refuse inconsistent dimensions or an empty pool.
Ledger failures include the error. A delivery mismatch names both
deliveries. Provider denials preserve the provider's detail.

Subscribe with `const watch = governor.onRelease(recheck)` **before** trying
admission. Check availability immediately and recheck on notification.
A wake means capacity may have changed. It reserves nothing. Call `watch.stop()`
when done to cancel future notifications, including one already queued.

A returned preview session or shared GPU buffer wakes subscribers. This
includes Motif buffers and the final reference to a retired texture.
Releases before delivery coalesce into one microtask per subscription so
the callback runs outside worker cleanup. Duplicate returns, governor
rollback and settings changes alone do not wake subscribers.
The callback receives `preview`, `buffers` or `ledger`. Use
`watch.ledger(true)` after a resource denial has unwound and
`watch.ledger(false)` when the wait ends. The ledger has no session
identity. A late return of the same attempt's storage resets its baseline.

`denialAmounts` retrieves the numeric request, usage and limit from a
governor denial in main. The worker still receives only reason and detail.
