# Electron frame handoff on Apple Silicon and Windows

**Keep the preview snapshot fallback.** Direct WebGPU sampling saved queue completion time, but the colors no longer matched the editor. A separate test with already-composited RGBA frames supports sending a shared texture to the renderer and avoiding the intermediate bitmap. That experiment used a synthetic native producer and did not implement worker-to-main handle transfer.

[Reproduce and audit](REPRODUCE.md) · [Mac data](data/darwin) · [Windows data](data/win32)

## What actually went through Chromium

Electron 44.13.0, Chromium 152.0.7977.169, MediaBunny 1.65.2. Apple M6, 24 GiB, macOS 27.2.1 and Windows 11, NVIDIA RTX 3050. Both machines received the same synthetic H.264 file (SHA-256 recorded in each timing file). The device preference was high performance. The actual WebGPU adapter reports Apple and NVIDIA respectively.

The [Chromium helper](https://github.com/chromium/chromium/blob/152.0.7977.169/third_party/blink/renderer/modules/webgpu/external_texture_helper.cc#L276-L344) records a boolean on CreateExternalTexture. We counted events between two performance marks in a separate 3 s trace. This decision applies to importing the source only. In particular, a subsequent copy into an owned texture still writes its destination.

| Source and operation | Mac true / total | Windows true / total |
| --- | ---: | ---: |
| Decoder NV12 → importExternalTexture | [270 / 270](data/darwin/traces/trace-external.events.json) | [0 / 270](data/win32/traces/trace-external.events.json) |
| Decoder NV12 → import → owned texture | 270 / 270 | 0 / 270 |
| Decoder NV12 → copyExternalImageToTexture | 270 / 270 | 0 / 270 |
| Shared RGBA → importExternalTexture | [0 / 120](data/darwin/shared/trace-external.events.json) | untested |

The Mac's NV12 SharedImage advertised WebgpuRead and MacosVideoToolbox. The Windows video texture lacked WebgpuRead. The Mac's RGBA surface advertised WebgpuRead, but this Chromium fast path also requires NV12. [WebGPU permits implementation-dependent copies](https://www.w3.org/TR/webgpu/#gpuexternaltexture). These results establish a path difference on two machines. They cannot isolate unified memory from decoder choice, graphics APIs or driver support.

Neither direct NV12 route recorded RasterImplementation::ReadbackImagePixels. The explicit RGBA readback control recorded 178 on Mac and 70 on Windows in its trace window. The snapshot path created 270 shared images on each host. An allocation event is not a measure of bytes copied. The absence of a readback event cannot prove there were no internal GPU copies or CPU accesses. The bitmap paths did not emit CreateExternalTexture, so the flag does not establish how createImageBitmap itself is implemented.

## Three concurrent 4K/30 streams

Three independent decoders receive paced chunks from the same pre-demuxed fixture with 150 ms lookahead. The renderer selects the newest due frame from each bounded queue and draws the three views together in a 1440 × 810 WebGPU canvas. It closes borrowed frames after submit. Each run has a 3 s warmup followed by a 15 s sample. Every row below completed 1,350 source presentations with no queue drops. Values are medians of three runs per route, in ms. Each cell gives Mac / Windows.

| Route | rAF P99 | Queue completion P50 | Queue completion P99 |
| --- | ---: | ---: | ---: |
| snapshot, bitmap → Canvas2D → GPU | 23.0 / 18.9 | 7.3 / 8.9 | 8.0 / 12.3 |
| bitmap → GPU | 24.0 / 18.9 | 4.9 / 8.3 | 5.2 / 30.4 |
| canvas, VideoFrame → Canvas2D → GPU | 23.4 / 17.9 | 14.1 / 6.6 | 16.5 / 8.9 |
| external, direct sampling | 22.9 / 18.0 | 5.2 / 5.9 | 5.7 / 9.9 |
| owned, external → RGBA8 → sample | 23.1 / 18.1 | 6.2 / 5.3 | 6.9 / 16.0 |

Queue completion starts immediately before draw preparation and ends when onSubmittedWorkDone resolves. It includes submission, prior work, GPU progress and callback scheduling. It excludes earlier asynchronous bitmap creation or copyTo. See prepare and skew in the JSON. There was no substantial improvement to page animation cadence. This is a WebGPU transport microbenchmark modeled on [the snapshot rule](../../docs/render.md#frame-upload-the-snapshot-rule). It omits the full Pixi scene, audio, timeline and worker IPC. The earlier Windows rAF anomaly from the Pixi thread-split experiment did not reproduce here. Do not infer a fix from this different workload.

Single-run controls, Mac / Windows:

- Decode then close, rAF P99 25.0 / 18.4 ms.
- VideoFrame → copyExternalImageToTexture, queue P50 6.9 / 5.6 ms, no queue drops.
- Native-format copyTo into pooled CPU-visible bytes, no draw, rAF P99 36.9 / 123.8 ms and 90.0 / 48.3 decode callbacks per second.
- RGBA copyTo then writeTexture, rAF P99 117.4 / 154.8 ms. Only 411 / 129 source presentations during the sample. This includes conversion to RGBA. The slow route fell behind, so an absent decode is not counted as a presentation queue drop.

## Color is the admission criterion

Read back 20 patch centers from a separate 1080p render of the first decoded frame. The values below are maximum absolute channel differences in 8-bit code values relative to the snapshot path. The four original snapshot charts were within two codes of the fixture manifest. Bitmap upload, Canvas2D from the decoder and the RGBA round trip matched the snapshot at all tested centers. External sampling, the owned intermediate and direct VideoFrame copy agreed on these maximum differences.

| Metadata | Mac | Windows |
| --- | ---: | ---: |
| 601 limited / full | 69 / 69 | 70 / 70 |
| 709 limited / full | 12 / 11 | 0 / 0 |
| 601 limited, only primaries changed to BT.709 | 12 | 0 |
| 601 limited, only transfer changed to sRGB | 69 | 70 |
| 601 limited, BT.709 primaries and sRGB transfer | 0 | 0 |
| 709 limited, only transfer changed to sRGB | 0 | 0 |

[Mac patch values](data/darwin/color-color.json) · [Windows patch values](data/win32/color-color.json)

The controls only rewrite H.264 metadata. The first decoded YUV picture hashes matched before and after retagging. Keeping the 601 matrix while changing primaries and transfer removed the difference. On Mac, gray 64 became 73 on external sampling of the original 709 chart. It stayed 64 with the sRGB transfer control. The trace identifies BT709_APPLE in the NV12 source. This is consistent with gamut and transfer conversion to sRGB. The data do not support attributing the differences solely to a hard-coded YUV matrix. Correctness here means agreement with the existing preview and export convention. Retagging user footage would change its meaning.

## Already-composited RGBA in an Electron shell

The [native producer experiment](https://github.com/WeftCut/WeftCut/tree/16838d8054692418512312fef3efd9f07d5f2c44/poc/mac-video) supplied 1080p RGBA8 IOSurfaces tagged BT.709 primaries, sRGB transfer and full-range RGB. The Electron main process imports each texture and sends it to a sandboxed preload. The receiver draws to WebGPU, waits for the queue, closes its frame and releases the import. Main waits for allReferencesReleased before returning a surface. One outstanding ticket, unpaced. Each route ran three times for 120 frames, rotating order. Exclude six warmup frames and take the median of each run statistic.

| Route | Mean request → release | Mean native draw return → release | P95 request → release |
| --- | ---: | ---: | ---: |
| importExternalTexture | 5.049 ms | 1.980 ms | 8.578 ms |
| copyExternalImageToTexture | 5.061 ms | 2.084 ms | 8.668 ms |
| createImageBitmap → texture | 5.664 ms | 2.603 ms | 9.193 ms |

Every timing ticket returned its expected index and timestamp. Separate validation against software-decoded H.264 sampled 342 pixel positions in each of 12 frames per route, with zero maximum channel difference. These opaque SDR tests do not cover premultiplied transparency, HDR, resize, device loss or cancellation. The direct and explicit copy timings are close. Use owned storage when a presentation must survive the source lifetime.

A [repeat](data/darwin/recheck) of the three rotated passes measured handoff means of 1.839, 2.153 and 2.534 ms respectively (median across runs), again with zero maximum channel difference.

The next integration point is [Viewer output](../../apps/desktop/native/engine/src/bin/viewer/output.rs) and [the preload release contract](../../apps/desktop/src/preload/nativeViewer.ts). On macOS the production worker still reads RGBA over stdout. A process-local IOSurface pointer cannot travel through that protocol. Establish the protected handle exchange first. Keep the release proof on discarded tickets and never bind a borrowed frame to deferred Pixi upload. Keep the current color-managed snapshot and decoder pool protections until a substitute passes real project tests.
