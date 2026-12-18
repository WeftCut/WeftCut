# Native playback video

The default desktop preview uses Pixi. Unpackaged builds can opt into the
`weftcut-host` worker on Windows, macOS and Linux. The engine asks its host for
frames and owns wgpu composition; `weftcut-host` provides the FFmpeg sources.
The snapshot planner builds on its own, with no GPU or Electron dependencies.

## Ownership and dependency boundaries

| Location under `apps/desktop` | Responsibility |
| --- | --- |
| `native/playback` | Generic `Session<T>`, clock, frame grid, cancellation and delivery leases. Its only runtime dependency is `weftcut-eval`. |
| `native/video` | Plan a typed scene description, evaluate it at a root timestamp and optionally draw with wgpu. Scene planning does not need project JSON, FFmpeg or a window. |
| `native/project` | Read the desktop project schema, resolve media paths and refuse projects containing unsupported picture features before planning. |
| `native/engine/src/video` | Define the frame source seam; own input uploads, device selection and the renderer returning a borrowed `Picture`. |
| `native/engine/src/serve/` | Own the live loop, decoder admission and Windows waitable timer. |
| `native/host/` | Run the inspection worker and replay example; translate the Viewer protocol, project JSON, resource policy and desktop environment settings. |
| `native/media/` | Own FFmpeg decode primitives, seek and media fixtures; parse decoder names. |
| `src/main/playback` | Project the actor snapshot, resolve trusted paths and proxies, and reserve shared resources. |
| Preload and renderer | Supply transport observations, consume the result and present it in the Viewer. |

The scheduler and scene planner build separately. The live producer loop is
part of `weftcut-engine`; hosts translate clock observations, stages, resource
policy, output targets and session reports through its typed interface. The
inspection worker remains a host concern.

## Choose a desktop preview mode

| `WEFTCUT_NATIVE_VIDEO` | Windows | macOS and Linux |
| --- | --- | --- |
| unset | Pixi | Pixi |
| `1` | Inspect via D3D11VA | Inspect via copy |
| `viewer` | D3D11VA and shared textures | Copy Viewer |
| `copy` | Copy Viewer without D3D11 interop | Copy Viewer |

The host copy source decodes to NV12 in host memory and passes the planes to the
compositor. The Windows shared source converts while it copies the decoder's
surface into an RGBA8 texture. Both produce the same `Picture`, a
timestamped, premultiplied GPU texture: RGBA8, or the half-float working
picture when the caller opens the renderer with `OutputFormat::Working`.
The Electron Viewer owns the output slot and chooses how to consume it.
It can read back packed pixels or copy into a compatible Windows shared
texture. Inspection can skip both. These choices are private to the host.

Decoded NV12 video must have even dimensions. The compositor needs a compatible
wgpu adapter (Metal, Vulkan or DX12). Software Vulkan can be useful for
headless tests but may miss playback deadlines.

The default copy decoder is software. Set `WEFTCUT_VIDEO_DECODER` to
`videotoolbox` on macOS, or `nvdec` or an explicit VAAPI render node such
as `/dev/dri/renderD128` on Linux to request hardware copy-back. Hardware
decode support depends on the driver, codec and source. It is independent
of the wgpu adapter. A requested lane that fails to open or loses its
hardware surfaces fails the worker and returns the Viewer to Pixi.
Leave this variable unset to test software decode on any GPU vendor.

## Calling the producer

1. Project a validated root composition with `weftcut_project::describe`, then
   build a plan with `Snapshot::new`. The host resolves trusted media IDs. Use metadata for the actual decode
   source. A host supplying a proxy also supplies the original dimensions
   as `preview_extent` on that in-memory media entry.
2. Share the same `Arc<Snapshot>` with a `Session` and a `Renderer`.
   Reserve `Budget::quote` before opening. The host grants workers, peak
   simultaneous cursors, source pixels and the bytes of every texture. Codec
   surfaces, conversion scratch, readback and viewer copies need separate
   accounting. A single worker can own several independent cursors.
