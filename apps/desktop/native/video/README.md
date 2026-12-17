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
   writes and release viewer leases after the reader completes. Reopen on
   snapshot replacement. The renderer never advances transport.
5. During idle time the host may `prepare` one future source replacement
   with a separate grant. Call `promote` at the cut. It may wait for an
   unfinished decode. Cancel on a discontinuity and retain the grant until
   the job drops. A denied loan leaves ordinary rendering available.

This path covers static, normal-blend, unit-speed 8-bit SDR video in a
BT.709 composition. Empty intervals clear to transparent. Opacity is
floored to an 8-bit value for Pixi parity. Revisit that quantization when
switching the reference renderer. Unsupported visible layers, effects,
transitions and HDR reject the snapshot. The host must retain its fallback.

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

The visible root composition plays through the worker when its snapshot
fits the SDR subset above and preview can admit the worker alongside
the current Pixi decoders. Pixi continues during startup. The first
matching native picture suspends Pixi composition and releases its
decoders. Pixi still presents the resulting bitmap and handles paused
editing, hidden or nested views, and unsupported projects.

The existing audio transport supplies unsnapped presentation microseconds
and a monotonic sample time. Rust predicts one display interval ahead.
The Viewer adopts a new frame only at its exact composition timestamp,
in the current session and seek epoch. In-play seeks keep the worker
and discard outstanding pictures. A missed tick can hold the last picture.
A sustained miss of 250 ms, copy failure or worker exit yields to Pixi.
Pause, hiding the Viewer, export suspension and workspace changes retire
the worker. A changed picture input requires a fresh worker. Thumbnail
and waveform completion alone leave it running.

Main budgets one shared RGBA slot in addition to the compositor target.
The worker duplicates the slot handle locally and fences its D3D11On12
copy before reporting completion. Preload waits for the GPU read barrier
before sending the next observation, which also releases the previous
write for reuse. No frame queue builds up in the pipe. Main holds the
slot until worker exit and the last Chromium reference release.

With the same Viewer flag, an E2E build and FFmpeg with libx264 on PATH,
run `npx playwright test e2e/electron/native-viewer.spec.ts` from
`apps/desktop`. The test checks the actual canvas across a seek, decoder
ownership, pause, unsupported effects and workspace teardown.
