# VideoToolbox contract probe

This standalone macOS experiment targets the video producer in `apps/desktop/native/decode/src/video`. Base revision `5e3ec708e`. No release dependency or playback switch changes. FFmpeg supplies MP4/MOV access units. VideoToolbox owns all picture decoding. The compressed payload is copied into a CoreMedia block. Only the order check locks the decoded luma plane.

## Reproduce

Use an arm64 development checkout with Xcode, the pinned FFmpeg LGPL headers and dylibs, and the E2E fixture binaries. Run from the root.

```sh
(cd apps/desktop/e2e && node fixtures/generate-fixtures.mjs && node scripts/gen-order-fixture.mjs)
out=$(mktemp -d)
OUT="$out" bash poc/mac-video/build.sh
OUT="$out" bash poc/mac-video/suite.sh > "$out/vt.jsonl"
```

The fixture commands need the project FFmpeg on PATH, including libx265. Set DESKTOP to the absolute apps/desktop directory if using a separate fixture tree. Use a fresh output directory for each run. Each invocation runs in a fresh process. The last row is an intentionally unfiltered random-access control and can report a frame-contract failure. Each other row must pass. The generated `vt.jsonl` checked in here is a measurement, never a timing threshold.

## Results

Apple M6, 24 GiB, macOS 27.2.1, SDK 27.2. Locked desktop. Median of three passes per cell. Decode rate includes reading packets, submission, callbacks and final drain. It excludes open and session creation. First callback includes open and creation. These brief bursts do not predict timeline FPS. The asynchronous probe allows the decoder to apply backpressure. Callback latency includes queueing.

| Fixture | Frames per pass | Pixel format | Sync fps | Async fps | Async first callback ms | Async callback p95 ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| HEVC barcode, 648p | 300 | 420v | 3305 | 8416 | 35.64 | 0.56 |
| AVC, 1080p | 180 | 420v | 1224 | 2954 | 38.84 | 2.61 |
| HEVC Main10 BT.2020, 1080p | 30 | x420 | 1876 | 2854 | 34.51 | 1.80 |
| ProRes HQ, 1080p | 120 | x422 | 2786 | 6129 | 45.82 | 0.68 |
| AVC 10-bit gradient, 2160p | 30 | x420 | 616 | 775 | 43.12 | 5.84 |

The 45 sequential runs and 18 independent seeks returned 7,356 pictures with matching submitted and output PTS multisets, 0 reported drops, and IOSurface backing throughout. All sessions required hardware and queried the active session property. Only the striped HEVC fixture also checks pixel identity against PTS. Availability of a decoder or a pixel format can differ on older chips.

### Two counterexamples for implementation

1. The 300-frame HEVC clip had **124 adjacent PTS regressions** per pass in sync, async and async + temporal modes. Every barcode still matched its PTS. Feed in decode order, preserve timing and ticket identity, and select in presentation order. The temporal flag permits delay. It does not provide a safe presentation queue. Even synchronous decode showed reordering. Compare rational times before rounding to timeline units. For variable frame rates use real presentation intervals. Never infer a safe release watermark solely from the last callback.
2. Seeking to frame 179 returned a CRA at 144 followed by RASL pictures 143 and 142. Passing everything to a fresh session produced 2 callback errors with status −17694, while the target itself was decoded. The matching probe identifies the CRA (NAL 21), omits only its associated leading RASL (8/9) on random access and keeps subsequent GOPs intact. It preserved the target at all six seek positions including the final frame, three passes each. Verify the fixture using FFmpeg trace_headers. This narrow filter assumes one picture per sample. For general streams keep libavcodec's parser, reference management and presentation reordering. A request before the chosen random access point needs earlier preroll. Skipping every packet with an earlier PTS would discard references.

## Integration notes

- `Backend::configured` allows `WEFTCUT_VIDEO_DECODER=videotoolbox` on macOS. The base revision defaults to software in the portable producer. Its `CopyDecoder` requests NV12, converts on CPU and sends RGBA. The Electron preview route measured separately can already select VideoToolbox. Keep the two decisions separate.
- Use the codec support check as a hint. Admit only after session creation for the actual description, profile, pixel format and size, then verify hardware selection. Record failures by stage and OSStatus. On unavailable resources back off and use the existing copy/software policy. Bound sessions and surfaces together across clips. Avoid allocating a session for every seek.
- Each input here holds one length-prefixed access unit with valid timing. Keep avcC/hvcC, NAL length size, PTS, DTS, duration and sync markers. Annex B, avc3/hev1 in-band updates, interlacing, edit lists and dynamic extradata need separate handling. The probe rejects unsupported entries. Production should validate format changes via VTDecompressionSessionCanAcceptFormatDescription and reopen from a sync point if needed.
- Keep refcons alive from before submission until drain, handle both immediate failure and callback errors, and do not block callbacks waiting for the submitting thread. Retain the pixel buffer for asynchronous consumers. Treat it as immutable. Invalidate old request generations at seek, suppress stale results, bound pending work and drain before freeing state. WaitForAsynchronousFrames includes FinishDelayedFrames. Use it at EOS or teardown, outside the callback lock. The probe uses fresh sessions for seeks and does not measure session reuse or cancellation.
- The HEVC sample kept the BT.2020 matrix. The untagged barcode acquired a 709 attachment. Keep metadata provenance, range, chroma siting, transfer and primaries explicit. Stride comes from the pixel buffer. x420 and x422 differ in chroma height. Ten-bit decode alone does not admit HDR or 4:2:2 into the current 8-bit SDR compositor.

## References

[Apple decoder requirement](https://developer.apple.com/documentation/videotoolbox/kvtvideodecoderspecification_requirehardwareacceleratedvideodecoder) · [session hardware property](https://developer.apple.com/documentation/videotoolbox/kvtdecompressionpropertykey_usinghardwareacceleratedvideodecoder) · [decode flags](https://developer.apple.com/documentation/videotoolbox/vtdecompressionsessiondecodeframe%28_%3Asamplebuffer%3Aflags%3Aframeoptions%3Aframerefcon%3Ainfoflagsout%3A%29) · [drain](https://developer.apple.com/documentation/videotoolbox/vtdecompressionsessionwaitforasynchronousframes%28_%3A%29) · [HEVC random access and leading pictures](https://www.rfc-editor.org/rfc/rfc7798.html#section-1.1.2) · [FFmpeg 8.1 VideoToolbox implementation](https://ffmpeg.org/doxygen/8.1/videotoolbox_8c_source.html). The local SDK contracts are in VTDecompressionSession.h and VTDecompressionProperties.h.
