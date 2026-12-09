---
status: accepted
---

# An export failure names its kind, its subjects and the call that fixes it

Date: 2026-12-09

It builds on ADR 0111 (shared export jobs), ADR 0156 (no silent outcomes) and
the error model in `docs/mcp.md`. The panel keeps its generic headline, and
nothing falls back without the user's click.

The small fixes it depends on have landed (#339): the encoder cache (F4),
the output probe before the job (F5), the AAC rate snap (F9), 10-bit width
alignment (F10) and the name length checked at prepare (F11). This decision
gives the error exits they leave behind a kind. It does not redesign them.

## Context

When an export fails, the user asks their agent to fix it, but the agent
learns almost nothing:

- **Most failures carry no code.** Only 2 of the 18 error exits in
  `renderer/app/exportRunner.ts` attach one. `exportJobController.settle`
  turns the rest into `code: "export_failed"` plus the UI's `t()` text. That
  text is in the UI language (Chinese for a zh-CN user) and names no media,
  layer or Motif id.
- **Native failures arrive as display strings.** For example:
  `Permission denied (os error 13) at path …/.weftcut-probe-…` or
  `ffmpeg stdin: Broken pipe …`. `describeFault` recognises only Node errno
  text and the resource tag, so none of 7 such strings sampled from the
  native side matched.
- **No error says what to try.** Nothing points to
  `settings.hw_accel: "software"`, no tool can point a layer at another media
  item, and nothing checks an export before it starts.

`docs/mcp.md` promises that "a failed job's `error` carries its family's
variant and data". Before this decision that held only for the resource
family. Three facts constrain the design:

- napi async exports, `ipcMain.handle` and MessagePorts carry only a message
  (`shared/motifs/errors.ts`). That is why `[motif:<code>]`,
  `resource-capacity-exceeded: {json}` and `ffmpeg-stalled` ride inside
  messages.
- The error model already has `options[]`, and nothing may live only in
  `structuredContent`.
- The encoder cache key includes the acceleration.

## Decision

### 1. One closed set of export faults

`src/shared/exportFault.ts` defines `ExportFault`, a union keyed by
`error` (the variant), with each variant's data flat and in snake_case. That
is the shape `ExportJob.error` already documents. "Fault" matches the
existing `ExportState.fault` and `describeFault`. In the table, `media` means
`{ media_id, label, path }`, and `encoder` means
`{ engine: "native" | "webcodecs", name, hardware: boolean | null }`.

| Variant | Data | Produced at |
| --- | --- | --- |
| `NoMaterial` | `stream: "video" \| "audio"`, `range` | the start gate (§3) for video; audio-only `produced: false` |
| `RendererCannotDraw` | `renderer`, `missing[]`, `layer_ids`, `needs` | capability check |
| `RendererUnavailable` | — | ready timeout, renderer gone |
| `EncoderUnavailable` | `engine`, `codec`, `bit_depth`, `option`; native: `acceleration`, `attempts[]` of `{ adapter, detail }` | no WebGL; registry `NoCapableEncoder` / `InvalidIntent`; WebCodecs `smokeEncode` false |
| `EncoderFailed` | `stream: "video" \| "audio"`, `encoder`, `codec`, `bit_depth`, `width`, `height`, `stage: "start" \| "encode" \| "finish" \| "stalled"`, `frames_sent` | native sink start/write/finish, audio encode tail, ffmpeg watchdog, WebCodecs `VideoEncoder` error callback |
| `MotifUnavailable` | `motif_ids`, `motifs[]` | the start gate (§3) |
| `MotifFrameFailed` | `motif_id`, `layer_id`, `t_us`, `cause` (Motif error code) | `worker/motifStream.ts`, where a frame's read fails with a Motif code; `layer_id` is the layer's own id, `t_us` the frame's root time |
| `MediaUnavailable` | `media[]` with `state: "missing" \| "changed"`, `layer_ids` | the start gate (§3), from `poolFiles` source state of the original file (a proxy or conform of it does not stand in), for video and image layers drawn in range when video is exported and audio layers heard in range when audio is (an unmuted layer in a role the mix plays), Groups included |
| `MediaUnreadable` | `media[]`, `stage: "probe" \| "proxy" \| "conform" \| "decode"` | `ExportProxyFailed`, conform tracker, decoder open (resource plan and Worker), an image the range draws that failed to load in the export Worker |
| `AudioEffectFailed` | `failures[]` of `{ layer_id, label, effect_id, effect_kind, cause: "conform" \| "bake" }` (`effect_id` null for the chain) | `runAudioFxGate` |
| `DestinationRefused` | `path` (the user's file, never the probe), `reason: "permission" \| "no_atomic_publish" \| "name_too_long" \| "not_a_folder"`, `limit_bytes?` | `publication::prepare` / `publish` |
| `DiskFull` | `path` (on the full volume: the file a write failed on, or the folder a failed child wrote into), `volume: "temp" \| "destination"`, `free_bytes` | see below; the start gate's folder check below `DISK_FULL_FLOOR_BYTES` |
| `ResourceBusy` / `ResourceBudget` | the admission data | admission |
| `ExportFailed` | — | anything else (IPC fault, no project, an unclassified throw) |

A readiness gate reports every item that failed together, so `MediaUnreadable`
and `AudioEffectFailed` carry lists.

Any variant may also carry `detail`, the lower layer's own English text (an
io error, ffmpeg's stderr tail with its line order fixed). It is for reading
only, and nothing branches on it.

**Native faults are classified in Rust and cross napi as a tag.**
`native/src/export/fault.rs` holds a serde `ExportFault` for the native kinds.
Its Display form is `[export-fault] {json}`. Each kind is classified where
the typed fact still exists:

- **`DestinationRefused`**: `io::ErrorKind::PermissionDenied`;
  `ENAMETOOLONG` → `name_too_long`; a hard link and a no-replace rename that
  both fail → `no_atomic_publish`. Each names the caller's path.
- **`EncoderFailed`**: the sink's own `EncoderPlan` supplies the adapter name
  and whether it is hardware; the audio tail names its codec's encoder,
  never hardware. The stage is the call that saw the child fail: `start` for
  a spawn or a frame write before any frame was taken, `encode` for a later
  write (and the audio tail), `finish` at the sink's finish. The watchdog's
  `Stalled` error (`ffmpeg::is_stalled`) gives `stage: "stalled"`, so a
  stalled hardware encode still names its hardware encoder.
- **`DiskFull`**: a direct write fails with `io::ErrorKind::StorageFull`.
  When a sink, mix or mux child fails, the free space on that child's output
  volume is measured at the failure, before cleanup. Below
  `DISK_FULL_FLOOR_BYTES` (64 MiB, `native/src/export/fault.rs`) it is
  `DiskFull`, whatever the stderr says. The start gate's folder check (§3)
  refuses a destination below the same floor. ffmpeg reports a full
  disk only as text, and that text can be missing, so this check comes
  before `EncoderFailed`. A full disk therefore never shows the
  software-retry button. `volume` is `temp` when the folder is under the OS
  temp folder, where main places the intermediates, else `destination`. A
  mux failure on a volume with room has no kind (a stream copy has no
  encoder to blame) and reads `ExportFailed`.
- **`EncoderUnavailable`**: the registry's `EncodeUnavailable` is mapped, not
  wrapped: `engine: "native"`, the bit depth in bits, `acceleration` as the
  `hw_accel` value (`auto`, `software`), and `attempts`. `InvalidIntent` has
  no codec of its own, so it names the request's.

One TS function, `decodeExportFault`, reads the tags where a native message
enters TypeScript: the runner's catch sites and main's start gate (§3). A test on
each side pins the same literal, as `motif_error.rs` does. A landmine comment
notes that `anyhow` drops an inner tag under outer context, so these errors
leave Rust through `{e:#}`.

**The renderer produces kinds, not sentences.**

- Each `kind: "error"` site sets `fault`. The tags that exist today are
  decoded in `shared/` at the same catch sites: `resource-capacity-exceeded`
  becomes `ResourceBusy` / `ResourceBudget` via `resourceFailureReason`,
  and `ffmpeg-stalled` becomes `EncoderFailed { stage: "stalled" }`. A Motif
  failure code becomes `MotifFrameFailed` where the frame is read, the one
  place that knows its Motif, layer and time; the catch sites do not read the
  `[motif:<code>]` tag.
- The panel's substring tests become tests on the kind, and its visible text
  stays as it is.
- The folded technical details show `faultDetail(t, fault)`: one localized
  sentence per kind, then `fault.detail`.
- A job main failed reaches the panel as its record, read back with
  `jobFaults`, and takes the same path, whichever side failed. Faults the
  start gate refused together keep the first's headline, and the details
  say each one.

**Main writes the agent's record through one helper.** `settle` sends
`{ state, fault }` and no message. Three places write `j.view.error`:
`finish()`, `update()`'s `awaiting_retry` branch, and the `cleanup_failed`
catch. All three call `recordError(view, code, fault)`, which:

- **writes `message`** with `faultMessage(fault)`: English, no `t`, naming
  cause, subjects and options in words, as the error model requires;
- **writes `options`** (§2);
- **strips Electron's IPC wrapper** from `detail`;
- **upgrades an `ExportFailed`** whose `detail` holds Node errno text, and
  fills in the resource data, through `describeFault`, once.

`exportRecordForAgent` in `server.ts` stops rewriting and is deleted. `code`
keeps today's values (`export_failed`, `motif_unavailable`,
`renderer_cannot_draw`, `encoder_unavailable`, `finalization_failed`,
`output_unavailable`, `renderer_unavailable`, `cleanup_failed`). `error` is
the field to branch on. A finalization failure reads
`code: "finalization_failed"` with the kind of its cause.

```json
{ "code": "export_failed", "error": "EncoderFailed", "message": "<English>",
  "stream": "video", "encoder": { "engine": "native", "name": "h264_nvenc", "hardware": true },
  "stage": "encode", "width": 5120, "height": 2880, "detail": "ffmpeg exited …",
  "options": [ … ] }
```

The job view gains `encoder: { engine, name, hardware }`.
`export_video_sink_start` returns its plan instead of only logging it, so a
software encode under `auto` is never silent, and the panel can decide on
the button (§4). The runner reports it with `export_job_update { encoder }`,
since only the renderer knows a WebCodecs encode.

**Start-gate faults refuse; the running export's faults fail the job.** An
agent's `start_export` already refuses before a job exists for settings and
path errors. The faults of the start gate (§3) join that refusal set:

| Code | Variants |
| --- | --- |
| `invalid_params` | `NoMaterial` (video), `DestinationRefused` |
| `invalid_request` | `MotifUnavailable`, `MediaUnavailable`, `DiskFull` |

Every other fault (`RendererCannotDraw`, `EncoderUnavailable`,
`EncoderFailed`, `MediaUnreadable`,
`MotifFrameFailed`, `AudioEffectFailed`, `ResourceBudget`, …) is found by the
running export and fails the admitted job, with the same variant. A UI job
reserves its slot first and fails in view.

### 2. What the agent does next: `options[]`, not a new `next`

Remedies go in the error model's existing `options[]`, and each one is also
said in `message`. Three reasons:

- A separate `next` would duplicate `options[]`.
- The description rules keep moment-of-failure explanations out of tool
  descriptions.
- Most remedies need the failing job's ids, which the description cannot
  know.

An option is one of `{ action: "call", tool, args?, change?, layer_ids? }`
(`args` sent as they are, `change` the argument paths the agent picks new
values for, `layer_ids` the clips to make the call once each for),
`{ action: "read", resource }`, `{ action: "wait", retry_after_s }`,
`{ action: "ask_user", about }` and `{ action: "new_request_id" }`. Every
failed job offers `new_request_id`, because reusing the id returns the same
failed job (F14). An option names only a tool and arguments the catalog
offers at that moment; the error-vocabulary gate checks each against it.

| Variant | Options |
| --- | --- |
| `NoMaterial` | read `project://tracks`; `start_export` with a `range` over material or `include_*` changed |
| `RendererCannotDraw` | `ask_user` (host lacks WebGL2/WebGPU); `delete_effect` / `update_layer_params` / `delete_transition` on its `layer_ids` |
| `EncoderUnavailable` | `get_export_options` (compatibility); `start_export { from_job_id, settings: { codec } }`; `encoder_engine` when `option` names it |
| `EncoderFailed`, hardware | `start_export { from_job_id, settings: { hw_accel: "software" } }` |
| `EncoderFailed`, otherwise | `ask_user` with `detail` |
| `MotifUnavailable` | repair or trust the Motif, or remove its layers |
| `MotifFrameFailed` | `preview_motif` (`local_t_s` the agent's to choose) / `read_motif` on `motif_id`; `start_export { from_job_id }` once |
| `MediaUnavailable` | `import_media` of the original file (same bytes relink the item); else import the replacement and `update_layer_params { patch: { media_id } }` on each of `layer_ids`; `ask_user` |
| `MediaUnreadable` | `import_media` of the same file (re-runs a failed derivative); repoint as above |
| `AudioEffectFailed` | `update_effect` / `delete_effect` on `layer_id` |
| `DestinationRefused` | `start_export { from_job_id, output_path }` in another folder (the project's `output/`); `retry_export { filename }` while `awaiting_retry` |
| `DiskFull` | `ask_user` to free space on `volume`; another disk's `output_path` for `destination` |
| `ResourceBusy` | wait `retry_after_s`, then a new `start_export` |
| `ResourceBudget` | `ask_user` about `setting` |
| `ExportFailed` | `ask_user` with `detail` |

A job awaiting retry (only finishing failed) offers `retry_export` and
`cancel_export` on its `job_id`, then `ask_user`, in place of the kind's
own options: it holds the export until one of them ends it.

**New: `start_export { from_job_id }`.** The base is the named terminal
job's resolved settings, range, `output_path` and conflict policy. `preset_id`
and `settings` overlay it, and a new `request_id` is required. An agent
re-running a UI job that was allowed to `overwrite` gets `fail`, because MCP
never overwrites. The named job is a completed, failed or cancelled job of
the open project whose settings resolved; `range`, `output_path` and
`on_conflict` sent with it override too, and its experimental 10-bit opt-in
carries over. It is one optional field on an existing tool. Without it,
the agent copies a whole resolved settings object back and can get one field
wrong.

**New: `media_id` on the VideoClip, ImageOverlay and Audio arms of
`update_layer_params`.** The Motif arm already takes `motif_id`, and the
convention is one `update_*` per resource. On the wire it is `media_id`,
stored as the existing `media` field. The repoint is per layer:

- **Kind.** The new item's kind must fit the layer: a VideoClip takes a
  video item, an ImageOverlay an image, an Audio layer an audio item or a
  video item with an audio stream. Otherwise it refuses with
  `MediaKindMismatch { layer_id, layer_kind, media_id, media_kind, link_id }`.
- **Duration.** The layer's source window must lie inside the new item's
  duration. Otherwise it refuses with
  `SourceTooShort { layer_id, media_id, src_out_us, duration_us, link_id }`
  and never clamps. One case is narrower. An un-retimed Audio window may
  already run past its old item into silence (ADR 0038); such a window passes
  when the new item is at least as long as the old one, because everything it
  played from the old item still fits. An image has no duration, and an item
  whose duration is unknown is not checked, as validation does not check it.
- **Kept.** Transform, effects, keyframes, retime and role stay. The change is
  one recorded commit, so one undo takes back the layer and its partners.
- **No-op.** Sending the current id refuses as a no-op (ADR 0156), and the
  no-silent-outcomes gate sends `media_id` alone.
- **Link partners.** The partners are the members of the layer's link whose
  kind plays media and whose `media` is the layer's old item, so a camera
  clip and its own audio move together. A member on another item stays, such
  as a voice-over linked to B-roll or a recorder's track synced to the
  camera: moving it would replace a recording the user chose with one the
  call never named. The moved partners are echoed in `siblings`. Each partner
  is checked by its own kind and window, and if one cannot take the new item
  the whole write refuses, naming it and the link (`link_id`) and the
  `update_link { remove_layer_ids }` call that takes it out first. A locked
  partner refuses with `LinkLockedMember`, as a fanned-out trim does. There
  is no escape flag; the link edit is the explicit way to repoint one member
  alone. ADR 0052 fans out move, trim and split over a link; this extends it
  to the source. A pool-wide "replace this item everywhere" is not part of
  this decision.

### 3. A fixed, cheap gate at every start

Every export start, from the UI and from an agent, passes one gate in main
(`ExportJobs.gate`, `main/exportJobs.ts`) before any heavy work begins. It
holds only checks that are cheap to make. A heavy check stays where it runs
today, inside the running export, which already names its fault's kind.

**Order.**

1. **The request.** The arguments' shape, `preset_id`, `from_job_id`,
   settings validation, `output_path` (absolute, the settings' extension, a
   name a file system holds) and an `on_conflict: fail` collision. Each
   error refuses alone, and first, as `InvalidArgument`, `PathNotFound`,
   `PathExists`, `ExportPresetNotFound` or `ExportJobNotFound`. Nothing on
   disk is touched.
2. **The cheap faults, collected.** In this order:
   1. `NoMaterial` (video): the export of the range draws nothing. Main
      walks the layers with the same walker as the Motif and media checks.
      The runner's own guard is deleted, so one function answers.
   2. `MotifUnavailable`: a Motif the range draws cannot render.
   3. `MediaUnavailable`: an original file the range reads is missing or
      changed.
   4. The folder check, `export_prepare_output`. It reports
      `DestinationRefused`, or `DiskFull` when the folder's volume has
      under `DISK_FULL_FLOOR_BYTES` (64 MiB) free. That floor is the one a
      failed child is judged by, and it is measured before anything is
      written. A check that fails without a kind refuses alone, as
      `OutputUnavailable`.

A derivative that already failed is not judged here. The running export
enqueues a failed conform again, and its decode routing can read a source
without its proxy, so either export can still finish; a refusal at the
start would block it until the user re-imports the file.

**Everything found is refused together**, so one round fixes it all. The
refusal carries the first fault flat, as a single fault is refused. With
several, it adds `faults`, listing them all (the first included), each with
its own `options`. One `message` says each fault and each option, numbered.

The envelope code is `invalid_params` only when an argument fixes every
fault (here, `NoMaterial` and `DestinationRefused`), else
`invalid_request`. A UI start reserves its job first and fails it in view.
The job's `error` has the same shape. The panel keeps the first fault's
headline and says every fault in the folded details.

```json
{ "code": "invalid_request", "error": "NoMaterial", "message": "3 problems stop this export, … (1) … (2) … (3) …",
  "stream": "video", "range": { "t_start_us": 0, "t_end_us": 2000000 }, "options": [ … ],
  "faults": [ { "error": "NoMaterial", …, "options": [ … ] },
              { "error": "MediaUnavailable", "media": [ … ], "layer_ids": [ … ], "options": [ … ] },
              { "error": "DiskFull", "path": "/home/u/Videos", "volume": "destination", "free_bytes": 1048576, "options": [ … ] } ] }
```

**No side effects before the gate passes.** A refused start leaves no
staging file and makes no folder. A folder still to be made (the project's
`output/`, or a UI path's missing folders) is checked through the nearest
folder above it. Its probe file is removed. The folder is made, and its
staging file written, only once the gate has passed.

**What stays in the running export**, failing the job with its kind:

- the real-size encoder (`EncoderUnavailable`, `EncoderFailed`);
- decode, proxies and audio conforms (`MediaUnreadable` at `probe`,
  `proxy`, `conform` or `decode`): a conform that failed before the start
  is enqueued again, and fails the job only if it fails again;
- Motif frames (`MotifFrameFailed`);
- audio effects (`AudioEffectFailed`);
- the renderer's readiness gates (`RendererCannotDraw`, `ResourceBudget`);
- a disk that runs out while writing (`DiskFull`).

**Dropped: `check_export`, the real-size encoder probe and the disk-use
estimate.** The owner chose a fixed cheap gate over a separate preflight
tool. A preflight would have run the renderer's gates a second time without
their side effects. It would also have opened a second encoder session at
the real size, beside preview, and estimated disk use from a bitrate that
static content often undershoots. All of that would buy a forecast of
failures the export already names by kind when they happen. No MCP tool is
added.

**What the gate cannot know:** hardware encoder limits and real-size
support; a corrupt packet mid-file; a Motif capture timeout; disk use
beyond the floor; files changed after the start; whether admission is busy
(a wait, not a failure).

### 4. The "Retry with software encoding" button

- **Shown** on a failed job whose fault is `EncoderFailed` with
  `encoder.hardware: true` and `hw_accel: "auto"`, at any stage, `stalled`
  included. That case keeps its hint text, and the button carries out what
  the hint says. It is not shown for:
  - `EncoderUnavailable`: under `auto`, software was already tried;
  - CRF: it already encodes in software;
  - WebCodecs: it reports `hardware: null`;
  - `DiskFull`: it is classified first.
- **Does** `export_job_start { from_job_id, settings: { hwAccel: "software" } }`
  on click. The settings, range, path, conflict policy and overwrite consent
  are the same, and it is one new job. The panel follows the new job.
- **Retries this one export only.** It never writes `hwAccel` to
  `export.json` or a preset, never offers to save Software as the project's
  encoder, and never retries without a click.
- **The next `auto` export probes hardware again.** A hardware failure drops
  its encoder cache entry; it is not remembered for the session. Remembering
  it would be a silent fallback across exports.
- **The agent's equivalent** is the `EncoderFailed` option in §2, which takes
  the same path through main.
- **Encoder cache.** A software job resolves the key
  `{ codec, bit_depth, Software, rate_control }`, so the failed hardware
  entry cannot affect the retry.

### 5. Compatibility

- **MCP additions:** on every failed job's `error`, the `error` variant, its
  data, `detail` and `options`; the job's `encoder`;
  `start_export { from_job_id }`; `faults` on a start-gate refusal (and a UI
  job's `error`) that found several; `media_id` on three
  `update_layer_params` arms. No new tool.
- **MCP behaviour changes, all toward the documented contract:**
  - `error.message` is always the English agent sentence. The raw text moves
    to `detail`, and message text was never a contract.
  - An agent's `start_export` refuses video `NoMaterial` and the media and
    disk faults before a job exists, instead of answering
    with a failed job, and refuses every one it finds together.
  - A request error (path, extension, name, collision) now refuses before a
    missing Motif or media file is looked for; it used to come after them.
  - A WebCodecs encoder that cannot encode, and no encoder left after the
    native one could not start, read `code: "encoder_unavailable"` (they read
    `export_failed`), the code `EncoderUnavailable` already had.
- **Unchanged:** the other `code` values, the job states, and the envelope
  codes of existing variants. `fixtures/mcp/rust-catalog-snapshot.json`
  covers Rust tools only, and every tool touched here is a TS tool, so the
  snapshot stays the same.
- **Formats:** none change. That covers the project schema (`media_id` writes
  the existing `media`), `export.json`, presets, the Motif store, `.wcpk`,
  trust, and the window and layout files. Job records and the encoder cache
  live in memory only.
- **Gates:** `mcp.description-budget`, `mcp.schema-semantics`,
  `mcp.docs-coverage`, `mcp.no-silent-outcomes` (`from_job_id`, `media_id`),
  and `mcp.error-vocabulary` extended to export records: every fault kind as
  a failed job, a job awaiting retry and a refusal is in the model, its
  options callable, and so is a refusal of several start-gate faults
  together; `message` carries no errno prefix, `os error` or IPC
  wrapper. `detail` is a listed exception for errno text, because it is the
  lower layer's own words, kept for reading; it never carries the IPC
  wrapper.

**Tests:**

- **Exhaustiveness.** A table typed over every `ExportFault["error"]` makes a
  variant without a message, options, envelope code or `faultDetail` key fail
  to compile; a fixture per kind checks each says its options and subjects.
- **English at the boundary.** A runner given a zh-CN `t` produces a fault
  whose record `message` is English.
- **One producer test per kind**, asserting the kind and its ids at the
  failure point:
  - runner tests with injected `render`, `capability` and IPC: audio
    `NoMaterial`, `RendererCannotDraw`, `EncoderUnavailable`,
    `MediaUnreadable`, `AudioEffectFailed`, `MotifFrameFailed`, and a tagged
    native rejection;
  - `exportJobs.test.ts`: video `NoMaterial`, `MediaUnavailable` (a missing
    image too), `DestinationRefused`, `DiskFull`, and a failed conform
    that does not refuse the start;
  - Rust: a stand-in ffmpeg that exits under a hardware plan →
    `EncoderFailed`; a nearly full volume → `DiskFull`, not `EncoderFailed`,
    and at the folder check before anything is written; a read-only folder
    → `DestinationRefused` naming the user's path; the tag literal.
- **The gate.** Several start-gate faults at once are refused together, in
  the gate's order, from the agent's start and as the UI job's failure
  alike; a request error refuses alone and first; a refused start leaves no
  folder and no staging file; one fault is refused exactly as before.
- **E2E.** CI has no GPU, so a stand-in `e2e_failing_hardware_encoder`, like
  `e2e_stalled_encoder_ms`, reports a hardware plan and exits. One spec clicks
  the button and asserts that a second job ran in software and completed.
  `mcp-export` asserts that the failed record offers that call.

## Audit findings

| # | Here |
| --- | --- |
| F1 | The headline stays. The details now come from the kind, and §4 adds the button. |
| F2 | The contract (§1). |
| F3 | The start gate (§3) refuses every cheap fault at once; `from_job_id` and `media_id` (§2). |
| F4 | `EncoderFailed`, the button and its option; the next `auto` export probes hardware again. |
| F5 | `DestinationRefused` naming the user's path. |
| F6 | `DiskFull` measured at failure, and refused at start when the destination is under the floor. No disk-use estimate (§3). Moving intermediates onto the destination volume is out of scope. |
| F7 | `MediaUnavailable` (images too: export stops drawing a missing image as nothing), `MediaUnreadable`, the `media_id` repoint (`SourceTooShort` refuses a shorter replacement). |
| F8 | Out of scope: a hang has no failure point. A job watchdog is its own proposal and adds a kind here. |
| F9 | An audio encode that still fails is `EncoderFailed { stream: "audio" }`. |
| F10 | A remaining `PackYuv420p10` throw is `ExportFailed`. |
| F11 | `DestinationRefused { reason: "name_too_long" }`; publish keeps `awaiting_retry`. A name too long for any file system still refuses as `InvalidArgument` before a job. |
| F12 | `MotifFrameFailed` with ids. An in-export frame retry is out of scope. |
| F13 | Out of scope: a completed job's degradation list is its own proposal. Missing images are covered under F7. |
| F14 | `new_request_id` option; `VideoEncoder` error → `EncoderFailed`; docs fixed. Cleanup lock and sleep blocking are separate small fixes. |
| F15 | `ResourceBudget` offers `ask_user`. Changing the memory target from MCP, or a proxy-decode export, is out of scope. |

## Delivery

Each PR ships on its own.

1. **Fault contract, TS side.** `shared/exportFault.ts` (union,
   `faultMessage`, `faultOptions`, `faultDetail`, the three existing tags
   decoded); the runner's error exits, `settle`, `recordError`, per-kind
   `exportRefusal`, deleting `exportRecordForAgent`; panel kind checks, i18n,
   doc corrections. Native kinds read `ExportFailed` until PR 2. Options name
   only what the catalog offers then: `start_export` with a new `request_id`
   in place of `from_job_id`, and no repoint.
2. **Native faults.** `export/fault.rs`; classification in the sink, mix, mux
   and publication; the `[export-fault]` tag decoded; the sink returns its
   plan so the job gets `encoder`.
3. **Software retry.** `from_job_id`, the button, the e2e stand-in and specs,
   before/after screenshots.
4. **Media.** `MediaUnavailable` before a job exists; the export image path throws;
   `MediaUnreadable` at its failure points; `media_id`.
5. **The start gate.** Request errors first; then video `NoMaterial` moved
   from the runner into main, and the folder check with
   its disk floor, all collected with the Motif and media faults and refused
   together (`faults`); nothing made or staged by a refused start.
6. **Motif frame faults.** `MotifFrameFailed` with its ids.

Order: 1, then 2 and 3. PRs 4 and 6 need only PR 1. PR 5 comes last.

## Consequences

- An agent branches on `error.error`, reads the ids and calls an option; it
  never parses prose or UI-language text.
- A new failure path picks a kind or lands in `ExportFailed`, where review
  sees it. The panel looks the same plus one button.
- A new cheap check joins the start gate's list and is refused with the
  others; a heavy one stays in the running export and names its kind there.
- Message tags go from three to four; a structured napi error object could
  replace them all later.