3. Render a request from `poll`, or call `inspect` with a separate renderer.
   Pass a cancellation predicate that stays true after invalidation.
   Composition times round to the nearest frame. Source PTS truncate after
   subtracting the stream origin, matching the existing decoder.
4. For playback, call `Session::finish` after the render fence. Keep the
   accepted picture with its frame until `take` selects it or a newer
   draw supersedes it. A picture borrows the reusable target, so consume
   or discard it before another draw. Abandon cancelled writes. Release
   the separate delivery ticket only after the reader finishes its copy.
5. For live revisions, call
   `plan_revision`, reconcile the retained slots with the host, then
   `replace` and update the session. The renderer never advances transport.
6. During idle time the host may `prepare` one future source replacement
   with a separate grant. Call `promote` at the cut. It may wait for an
   unfinished decode. Cancel on a discontinuity and retain the grant until
   the job drops. A denied loan leaves ordinary rendering available.

The live loop is created with `weftcut_engine::serve::new` and run on a thread
chosen by the host. Its cloneable event sender accepts observations with
sampling timestamps, releases, park, stages, grants and input faults. The loop
calls a `Governor` for plans and decoder credits, a `Sink` when a renderer opens
or a picture is ready, and a `SessionReports` callback for unsupported, ready
and parked reports.

## Scene and timing

The root and its reachable Groups use BT.709. Supported inputs are 8-bit
SDR video, static PNG and JPEG overlays, animated Color layers and nested
Groups. Disabled tracks and audio do not enter the picture. Empty intervals
clear to transparent. Text, Motif, effects, animated images, HDR and unsupported
time maps require fallback. Still images open only after admission and must
match their declared dimensions.

Layer-local tracks use the shared evaluator for keyframes, tangents,
extrapolation, XY motion and distance along a path. Transform, flip, crop,
opacity and fades apply before composition. Snapshots with a non-Normal `blend_mode` fail compilation, so
the desktop editor continues to render them with Pixi.

Each Group instance has a separate placement path. Rational source phases
and positive affine rates compose through nested placements. Source selection
floors to integer microseconds only at the decoder boundary. The scheduler
follows forward transport observations. Backward seeks remain discontinuities;
clip reverse is a time-map feature and is outside this interface.

A frame plan lists child passes before their parent. Crossfade, Wipe and
Slide capture their two participants, then composite the result at the
first participant in paint order. Disjoint transition windows reuse a pair
of targets. The first transition claiming a layer wins. The host reserves
intermediate surfaces and images before rendering. A scene
with no video requires zero decoder slots.

## Colour

Composition happens in one working space: half-float, premultiplied BT.709 as
it is delivered, gamma included. A picture enters through a chain from
`weftcut-color` chosen by its description (matrix, primaries, range, bit depth,
alpha) and leaves through one more for an 8-bit output. A source no chain
accepts is refused at planning, and the preview stays with Pixi.

YCbCr converts once per decoded picture, before any scaling, so a layer filters
R'G'B'. Chroma is the nearest sample. Nothing rounds to eight bits before the
output: not a Group, a transition, an opacity or a fade.

A layer covers an edge pixel by its exact share of it, in every target: the
preview, a Group and a transition alike. Pixi covers slanted edges in quarters
in the preview and not at all inside a Group, a transition or an export.

The compositor accepts ten-bit 4:2:0 planes; project admission is still 8-bit
SDR.

## Check decoded pixels on Windows, macOS and Linux

From `apps/desktop`, configure the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
for the host's LGPL libraries. Run the adapter tests explicitly.

```sh
cargo test --locked --manifest-path native/Cargo.toml \
  -p weftcut-host --test video_copy -- \
  --ignored --nocapture --test-threads=1
```

Set `WEFTCUT_REQUIRE_HW=1` to require an integrated or discrete GPU.
Without it, software Vulkan can exercise the same copy on a headless host.
Check the printed backend, adapter and decoder when reporting a result.

