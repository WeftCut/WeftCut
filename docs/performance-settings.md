# Application resource management

One cooperative resource authority governs memory, CPU threads and temporary
disk on Windows, macOS and Linux ([ADR 0101](adr/0101-cross-platform-application-resource-authority.md)).
Settings → Performance exposes intent only; pool sizes, decoder counts and
texture slots are not user settings.

| Control | Meaning |
| --- | --- |
| Memory target (1–256 GiB) | Cooperative app target; limits retention and expensive allocations. Brief overshoot is possible. |
| Processing effort | Low / Balanced / High. Derives controlled-job threads from available CPUs; not a CPU-percentage cap. |
| Temporary cache space (0.25–1024 GiB) | Combined allowance for replaceable thumbnails, filmstrips, waveforms, Motif frames and audio-effect bakes in cache roots visited this session. |
| Continue background processing during playback | Off: new background jobs wait for playback to stop; running tasks drain. |

## Derivation

`shared/resource-policy.ts` validates intent (`ResourcePolicy`, version 2) and
derives the `ResourceAllocation`; `null` fields are automatic.

- **Memory**: automatic = 35 % of RAM, rounded down to 256 MiB, clamped to
  1–32 GiB. Picture retention gets 25 %, admitted work 40 %; the rest is
  headroom for runtime/DOM, demuxers, drivers and estimation error. Export
  stream capacity (12.5 %, ≥ 64 MiB) is charged *within* working memory.
  Picture targets are divided across registered windows.
- **Effort**: CPU budget = 25 / 50 / 85 % of logical processors (≥ 1). Each task
  requests half of it (1–4 threads); the background job ceiling is half of it
  (1–8). These are simultaneous limits, not promised concurrency. Changes apply
  to new work and newly opened decoder sessions only.
- **Disk**: automatic = 10 % of the total size of the open Workspace's disk
  (profile disk before one opens), rounded to 256 MiB, clamped to 4–64 GiB;
  re-measured when a Workspace opens ([ADR 0150](adr/0150-temporary-cache-space-follows-disk-size.md)).

Restore defaults returns intent to automatic and resets legacy preview
preferences; saved test evidence, decode engine and playback resolution are
kept. Opening Settings writes nothing. Failed edits stay visibly unsaved with
Retry; telemetry failure never blocks editing.

## Authority and lifecycle

- Main supplies host facts, merges partial edits against the latest settings,
  persists atomically, then publishes the allocation. Live telemetry never
  rewrites intent.
- Each process holds one read-only runtime snapshot (`resourceAllocation()`,
  `performanceSettings()`), published only by settings bootstrap/commit (main)
  and hydration (renderer). Consumers read it at admission or maintenance
  time, never at module init. Lowering a value governs new work and safe
  eviction; it never revokes a live lease, texture or displayed picture.
- The native `resources::Governor` is the single working-memory/processing
  ledger for native jobs and Electron-held leases. Admission precedes the
  allocation; release follows teardown, including cancellation and errors.
  IPC owners cannot release other windows' leases; navigation and renderer
  death return allocations.
- Every lease is named for its **holder** (`resources::held_by`): a derivative
  job's kind and media id, `export`, `editor` (a window's lease), `model`,
  `import`, or its lane (`background`, `on_demand`) when unnamed. Busy
  refusals list the holders, largest first (the sentence, the export plan's
  `holders`, `resourcesSnapshot().holders`), so nobody has to inspect
  processes to learn what holds the budget.
- IPC and the NAPI entry reject non-integer, out-of-range and non-finite
  thread/memory claims before conversion, so large JS numbers cannot wrap into a
  smaller reservation.

## Admission lanes

