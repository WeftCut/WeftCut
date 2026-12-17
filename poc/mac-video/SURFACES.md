# From an AVFrame to an Electron WebGPU canvas on Apple Silicon

This experiment builds on [the native decoder probe](README.md). It tests the producer and a presentation boundary on one M6 Mac with 24 GiB, macOS 27.2.1, the 27.2 SDK, wgpu 31.0.1 and Electron 44.13.0. The desktop was locked. No production feature flag was changed.

## What ran

1. FFmpeg demuxes and decodes H.264 through its VideoToolbox device. The format callback accepts only AV_PIX_FMT_VIDEOTOOLBOX. The [FFmpeg backend](https://ffmpeg.org/doxygen/8.1/videotoolbox_8c_source.html) puts a CVPixelBuffer at AVFrame.data[3]. The separate VT probe explicitly requires hardware and queries its property. The FFmpeg experiment proves a VideoToolbox surface was delivered, without querying that private session.
2. [bridge.mm](bridge.mm) checks for 420v, two planes, exact dimensions and an IOSurface. CVMetalTextureCache maps R8Unorm and RG8Unorm on wgpu's own MTLDevice. Both texture objects must identify the original surface and correct plane. A +1 Metal object moves to objc2. A separate lease owns the CVMetalTexture wrapper **and** pixel buffer until wgpu drops the HAL texture. Holding the MTLTexture alone can let the pool recycle its storage. See [Apple's mapping API](https://developer.apple.com/documentation/corevideo/cvmetaltexturecachecreatetexturefromimage%28_%3A_%3A_%3A_%3A_%3A_%3A_%3A_%3A_%3A%29) and CVMetalTextureCache.h.
3. [main.rs](main.rs) wraps two read-only textures with [texture_from_raw](https://docs.rs/crate/wgpu-hal/31.0.1/source/src/metal/device.rs) and [create_texture_from_hal](https://docs.rs/wgpu/31.0.1/wgpu/struct.Device.html#method.create_texture_from_hal). Decoded planes are initialized. An incorrect cleared flag can cause a first-use clear. The empty output surface starts uncleared. [nv12.wgsl](nv12.wgsl) mirrors the CPU reference's 2×2 chroma indexing and limited-range 709 matrix. The working RGBA8 texture stays on device.
4. The real WeftCut compositor binds a clip projected from a synthetic v8 snapshot. Its [draw_into](../../apps/desktop/native/video/src/compositor.rs) variant can render directly to a supplied RGBA8 Metal attachment backed by another IOSurface. The original draw still targets the internal texture. Both paths use the same shader and wait for the draw submission before returning.
5. The [Electron host](show.cjs) imports a **main-process local** IOSurfaceRef through handle.ioSurface and sends the shared texture to a sandboxed preload. The preload uses [getVideoFrame](https://www.electronjs.org/docs/latest/api/structures/shared-texture-imported) with WebGPU importExternalTexture or Canvas2D. It closes the VideoFrame and releases the import after consumption. Main releases its import after send. Only [allReferencesReleased](https://www.electronjs.org/docs/latest/api/shared-texture) returns the output lease. No surface pointer is accepted from page JS.

Here zero-copy means no explicit decoded pixel readback, CPU pixel conversion or CPU texture upload in the timed surface path. YUV conversion, RGBA intermediate storage and composition still consume GPU bandwidth. Texture identity is checked on input. The experiment cannot exclude copies inside Chromium or the driver. Canvas readback is isolated to validation runs.

## Results

[comparison.jsonl](comparison.jsonl) contains rotated triples over 90 timed frames after 6 warmups, with one 30 fps source and one full-canvas clip. Values are medians of three per-run means or P95s, in milliseconds per frame. Decode includes FFmpeg wait. Ingest ends at upload or compute submission. Draw includes queued GPU work and the compositor's synchronous wait. Medians need not add. [surface.jsonl](surface.jsonl) is the initial run before the external target was added.

| Size and path | Decode | Ingest | Draw and wait | Total | P95 | CPU upload bytes/frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1080 CPU RGBA | 1.541 | 4.784 | 0.747 | 7.056 | 8.322 | 8,294,400 |
| 1080 NV12 upload | 1.783 | 0.487 | 0.944 | 3.192 | 4.206 | 3,110,400 |
| 1080 surface | 1.757 | 0.015 | 0.799 | 2.576 | 3.531 | 0 |
| 2160 CPU RGBA | 3.896 | 18.848 | 2.283 | 25.019 | 26.259 | 33,177,600 |
| 2160 NV12 upload | 4.852 | 3.911 | 2.928 | 11.690 | 14.735 | 12,441,600 |
| 2160 surface | 4.695 | 0.066 | 1.881 | 6.643 | 8.499 | 0 |

The CPU control packs planes row by row and calls the repository's Conversion::reference before upload. The upload control packs the same planes then uses the same WGSL as surface. These isolate transport and conversion in a harness. Neither is a complete timing of the shipped editor. At 4K the direct route cut mean elapsed time by 73% versus CPU and 43% versus NV12 upload. Decoder waiting then dominated. Do not generalize to simultaneous clips or sustained playback under thermal load.

**Correctness.** Separate runs compared every output channel with the CPU reference for 12 moving frames at each size and each mode, plus four color-chart frames on the surface route. Worst absolute error was one 8-bit code. All input leases drained. Both [WebGPU](gpu-check.json) and [Canvas2D](canvas-check.json) matched an independent software decoder on 342 sampled pixels per frame for 12 frames each, with zero maximum channel error. Validation includes readback and must stay outside throughput measurements.

**Presentation handoff.** [Run 1](gpu-1.jsonl), [run 2](gpu-2.jsonl) and [run 3](gpu-3.jsonl) each transferred 120 1080p frames with matching ordinal and synthetic timestamp. No canvas readback. After the first six frames of each run, request to all-references-released averaged 4.97 / 4.77 / 5.21 ms, P95 8.06 / 7.54 / 8.63 ms. First requests cost about 69 ms. This includes decoding, native draw, import, IPC, WebGPU submission, GPU wait and release for one outstanding picture. The renderer is driven as fast as possible. These timings do not measure vsync, scanout or dropped frames on a physical display.

## How this should change the engine

- Keep libavcodec's ordering and seek machinery. Introduce a macOS surface lease before the software transfer in preview_sw/decoder.rs. Route it to a new producer variant alongside Copy in decode/src/video. Keep the existing CPU lane on unsupported formats or failed admission. A hardware accelerator selection alone still leaves the current copy and CPU conversion intact.
- Preserve the current snapshot gate. Only tagged, progressive, even-sized 8-bit limited 709 SDR inputs were exercised here. The harness checks the tags, dimensions and surface shape. It does not inspect all interlacing, crop or midstream color changes. Add explicit gates before widening. P010 needs R16/RG16, high-bit alignment and range tests. 4:2:2 needs full-height chroma. HDR needs its own transfer, gamut, precision and output policy.
- The PoC hosts the producer **in Electron main** for an ownership experiment. The actual Viewer has a separate worker. [IOSurface pointers are process-local](https://www.electronjs.org/docs/latest/api/structures/shared-texture-handle). Never serialize those bytes through the worker's framed stdio. Either host production in a native thread in main or exchange a protected [Mach port](https://developer.apple.com/documentation/iosurface/iosurfacecreatemachport%28_%3A%29) via authenticated native IPC, obtain a local reference in main and transfer only slot/generation/ticket in the control channel. The latter boundary remains untested.
- The current frameCarrier importer assumes an NT handle. Use a tagged platform union. Bind every completion and release to its generation. On cancellation retire the picture, keep its storage until GPU completion and renderer release, and refuse an old acknowledgment for a reused slot. Budget the decoder pool, per-plane leases, intermediate RGBA, output pool and compositor's internal target. Measure a bounded pool before removing synchronous waits. Avoid blocking the Electron event loop with the synchronous N-API test method.
- The Viewer proof uses a new output surface per frame and one in-flight ticket. It does not test a multi-slot pool, process death, long-running seeks, memory pressure or application packaging. A zero-upload Viewer does not eliminate the separate exporter readback.

## Reproduce

Use the same developer environment as [the VT experiment](README.md), a Node installation with N-API headers, the bundled LGPL FFmpeg tree and initialized fixtures. Execute in this folder on macOS. Set NODE_INCLUDE if headers live outside the Node prefix. The environment used for the experiment had the repository Cargo dependencies cached. The first build below may fetch missing dependencies.

```sh
set -eu
export OUT="$(mktemp -d)"
export FFMPEG="$PWD/../../apps/desktop/resources/ffmpeg/mac/ffmpeg"
cargo build --locked --release
cargo clippy --locked --release --no-deps -- -D warnings
DYLD_LIBRARY_PATH="$PWD/../../apps/desktop/resources/ffmpeg-lgpl/mac/lib" cargo test --locked --release
bash media.sh
bash measure.sh > "$OUT/comparison.jsonl"
for route in canvas-check gpu-check; do
  ROUTE=$route bash viewer.sh > "$OUT/$route.jsonl"
  node validate.mjs "$OUT/709-1920x1080.mp4" "$OUT/$route.jsonl" > "$OUT/$route.json"
done
for i in 1 2 3; do ROUTE=gpu-run bash viewer.sh > "$OUT/gpu-$i.jsonl"; done
bash build.sh
bash suite.sh > "$OUT/vt.jsonl"
node audit.mjs "$OUT"
```

Run `node audit.mjs` without arguments to check the committed results. The viewer builds an ad-hoc local addon and uses a temporary Electron profile. Its fixed 1080p input and frame-index timestamps are specific to these 30 fps fixtures. The media generator writes H.264 VUI explicitly because passing color options at encode time left primaries and transfer unspecified on this build.