The reference is the colour chain evaluated in f64 on the decoder's own codes.
Output may differ from it by one code value: the GPU computes in f32 and stores
half floats, so a value near a rounding edge can fall either way. The tests
cover every frame of the H.264 fixture's clip, a cut to half opacity, a
transparent gap and a backward seek, then synthetic planes for each matrix,
range and bit depth. On macOS the fixture repeats with VideoToolbox. Windows
also holds D3D11VA texture import to the same reference.

On Linux, set `WEFTCUT_TEST_NVDEC=1` for NVIDIA decode or set
`WEFTCUT_TEST_VAAPI_DEVICE` to the VAAPI device's DRM render node.
Both can be set together. Each requested decoder must match software
decode for every frame's PTS, dimensions and packed NV12 bytes through
end of stream. The test then runs the composition checks for each decoder
on every eligible adapter. An unavailable requested decoder fails the run.

The host's production renderer test also compares selected PTS and pixels from
the software copy path with the configured decoder, or the shared path on
Windows. The host integration tests also cover cancellation, preparation,
track order, retimed crop, backward seeks, still images, blending and
transition pixels with no video cursors.

```sh
cargo test --locked --manifest-path native/Cargo.toml \
  -p weftcut-host --test native_video -- \
  --include-ignored --nocapture --test-threads=1
```

## Replay a local project

From `apps/desktop`, use the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
with the bundled LGPL libraries. Pass a trusted project with local media,
a new output filename (or `-` to skip readback) and integer microseconds.

```sh
cargo run --locked --release --manifest-path native/Cargo.toml \
  -p weftcut-host --example render_video -- \
  example.wcpr last.rgba 0 16667 33333
```

Each JSON line reports composition time, render duration in microseconds,
and the layer ID, requested source time and selected PTS for every input.
The last picture can be saved as tightly packed premultiplied RGBA8.
Timing includes decoding, import, composition and GPU completion. It
excludes renderer startup, CPU readback, host transfer and display. The
example grants two workers and two cursors. It runs independently of the
desktop resource governor.

To compare producer costs, use the same media, snapshot and timestamp
sequence for both backends in release mode. Pass `-` for the output and
check all source PTS against the integer stream time base. Report warmup
separately. For example, sample a short-GOP 1080p60 H.264 clip with animated
opacity for seven seconds, excluding the first second from the distribution.
Report the median, 95th percentile and missed frame budgets. Measure Viewer
cadence separately with presentation timestamps and check that native
ownership persisted through the entire sample. A fallback measures Pixi.

## Build the worker and inspect the live editor

From a bootstrapped `apps/desktop` checkout, build the worker and opt in
for one unpackaged app launch. On Linux use the following commands.
On macOS set `FFMPEG_DIR` to `$PWD/resources/ffmpeg-lgpl/mac` and use
the command line tools' libclang.

```sh
export FFMPEG_DIR="$PWD/resources/ffmpeg-lgpl/linux"
cargo build --locked --release --manifest-path native/Cargo.toml \
  -p weftcut-host --bin weftcut-video-host
WEFTCUT_NATIVE_VIDEO=1 npm run dev
```

On Windows use PowerShell.

```powershell
$env:FFMPEG_DIR = (Resolve-Path resources/ffmpeg-lgpl/win).Path
$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'
cargo build --locked --release --manifest-path native/Cargo.toml -p weftcut-host --bin weftcut-video-host
$env:WEFTCUT_NATIVE_VIDEO = '1'
npm run dev
```

Main inspects the root at zero on open and asks for the root playhead on
edits. The actor supplies unsaved state and resolved paths. A per-media
override takes precedence over the project proxy preference. A selected,
ready Quick Proxy is probed for its own decode dimensions and color tags.
The original supplies layer geometry.

The private worker reports its plan before opening media. Main charges
the same session, pixel, GPU buffer and working memory budgets as preview.
It holds a worker for repeated requests on the same snapshot. A changed
snapshot retires that process before opening its replacement. Workspace
changes cancel outstanding work. Superseded frame reports are discarded.
Capacity refusal or unsupported content leaves Pixi running.