| Lane | Rule |
| --- | --- |
| Background | Leaves one interactive slot when more than one exists. A 32-slot entry gate keeps fan-out below the native 256-waiter queue limit; waits are cancellable. |
| Import preparation | Serial, one thread / 128 MiB; uses the interactive reserve, so metadata, hashing, GOP probes, conforms and waveforms proceed during playback. Long transcodes and thumbnails stay background. |
| Import lookahead | The renderer keeps at most `max(1, min(cpu_threads, floor(work_mib / 128)))` paths in flight; pressure pauses submission, setting changes resize it. Bounds request buildup, not execution concurrency. |
| Workspace copy | Separate serial queue, one thread / 8 MiB; does not wait for transcode slots or the preparation lane. |
| Interactive | On-demand frames, audio effects, audio export, mux. Waits time out after 15 s; renderer requests fail promptly. |
| User compute | Transcription audio slice/normalize and description frame sampling (`resources::user_compute`). Ignores the background cap and the playback gate; still blocked by memory pressure, a finishing export, or a full CPU/memory budget. While it waits no new background claim is admitted; running derivatives are never interrupted (a killed proxy has no resume). Waits at most 60 s (`USER_COMPUTE_WAIT`; interactive's 15 s fails routinely behind a transcode or a mux), then fails with `resource-capacity-exceeded:` naming the rule (`memory` / `finalization` / `budget`, also the queued job's reason). 128 MiB; frame sampling holds one admission across all its frames. |
| Export admission | The whole export working set at once, after a 64 MiB metadata preflight admitted the same way ([ADR 0104](adr/0104-export-finalization-retains-admission-and-encoded-files.md)). Waits with no deadline until admitted or cancelled (the job reads `queued` with the holders). A set larger than the working allowance steps down before it is refused (below). While it waits no new background claim is admitted; running derivatives keep their leases. |
| Export finalization | Stream-copy tail reserved before encoding and lent to production; runs ahead of new compute; ordinary process-tree pressure does not block it, critical host memory does ([ADR 0104](adr/0104-export-finalization-retains-admission-and-encoded-files.md)). |

Resident decoders keep memory leases and per-session thread caps but no
exclusive job slot while idle, so a single-core allocation can still start an
export. Already-landed derivatives are adopted before admission (no slot, no
generation report). Thumbnail publication retries transient file contention up
to six attempts (50–800 ms backoff); Workspace changes interrupt the wait.

## Export working set

WebCodecs export reserves a fixed per-source window before opening a decoder:
24 frames in flight + 16 codec-private/reorder surfaces + 64 MiB context, at
4 bytes/pixel of coded size (8 for the 10-bit lane). Pending packets, live
pictures and async copies share the 24 credits; consumption returns them.
Planning blocks split at source activation on the output frame grid, so
sequential clips never hold simultaneous decoder windows.

The encoder's share is what the encoder that will run holds
(`encoder_memory_mib`, `native/src/export/encoder_registry.rs`): the renderer
asks the registry which encoder the export gets before it sizes the plans, and
the sink claims the same figure once it has resolved it. The figures are
measured per encoder kind, bit depth and speed
([notes](notes/export-encoder-memory-2027-01.md)): at 4K about 0.25 GiB for
VideoToolbox, 0.85 GiB for NVENC, 2.1 GiB for libx264 and 3.9 GiB for 10-bit
libx265.

A working set the working allowance cannot hold steps down before it is
refused ([ADR 0206](adr/0206-an-export-steps-down-before-it-is-refused.md);
`main/exportAdmission.ts`). In order:

| Step | Sized against | Output |
| --- | --- | --- |
| As asked | the working allowance | as asked |
| Alone | the host's available memory now, less a reserve of RAM / 8 (1–4 GiB) | as asked |
| Low-memory encoder | the working allowance | same codec, size and rate control; compresses less well |
| Low-memory encoder, alone | as Alone | as above |

A plan that only the editor's leases keep out of the working allowance (a
suspended preview keeps the Motif pictures it shows) is asked alone before it
waits, since nothing is known to end them; when the host cannot take it alone
it waits (`queued`) as for any busy budget.

