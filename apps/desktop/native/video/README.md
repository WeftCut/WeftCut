# Native playback video

The desktop preview still uses Pixi. The Rust producer is opt-in through
`weftcut-native-decode/native-video` on Windows. It uses D3D11VA, the existing
NV12 conversion, a D3D11On12 bridge and wgpu on the decoder's DX12 adapter.
Only the decode component links FFmpeg. The snapshot planner builds on its
own, with no GPU or Electron dependencies.

## Calling the producer

1. Project a validated root composition with `Snapshot::from_project`.
   The host resolves trusted media IDs. Use metadata for the actual decode
   source. A host supplying a proxy also supplies the original dimensions
   as `preview_extent` on that in-memory media entry.
2. Share the same `Arc<Snapshot>` with a `Session` and a `Renderer`.
   Reserve `snapshot.demand()` before opening. The host grants workers,
   peak simultaneous cursors, source pixels and resident RGBA bytes. Codec
   surfaces, conversion scratch, readback and viewer copies need separate
   accounting. A single worker can own several independent cursors.
3. Render a request from `poll`, or call `inspect` with a separate renderer.
   Pass a cancellation predicate that stays true after invalidation.
   Composition times round to the nearest frame. Source PTS truncate after
   subtracting the stream origin, matching the existing decoder.
4. A picture borrows a single reusable GPU output. Complete the copy to
   the host's frame slot before the next render, then use `Session::finish`
   and `can_present` to reject late results. Abandon failed or cancelled
   writes and release viewer leases after the reader completes. For live revisions, call
   `plan_revision`, reconcile the retained slots with the host, then
   `replace` and update the session. The renderer never advances transport.
5. During idle time the host may `prepare` one future source replacement
   with a separate grant. Call `promote` at the cut. It may wait for an
   unfinished decode. Cancel on a discontinuity and retain the grant until
   the job drops. A denied loan leaves ordinary rendering available.

This path covers static, normal-blend, unit-speed 8-bit SDR video in a
BT.709 composition. Empty intervals clear to transparent. Opacity is
floored to an 8-bit value for Pixi parity. Revisit that quantization when
switching the reference renderer. Unsupported visible layers, effects,
transitions and HDR reject the snapshot. The host must retain its fallback.

## Check decoded pixels on Windows, macOS and Linux

From `apps/desktop`, configure the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
for the host's LGPL libraries. Run the adapter tests explicitly.

```sh
cargo test --locked --manifest-path native/decode/Cargo.toml \
  --features test-noop,native-video --lib video_copy_test -- \
  --ignored --nocapture --test-threads=1
```

Set `WEFTCUT_REQUIRE_HW=1` to require an integrated or discrete GPU.
Without it, software Vulkan can exercise the same copy on a headless host.
Check the printed backend, adapter and decoder when reporting a result.

The test decodes the H.264 fixture through `preview_sw`, converts NV12
with the CPU color reference, uploads RGBA and checks every output byte
after composition and readback. It covers successive pictures, a cut to
half opacity, a transparent gap and a backward seek. On macOS it repeats
the copy with VideoToolbox. Windows also compares D3D11VA texture import
against the software decoder's PTS and reference pixels.

On Linux, set `WEFTCUT_TEST_NVDEC=1` for NVIDIA decode or set
`WEFTCUT_TEST_VAAPI_DEVICE` to the VAAPI device's DRM render node.
Both can be set together. Each requested decoder must match software
decode for every frame's PTS, dimensions and packed NV12 bytes through
end of stream. The test then runs the composition checks for each decoder
on every eligible adapter. An unavailable requested decoder fails the run.

This is a headless test. The CPU conversion and upload live in the test
harness. The desktop Viewer still requires the Windows worker.

## Replay on Windows

From `apps/desktop`, use the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
with the bundled LGPL libraries. Pass a trusted project with local media,
a new output filename (or `-` to skip readback) and integer microseconds.

```sh
cargo run --locked --release --manifest-path native/decode/Cargo.toml \
  --features test-noop,native-video --example render_video -- \
  example.wcpr last.rgba 0 16667 33333
```

Each JSON line reports composition time, render duration in microseconds,
and the layer ID, requested source time and selected PTS for every input.
The last picture can be saved as tightly packed premultiplied RGBA8.
Timing includes decoding, import, composition and GPU completion. It
excludes renderer startup, CPU readback, host transfer and display. The
example grants two workers and two cursors. It runs independently of the
desktop resource governor.

## Inspect the live editor on Windows

From a bootstrapped `apps/desktop` checkout, build the worker and opt in
for one unpackaged app launch. These commands use PowerShell.

```powershell
$env:FFMPEG_DIR = (Resolve-Path resources/ffmpeg-lgpl/win).Path
$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'
cargo build --locked --release --manifest-path native/decode/Cargo.toml --features native-video --bin weftcut-video-host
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
slot. The hardware case needs the native core addon and D3D11VA plus DX12.

## Play in the Windows Viewer

Build the same release worker, then launch the unpackaged editor with
`$env:WEFTCUT_NATIVE_VIDEO = 'viewer'` and `npm run dev`. Use Auto decoding
and Full playback resolution. The normal launch and packaged builds leave
this path off. The `1` inspection mode and `viewer` mode are mutually exclusive.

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

Main budgets one shared RGBA slot in addition to the compositor target.
The worker fences its D3D11On12 copy before publishing a picture. Preload
returns the publication ticket after the GPU read barrier, independently
of clock observations. Until then the producer can update its private
target. Main releases the shared allocation after both the worker and
Chromium have finished with it.

With the inspection flag `1`, the hardware tests above also exercise
a held picture across revisions, resizing, parking, and crossing a cut
on one audio observation with one or two decoder slots. For the Viewer
test, set `WEFTCUT_NATIVE_VIDEO=viewer` and `VITE_WEFTCUT_E2E=1`, build
with `npx electron-vite build` and run
`npx playwright test e2e/electron/native-viewer.spec.ts` from
`apps/desktop` with FFmpeg and libx264 on PATH. It checks the canvas,
editing and undo, decoder handoff, seeks, pause, fallback and teardown.
