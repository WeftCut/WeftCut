# Export

Export renders the project's root composition to one file. Pixel work (export
Worker, encode exits) is in [`render.md`](render.md); the audio mixer is in
[`audio.md`](audio.md#export-mixer). This doc covers settings, orchestration,
finalization and the job/preset surfaces.

## Pipeline

`ExportJobs` (`src/main/exportJobs.ts`) admits one job per app session (UI or
MCP, [ADR 0111](adr/0111-ui-and-mcp-share-session-export-jobs.md)). Every
start, the UI's and an agent's, passes one **start gate** (`gate`, ADR 0192
§3) before any heavy work:

1. **The request** — settings, the output path, its extension and name
   length, and an `on_conflict: fail` collision. An error here refuses alone.
2. **Cheap faults, collected** — in order: a video export that draws nothing
   in range (`NoMaterial`, rather than encoding black), a Motif that cannot
   render, a media file missing or changed (`MediaUnavailable`), and the
   destination folder check `export_prepare_output`
   (`DestinationRefused`, or `DiskFull` when the folder's disk has under
   `DISK_FULL_FLOOR_BYTES`, 64 MiB, free). Every fault found is refused
   together, so one round fixes them all.

A refused start leaves nothing behind: no staging file, and no folder. A
folder still to be made (the project's `output/`, or a UI path's missing
folders) is checked through the nearest folder above it and made once the
gate passed. A passing check leaves the same-directory staging file; main
then allocates encoded temp files in the OS temp dir
(`weftcut-export-<id>-video.{mp4|mov}`, `-audio.{m4a|mka}`). The renderer's
`createExportRunner` (`src/renderer/app/exportRunner.ts`) then runs, in
order:

1. **Readiness gates** — decode-routing/proxy readiness for video referenced
   by the range; audio conform and baked-effect readiness for audible layers
   ([`audio.md`](audio.md#readiness-and-errors)).
2. **Encode target** — `resolveEncodeTarget` (render.md § Encode exits);
   resource plans from `prepareExportResourcePlans`.
3. **Admission** — `admitExportResources` reserves one working set, the
   audio mix included
   ([ADR 0104](adr/0104-export-finalization-retains-admission-and-encoded-files.md)).
4. **Audio and video together** — `exportProjectAudioOnly` writes the encoded
   audio file while the Worker renders the half-open range into the native
   sink or the WebCodecs fMP4 path. A failed mix stops the video and is the
   failure reported; both finish before mux, and temp files are removed only
   once the mix has settled.
5. **Finalization** — stream-copy mux into the staging file, then publication.

The heavier faults are found here, during the running export, and fail the
job with their kind: an encoder that cannot open or fails at the real size,
a source that will not decode or a proxy that fails, a Motif frame, an audio
effect, the memory budget, a disk that fills while writing.

Audio-only (`includeVideo: false`) skips the video stages and writes the audio
straight to the staging path. Video-only keeps the full pipeline and omits the
audio input at mux.

## Settings

`ExportSettings` lives in `src/shared/exportSettings.ts` (the renderer module
re-exports it); Rust stores the project's `export.json` as opaque JSON.
`mergeSettings` overlays a saved blob on `DEFAULT_EXPORT_SETTINGS` and snaps
invalid combinations instead of failing: an intermediate codec forces `mov`;
an audio codec the container cannot hold becomes AAC; an invalid bit depth is
reset; a `webcodecs` encoder pin with an intermediate or 10-bit falls back to
`auto`; an unknown `decodeEngine` becomes `auto`; a non-positive
`maxBitrate`/`bufferSize` becomes `null`.

| Codec | Containers | Bit depth | Engine |
| --- | --- | --- | --- |
| H.264 | mp4, mov, mkv | 8 | native, or WebCodecs pin |
| HEVC | mp4, mov, mkv | 8, 10 | native; WebCodecs pin for 8-bit only |
| AV1 | mp4, mkv (ffmpeg's MOV muxer rejects AV1) | 8, 10 | as HEVC |
| ProRes | mov | 10 | native only |
| DNxHR | mov | 8 | native only |

10-bit HEVC/AV1 is experimental: the dialog labels it and confirms the click
because preview stays 8-bit SDR; MCP must pass `allow_experimental_10bit`.
AAC muxes into any container; Opus only into `mkv` (Opus-in-MP4/MOV playback
is unreliable in Chromium). Audio-only output is `.m4a` (AAC) or `.mka` (Opus).
Audio `sampleRate`/`channels` of `null` follow the composition; a
composition rate the audio codec cannot encode is written at 48 kHz
([audio](audio.md), `target_sample_rate`).

The packaged ffmpeg sidecar must carry every encoder export can select on its
OS, or packaging fails, naming the missing ones
(`scripts/after-pack-encoders.mjs`). That means each hardware adapter the OS
probes, one of each codec's software adapters (AV1: libsvtav1 or libaom-av1),
`aac` and `libopus`. The list is `scripts/sidecar-encoders.json`; a Rust test
in `export/encoder_registry.rs` rebuilds it from the catalog, so the two
cannot drift.

### Rate control

`rateMode` selects one of two exclusive shapes; Rust models it as the
`RateControl` enum in `export/encoder_registry.rs`, so "CRF with a peak" is
unrepresentable.

| `rateMode` | ffmpeg args |
| --- | --- |
| `vbr` | `-b:v target`; with a peak, `-maxrate peak -bufsize buf` |
| `cbr` | `-b:v target -maxrate target -minrate target -bufsize buf` |
| `quality` | `-crf n` (plus `-b:v 0` on libaom-av1) |

The quality preset only seeds the target bitrate (`computeBitrate`:
`w × h × fps × bpp × codec multiplier`); typing a bitrate flips it to `custom`,
so the effective bitrate is always on screen. `maxBitrate`/`bufferSize`
default to `null`: no `-maxrate` under VBR, and `-bufsize` = 2× the ceiling,
derived only in the registry. A defaulted peak would silently re-rate old
projects. Invariants:

- A peak below the target is rejected (`bitrateConstraintIssue` disables
  Export; `validate_intent` rejects before spawning ffmpeg).
- CBR ignores a stored peak.
- Peak and buffer are native-only; `maxBitrateApplies` / `bufferSizeApplies`
  gate both the dialog rows and the IPC payload.
- An encoder is probed, and its choice cached, for the shape it will run: a
  plain target, a target under a peak, and a constant rate are three
  capabilities. libsvtav1 takes a plain target only, so AV1 with a peak or
  CBR is written by libaom-av1 where both are bundled.

### Frame rate and range

The export frame rate may differ from the composition's. Output frame `i`
draws composition frame `first + floor(i × composition rate / export rate)`,
counted from the range's first frame (`worker/frameGrid.ts`). At the
composition rate every frame of the range is drawn once. At a lower rate a
cut on a composition frame can show up to one export frame late. A
frame-exact hand-off should export at the composition rate
([`data-model.md`](data-model.md#timeline-field-alignment-composition-frame)).

The range is not persisted: the dialog holds full project or a custom
`[startUs, endUs)`, and `clampExportRange` returns `null` (never the whole
project) when nothing usable remains. Every stage receives the same range; the
Worker resets output timestamps to start at 0 and Rust trims the audio mix to
it.

## Audio

`export::export_audio_only_cancellable` plans the mix
(`audio::mix::plan_for_project`, or role stems from `audio::retime` when any
layer is retimed), pipes 65 536-frame f32 blocks into ffmpeg's limiter + encode
tail, and returns `false` without spawning ffmpeg when the range has no audible
layer. Skip rules, the encode tail and the conform gate are in
[`audio.md`](audio.md#export-mixer).

## Finalization

`export::mux_to_file` runs `ffmpeg -i video [-i audio] -c copy <out>`. It never
re-encodes (the native sink already applied codec tags such as `hvc1`). The
audio input is omitted when no audio file exists, unless the run produced
audio (`audioRequired`), which is then an error rather than a silent
video-only file. Mux takes its CPU slot through the finalization reservation
(`resources::continue_finalization`): it waits, with no deadline, ahead of
every fresh claim for as long as a running derivative holds the slot; the
panel reads queued and names what it waits behind, and a cancel ends the
wait.

Publication (`export/publication.rs`) moves the complete staging file to the
destination in the same directory. With overwrite it renames over the target;
otherwise it hard-links, falling back to the platform's atomic no-replace
rename (`renameat2(RENAME_NOREPLACE)`, `renamex_np(RENAME_EXCL)`, `MoveFileExW`
without replace). There is no copy fallback; `export_prepare_output` proves the
operation works in that directory before rendering.
On macOS publication then clears `UF_HIDDEN` on the published file and keeps
its other flags, since hard link and rename carry the staging file's flags.
Failing to clear it only logs a warning.

If mux or publication fails after encoding, the job becomes `awaiting_retry`
and the panel offers **Retry finishing export** (stream-copy only; never
re-encodes or rereads the project) and **Discard export**. Retrying a
publication failure reuses the muxed file. An existing destination is never
truncated. Recovery is session-local: the error cannot be dismissed by
accident, closing the window asks before discarding, and success, discard or
editor teardown releases the reservation and deletes the intermediates
(`render/exportFinalization.ts`). Intermediates are not in the cache LRU.

## Failure messages

Every failure point names its failure as an export fault (ADR 0192,
`shared/exportFault.ts`): a kind from one closed set (`NoMaterial`,
`RendererCannotDraw`, `EncoderUnavailable`, `EncoderFailed`,
`MediaUnreadable`, `AudioEffectFailed`, `ResourceBusy`, … or
`ExportFailed`), the ids it is about, and the lower layer's own words as
`detail`. The text tags native errors carry (`[export-fault] {json}`,
`resource-capacity-exceeded`, `ffmpeg-stalled`) are read into a kind where
they enter TypeScript (`decodeExportFault`); every other native failure is
`ExportFailed`. A Motif frame the export cannot read fails where the frame is
read (`render/worker/motifStream.ts`) as `MotifFrameFailed`, naming the
Motif (`motif_id`), its layer's own id (`layer_id`, not its path inside a
Group), the frame's root timeline time (`t_us`) and the Motif failure code
(`cause`, [motifs.md](motifs.md#failure-codes)). A read that fails without a
Motif code is `ExportFailed`, and a `capacity` refusal stays the resource
kind of the admission that refused it.

Native code classifies its own failures where the typed error still exists
(`native/src/export/fault.rs`) and sends them as `[export-fault] {json}`:

| Failure point | Kind |
| --- | --- |
| Sink start: the encoder registry found no adapter, or refused the request | `EncoderUnavailable` with `acceleration` and every adapter tried (`attempts`) |
| Sink start, frame write, finish; the audio encode tail; the watchdog stopping either | `EncoderFailed`, naming the encoder the plan chose and whether it is hardware; `stage` is `start` (no frame taken yet), `encode`, `finish` or `stalled` |
| Any of those, or the mux, when the child's output volume has under `DISK_FULL_FLOOR_BYTES` (64 MiB) free | `DiskFull`, measured at the failure, before `EncoderFailed`: a full disk never reads as an encoder failure |
| Folder check (`prepare`) and publication: permission denied, read-only, a missing folder, a name the file system cannot hold, a folder that takes neither a hard link nor a no-replace rename | `DestinationRefused` naming the user's file (`permission`, `not_a_folder`, `name_too_long`, `no_atomic_publish`); a full volume there is `DiskFull` |
| Folder check (`prepare`), before it writes anything: the folder's volume has under `DISK_FULL_FLOOR_BYTES` free | `DiskFull` naming the folder, so an export does not start where its failure would read as a full disk |

A mux failure on a volume with room, and anything else without a kind, stays
plain text and reads `ExportFailed`. The sink's start answers the encoder it
runs, and the job record names it as `encoder`. The steps admission took to
fit the export's memory (running alone, the low-memory encoder;
[performance-settings.md](performance-settings.md#export-working-set)) are
the job's `memory_steps`. The panel says each in a line while the export
runs; the finished export keeps the line for the low-memory encoder, the step
that changed the file.

Media is checked twice. At the start gate (`main/exportJobs.ts`), before a
job exists, main settles the original file of every item the export reads (`poolFiles`, ADR
0153): video and image layers drawn in the range when video is exported, and
audio layers heard in it when audio is (unmuted, in a role the mix plays),
Groups entered through their windows. A file that is gone or holds other bytes
refuses the export as `MediaUnavailable`, naming each item, its state and the
layers using it; a proxy or conformed copy does not stand in for it. A
derivative that already failed does not refuse the start: the audio
readiness gate enqueues a failed conform again, and decode routing may read
the source without its proxy. Either fails the export as `MediaUnreadable`
at stage `conform` or `proxy` only if it fails again. During the render, a source whose decoder will not open, or an image the range
draws that did not load, fails the export as `MediaUnreadable` at stage
`decode`, naming the item (`render/exportMediaFaults.ts`). The export never
draws such an image as nothing, as preview does.

A failed export's panel leads with a summary. **Technical details** holds one
sentence for the kind in the UI language, then `detail`; for faults the start
gate refused together, one such entry per fault, in the gate's order, under
the first fault's summary. A resource refusal
(`ResourceBusy`, `ResourceBudget`) says what to wait for or which
Performance setting to raise; a `ResourceBudget` with `host` (the export did
not fit this computer even alone, ADR 0206) says to close other applications
or export smaller, and offers no settings button. A stalled encoder (`EncoderFailed` at stage
`stalled`: an ffmpeg child its progress watchdog stopped;
[architecture.md](architecture.md#3-ffmpeg-never-composites)) reads "The
encoder stopped responding" and suggests exporting again with **Video
encoder** set to **Software** on the Video tab; when only finishing can be
retried, the retry hint replaces that suggestion. Anything else gets the
generic hint.

When a hardware encoder failed (`EncoderFailed` with `encoder.hardware`,
under `hw_accel: auto`, at any stage, `stalled` included), the panel also
offers **Retry with software encoding** (ADR 0192 §4). It starts one new job
through `export_job_start { from_job_id, settings: { hwAccel: "software" } }`:
the failed job's settings, range, path and overwrite consent on the software
encoder, and the panel follows that job. It retries this export only: nothing
is written to `export.json` or a preset, and the next `auto` export probes
hardware again, since the failed encode withdrew its cached choice and a
software request resolves its own cache key. A software, WebCodecs or
unknown encoder, `EncoderUnavailable`, `DiskFull` and a finishing retry never
show it.

The agent reads the same fault in the job's `error`, written by main
(`recordError`, `main/exportJobs.ts`): an English `message` whatever the
UI language, and `options[]` naming the calls that fix it
([mcp.md](mcp.md)).

## Export jobs (UI and MCP)

Both entry points submit to `ExportJobs` and control the same job; editing is
frozen while a job is active or awaiting retry (ADR 0111).

- **Conflicts.** The UI follows the app-level `export_auto_overwrite`
  preference (default off; the checkbox persists across projects). With
  overwrite off, a collision shows a hint and an optional free-name
  suggestion, adopted only on click. MCP `on_conflict` is `rename` (default,
  numbered name) or `fail`; MCP never overwrites. Renaming during retry keeps
  the directory and extension and clears that job's overwrite consent.
- **File names.** A name longer than its file system holds (255 bytes of
  UTF-8; 255 UTF-16 units on Windows), and under `rename` one with no room
  left for the ` (N)` a rename adds, is refused before rendering, as is a
  retry's new filename. A default name from a long project name is shortened
  to fit.
- **MCP tools.** `get_export_options`, `start_export`, `get_export_status`,
  `retry_export`, `cancel_export`. A repeated `request_id` with identical
  arguments returns the same job; different arguments conflict. An agent's
  start passes the start gate before a job exists: a request error refuses
  alone, and the cheap faults found are refused together (the first flat,
  all of them in `faults`); a UI start fails its job in view with the same
  faults; `get_export_status` answers `{ job }` (the named, else
  active, else most recent job). `start_export { from_job_id }` reruns a
  finished job with overrides, the agent's way to the software retry. Records survive reconnects, not app
  restart. Agents must report the completed
  `output_path`. MCP settings are per-job overrides; MCP never falls back from
  native to WebCodecs.
- **Quit.** Quitting with a job active or awaiting retry asks first
  ("Cancel export and quit"). On yes the job gets its normal cancel and new
  jobs are refused (`app_closing`). A cancel that has not settled within
  `QUIT_EXPORT_DRAIN_MS` (`src/shared/tuning.ts`), or that fails, does not hold
  the quit: the job ends `cancelled` by `app` and removing its staging and
  intermediate files is attempted (a file a stuck stage still holds open can
  stay; the staging file's `.weftcut-export-*` name never reads as a finished
  export). Whatever stage never returned ends with the process; the
  process guard stops ffmpeg children ([ADR 0155](adr/0155-an-ffmpeg-child-never-outlives-the-app.md)).

## Export presets

An export preset is a named, versioned copy of portable output values
(`src/shared/export-presets.ts`): `ExportSettings` minus `encoderEngine`,
`decodeEngine` and `hwAccel`. Paths, conflict policy and range are never part
of a preset. Built-ins (`builtin:match`, `builtin:hd` 720p, `builtin:fullhd`
1080p, `builtin:uhd` 2160p) are read-only and seed explicit bitrates for
standard and high frame rates. Personal presets and `default_export_preset_id`
live in `app_settings.json`; library changes are individual
create/update/delete operations in main, an update carrying a new name,
new values or both. Names are capped at
`EXPORT_PRESET_NAME_LIMIT` (40).

- **Copy, not reference.** Applying a preset copies its values into the dialog
  through `applyExportPreset`, which keeps the height-based, downscale-only,
  aspect-preserving resolution contract (a larger target follows the project;
  fractional project rates stay fractional). Projects keep their own snapshot
  when a preset changes or is deleted.
- **Precedence.** Saved project settings, then the personal default, then
  `builtin:match` (also the fallback for a missing default). UI and MCP share
  the resolver.
- **UI.** The export dialog's title menu is the only management surface:
  choices, current/default markers, save-as, update (modified personal
  preset), restore (any modified preset), rename/delete (personal), set
  default.
- **MCP.** Preset tools work without an open project. `get_export_options` and
  `start_export` take an optional `preset_id`: preset values first, then
  per-job overrides. An admitted job snapshots its preset. A personal copy made
  without a project copies a built-in's fixed standard-rate values.
- Entries are validated by the shared export validator; a corrupt entry is
  dropped on its own.

Gates: [`conformance.md`](conformance.md). Export-specific specs under
`apps/desktop/e2e/electron/`: `export_codecs`, `export_eos_tail`,
`export-finalization-retry`, `export-resource-admission`,
`export-stalled-encoder`, `export-software-retry`, `export-quit`,
`export-presets`, `mcp-export`.