The main console logs `[native-video]` reports with the composition
timestamp, render time and selected source PTS. No pixels cross the pipe.
This inspection mode consumes additional decoder capacity alongside Pixi.
It does not schedule continuous playback, borrow a preroll slot or change
the visible preview. Disable the environment flag for normal use.

Run `npx vitest run src/main/playback` with the same flag after building
the worker to exercise a real actor trim and undo under a single decoder
slot. This requires the native core addon and a working adapter.

## Play in the Viewer

Build the same release worker, then launch the unpackaged editor with
`WEFTCUT_NATIVE_VIDEO=copy npm run dev`. In PowerShell set
`$env:WEFTCUT_NATIVE_VIDEO = 'copy'` before `npm run dev`. Use Auto decoding
and Full playback resolution. To exercise the Windows shared texture
path, change `copy` to `viewer`. Packaged builds ignore the opt-in.

The visible root uses the same native producer during playback, pause,
frame stepping and scrubbing. Pixi presents the resulting bitmap. Its
compositor and decoders yield on the first matching picture. If running
both would exceed the decoder session or pixel limit, main requests
handoff after planning and waits for decoder retirement before admission.
The shared preview budget still applies. Unsupported content, transient
edits, nested views and failed admission use Pixi.

The audio transport remains in the renderer. During playback it sends
presentation microseconds about every 80 ms. Rust anchors each observation
to its monotonic clock and schedules frames independently, looking ahead
by up to one display interval. Prediction stops after 500 ms without a
correction. Paused requests use the playhead on the composition grid.
The Viewer adopts a picture only at its matching timestamp, revision and
seek epoch. A late tick can hold the last picture. A sustained miss
(250 ms playing or 15 s paused), copy failure or worker exit restores Pixi.

The worker applies a new immutable snapshot on a visual edit. It preserves
compatible decoder cursors across changes to paint order, transform or
opacity. A source change invalidates that cursor. Thumbnail, waveform and
audio-only updates leave the picture alone. Hiding the Viewer, switching
workspaces or suspending preview for export parks the worker. Parking
drops media, targets and their credits while keeping the device and
pipeline available for a compatible adapter. App shutdown ends the worker.

Main charges each independent cursor against the existing preview limits.
The worker can borrow one spare decoder within 250 ms of a cut when a
thread and capacity are available. A denied loan leaves ordinary decoding
at the cut available. Foreground demand can displace idle cursors and
cancel preparation. Credits return after the decoder owner retires.

Copy mode charges the decoder working set, a row-aligned staging buffer
and packed host copies. Each picture has one JSON header followed by
exactly `width * height * 4` bytes. Main checks the length against the
admitted target before allocation. The worker converts premultiplied
RGBA to straight alpha for ImageData. Preload creates a premultiplied
bitmap and acknowledges the ticket even when a revision supersedes the
conversion. Only one picture can be in transit.

On Windows, shared mode budgets one extra RGBA slot.
The worker fences its D3D11On12 copy before publishing a picture. Preload
returns the publication ticket after the GPU read barrier, independently
of clock observations. Until then the producer can update its private
target. Main releases the shared allocation after both the worker and
Chromium have finished with it.

With the inspection flag `1`, the hardware tests above also exercise
a held picture across revisions, resizing, parking, and crossing a cut
on one audio observation with one or two decoder slots. For the Viewer
test, set `WEFTCUT_NATIVE_VIDEO=copy` and `VITE_WEFTCUT_E2E=1`, build
with `npx electron-vite build` and run
`npx playwright test e2e/electron/native-viewer.spec.ts` from
`apps/desktop` with FFmpeg and libx264 on PATH. It checks the canvas,
editing and undo, decoder handoff, seeks, pause, fallback and teardown.
The comparison test draws the same scenes with Pixi and with the selected
native mode, both from the software decoder: every matrix and range, scaling,
rotation, opacity, fades, each transition and a keyframed Group. What it allows
is in [Conformance § Native engine](../../../../docs/conformance.md#native-engine).