An export alone holds a lease larger than the ledger, so no fresh claim is
admitted until it ends and preview stays suspended whatever **Preview during
export** says. App pressure does not refuse it; critical host memory does;
running background work whose memory would make the difference is waited for
(`queued`, with the holders). It
may exceed the Memory target, also one set by hand: the reserve is what
protects the host. It takes its smallest plan, so a lower Memory target never
makes an export hold more. The low-memory encoder is the codec's software encoder
without look-ahead (`-tune zerolatency` for libx264 and libx265,
`-lag-in-frames 0` on libaom for AV1); hardware encoders, ProRes and DNxHR
have none. The job lists the steps it took as `memory_steps`, and the export
panel says them while it runs (the finished export keeps the low-memory
encoder's line). A refusal after the last step names the limit that refused:
the Memory target when the steps alone were not available (host memory
unknown), else the host (`ResourceBudget` with `host`), whose fix is a smaller
frame or closing other applications.

Export suspends preview and releases its idle decoder leases before
preparation; waiting for the worker to start instead can deadlock encoder
admission. Preview resumes after sink finish/cancel and finalization, or, with
**Preview during export (beta)** enabled in Performance settings, as soon as the
export's resources are admitted: the timeline stays read-only, scrubbing and
playback work, and a preview decoder that cannot get resources shows a notice
and retries. The export's plan and output do not change. The setting is off by
default and applies to the next export.

## Memory telemetry and pressure

Process-tree memory (Electron plus native children; Linux thread entries
excluded) and host available memory are sampled once per second. Each process
counts its private memory: Windows private working set, macOS
`phys_footprint`, Linux `RssAnon + VmSwap`. File-backed pages (libraries, a
model's mapped weights) are left out: they are reclaimable, and resident size
charges them again to every process that maps them. Shared anonymous memory is
left out on Windows and Linux and charged to each process that touches it on
macOS. Windows counts only private pages in RAM: its private commit
(`PrivateUsage`) also holds the backing WDDM reserves for GPU allocations, so a
local model with its weights in VRAM would read as their full size. Paged-out
memory therefore counts on macOS and Linux but not on Windows, where the
critical host signal below still sees the shortage. A Windows build that does
not report the private working set (before the September 2023 update of
Windows 10 22H2 and Windows 11 22H2) counts each process's working set. Motif
capture hosts are measured from the same sample.

- macOS host availability = Mach VM free + inactive + purgeable pages ×
  page size, **without** subtracting compressor pages: sysinfo 0.37 subtracts
  them, which saturated to zero and blocked all admission on an idle Mac.
- Failed or invalid samples are *unavailable*, distinct from a valid zero.
- Each signal expires independently after 10 s (`MEMORY_SAMPLE_TTL_MS`, under
  the 15 s interactive deadline), including while a query hangs; late results
  are discarded. Expired signals stop contributing pressure; the reservation
  ledger keeps limiting work.
- Process-tree memory above target, or host available below 256 MiB
  (critical), closes new admission and halves picture retention. Recovery:
  process-tree memory below 80 % of target;
  host above 512 MiB.
- On macOS the host is also critical while the kernel's memory-pressure level
  (`kern.memorystatus_vm_pressure_level`) is critical. The kernel judges
  whether the working set still fits uncompressed, which the page counts
  above do not measure: a Mac can keep a large file-backed baseline
  "available" while it compresses and swaps. The `warning` level refuses nothing; the
  10-second diagnostic snapshot carries the level (`host_pressure`). Windows
  and Linux give no such verdict and keep the available-memory rule alone.

CI uses the same defaults and pressure policy as the app; do not hide platform
sampling errors behind larger test budgets or longer timeouts.

## Coverage

| Owner | Enforcement |
| --- | --- |
| Native thumbnails, waveform, conform, proxies, scene analysis, speech extraction | Background admission and FFmpeg thread requests. |
| Import probes and source hashing | Background admission, in-flight deduplication, session cancellation; probes time out. |
| Native export video sink | Dimension-based reservation through finish/cancel; encoder thread caps. |
| Native preview/export decode | Metadata-based reservation before open; thread cap fixed at worker creation. |
| Renderer/worker WebCodecs decode | Resolution-based reservation before decoder creation; worker requests relay to main. |
| Windows shared-texture transport | Video+animation byte ledger charged to working memory; retired imports stay charged until final release. |
| Preview pictures | Video rings, animation, filmstrip, posters and waveforms share retention; pinned pictures stay accounted. |
| Renderer source probes | Coalesced per source, at most two active, leased, cancelled on project change. |
| Renderer export | Composition/encoder frames and streamed animation reserve before canvas/worker creation. |
| Playback audio | Per-source bounded PCM lookahead reserved before open. |
| Local speech/video models | Each engine's estimate of the system RAM one child takes, admitted before spawn; threads capped after admission. A claim above the whole working allowance is refused at once (`ResourceBudget` over MCP), never queued. Speech: 256 MiB + 2 × the model files named on the command line. Description (`vlm/memory.rs`): model and projector files + the KV cache at the fixed `-c 8192` (from the model's GGUF header) + 1 GiB of workspace, so the window's length does not change it; only the workspace when a GPU with memory of its own can hold the model (`inference/gpu.rs`). Integrated graphics and Apple Silicon share system memory, so the model is charged in full there, as it is on CPU; a CPU fallback re-acquires at the full charge. |
| Replaceable disk derivatives | Global LRU across registered roots; writes and setting changes trigger maintenance. |

Browser composition, JS heaps, codec-private surfaces and driver allocations
are covered only by pressure feedback and headroom.

## Disk cache safety

The disk setting covers replaceable derivatives only. Source media, project
files, models, canonical audio conforms, proxies and paid/generated assets are
never evicted; unvisited or disconnected Workspace roots are not searched.
Sweeps may briefly exceed the target and evict to 90 % of it. Fresh empty temp
directories and filmstrip destinations survive (a writer may be about to use
them). Sweeps skip symbolic links at every level and do not charge linked
files; this is not a sandbox against concurrent directory replacement.

## Legacy preview budgets

`performance_policy` / `performance_budget` (preview cache, GPU buffer budget,
decoder limit, buffer frames) predate the resource authority and remain
compatibility inputs with no UI: legacy values are extra upper bounds beneath
the app ceiling and never become total app memory. Their runtime fields live in
`shared/performance-settings.ts` (`PERFORMANCE_FIELDS`); the default hardware
preview budget is 5 sessions and 3 × 3840 × 2160 coded pixels
([playback-perf findings](notes/playback-perf-findings-2026-07.md#hardware-admission)).
Automatic legacy budgets: cache = RAM/8 within 512 MiB and the 1728 MiB
baseline (scaled above 32 GiB RAM); GPU transport = dedicated VRAM/8, else
416 MiB. These are heuristics, not measured optima. The shared-texture limit
covers transport textures only, not total VRAM.

## Computer test (experimental, Windows)

**Settings → Performance → Test this computer** measures simultaneous H.264
4K/60 playback in an isolated Electron calibration host that builds scenes in
memory and reuses the production decode, GPU IPC, `Compositor` and
`PlaybackEngine` (no project, import or derivative jobs). macOS reports it
unavailable (`platform`); Linux hides it unless a saved profile exists.

- Protocol v1 (`shared/playback-calibration.ts`): always runs counts 1–8 in
  order; nothing (hardware, history, user budgets, earlier cells) selects a
  start or skips a cell. Per cell: start at 2 s, 1.5 s warm-up, 8 s sample,
  4×2 layout in a 3840×2160/60 fps composition on a 1280×720 canvas.
  Thresholds (≤ 2 % dropped+late, ≤ 100 ms longest hold) are experimental.
- Decoder identity comes from each session's D3D11 device; missing identity,
  device change, software fallback or a broken pipeline invalidates the cell.
- The parent reserves the run's full working set in the authority before
  launch; insufficient capacity rejects the whole run. A 6-minute watchdog
  bounds it; app exit cancels it.
- Recommendation: the contiguous passing prefix sets `maximum`
  (`preview_gpu_sessions`, `preview_gpu_pixel_area`); only `maximum` is applied.
  All-slow yields a one-video *conservative* result, not a pass; invalid or
  missing cells yield none.
- **Save recommendation** stores the profile (recommendation, current cache
  budget, machine id, app version, protocol). **Apply test profile** applies it
  as throughput guards; it is disabled when machine/build/protocol differ.
  Restore defaults keeps the profile; **Clear test record** deletes it. A test
  never certifies other codecs, macOS/Linux or whole-app memory.
- Reference media is generated on first use with the bundled FFmpeg into the
  app cache (`performance-calibration/`) and reused only when recipe, FFmpeg
  hash, size and SHA-256 match. Run reports go to the OS temp directory under
  `weftcut-performance-calibration/run-*`.

Developer runner (from `apps/desktop`, after `napi:build:decode` and
`build:e2e`): `npm run bench:calibration:reference`, then
`npm run bench:calibration:controlled [-- --plan-only]`. Reports land in
`.scratch/performance-calibration/controlled-<timestamp>/`; the CLI never
applies settings. Past observations:
[calibration observations](notes/performance-calibration-observations-2026-10-05.md).

## Hardware view and diagnostics

The Performance page starts with CPU, system memory and the devices reported
by open preview decode sessions (read from the live preview handle, so probes
and Chromium's rendering adapter cannot masquerade as decode use). On Linux a
**Hardware diagnostics** dialog shows per-device identity (DRM sysfs, PCI
database), memory sources (NVML if loadable, amdgpu sysfs, i915/xe regions;
Intel free-memory counters deliberately omitted), browser render API status
and per-backend codec probes. Missing libraries or permissions leave values
unknown with a reason; nothing is privileged or guessed. A firmware
framebuffer card (simple-/efi-/vesa-framebuffer) is the PCI adapter it hangs
from; a non-PCI device without ID files is listed unidentified, which is not an
inventory failure, and neither is a host without the DRM class.

Inventory is cached for 10 s. **Test acceleration** runs 640×360 8-bit
H.264/HEVC/VP9 fixtures through the production Standard-engine probes and the
FFmpeg encoder registry probes, in a utility process under common admission,
with a 90 s deadline that kills the process group. Results measure
availability, not throughput, and do not poison production capability caches.
Electron's active graphics adapter is shown independently of native capacity.
These views never change the saved policy or decoder selection. The
**Shared texture transfer buffers** counter is hidden on copy-back platforms.
