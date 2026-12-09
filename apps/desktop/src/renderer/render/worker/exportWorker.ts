// Web Worker entry point for export. Receives an ExportRequest,
// constructs a Compositor against an OffscreenCanvas, runs the
// chunked decode → composite → encode loop, posts progress, posts
// fMP4 chunks with backpressure, posts final counters, and exits.
//
// Plan: docs/render.md
//
// Planning remains chunked, but decode production and consumption overlap.
// The export-only driver fills its admitted window in batches and parks only
// at capacity. ring.waitForPts + eviction return credits as encoding advances;
// a long GOP's producer may span multiple planning chunks. No mid-range flush.
//
// Limitations:
//   - Audio is OUT. The Worker has no DOM and audio export rides
//     the existing Rust ffmpeg compositor. Final mux/transcode combines
//     this temp video with an optional temp audio file (.m4a/.mka).
//   - Captions render as Text layers and export through the normal Text path.
//   - Motif pixels arrive in bounded packets from the renderer. The worker
//     awaits each output frame and returns credits after consuming its pixels.
//     VideoClip / ImageOverlay / Color / Text render fine.

import { Application, Container, DOMAdapter, RenderTexture, TexturePool, WebWorkerAdapter } from "pixi.js";
import type { WebGLRenderer } from "pixi.js";

import { approxFrameDurUs } from "../../frames";
import type { MediaSummary, ProjectSummary } from "../../ipc";
import { selectActiveVideoLayers } from "../activeVideoLayers";
import { gopFrames } from "../exportSettings";
import { Compositor } from "../Compositor";
import { ExportDecoderPool, exportHandleKey } from "../decoder/ExportDecoderPool";
import { EncoderSink } from "./encoder";
import { exportFrameCount, frameTimeUs as gridFrameTimeUs } from "./frameGrid";
import type { ExportEvent, ExportRequest } from "./protocol";
import { PackYuv420p10 } from "../tenbit/PackYuv420p10";
import { PackYuvPlanar } from "../yuv/PackYuvPlanar";
import { webgpuDeviceOf } from "../webgpuDevice";
import { loadFontsIntoFaceSet, syncFaces } from "../fonts/loadFontsIntoFaceSet";
import { initEval } from "@/eval";
import { MotifFrameInbox, closeMotifPacket } from "./motifStream";
import { paceSystemTicker } from "../pixiSystemTicker";
import { SinkFrameStream } from "./sinkFrameStream";
import { cannotDraw, cannotDrawMessage, capabilityOf, drawNeeds, rendererNameOf } from "../rendererCapability";
import { failedImagesFault, namedMedia, openFailure } from "../exportMediaFaults";
import { ExportFaultError, thrownFault } from "../../../shared/exportFaultError";

// PixiJS defaults to `BrowserAdapter`, which calls `document.*`
// and `new Image()`. In a Worker neither exists, so any renderer
// init throws "document is not defined". Swap to `WebWorkerAdapter`
// BEFORE `new Application()`.
DOMAdapter.set(WebWorkerAdapter);
paceSystemTicker();

function post(ev: ExportEvent, transfer: Transferable[] = []): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (self as any).postMessage(ev, transfer);
}

let cancelled = false;
let cancelDecode: (() => void) | null = null;
const motifInbox = new MotifFrameInbox();
/// Resolver for the in-flight `chunk` write. WritableStream serializes writes,
/// so at most one is pending at a time.
let pendingChunkAck: (() => void) | null = null;

/// Post one sequential output slice to the main thread and resolve once it
/// acks (after appending to disk). mediabunny's WritableStream awaits this, so
/// the encoder throttles to write speed and the whole MP4 is never resident.
function postChunk(data: Uint8Array): Promise<void> {
  return new Promise<void>((resolve) => {
    pendingChunkAck = resolve;
    // `data` is a fresh, exactly-sized buffer the EncoderSink batcher hands
    // over and never reuses, so transfer it directly (zero-copy).
    const buf = data.buffer as ArrayBuffer;
    post({ type: "chunk", data: buf }, [buf]);
  });
}

const resourceWaiters = new Map<string, { resolve(): void; reject(error: Error): void }>();
import { installWorkerResourceClient } from '../resourceClient';
installWorkerResourceClient(async (memoryMiB, threads) => {
  const id = crypto.randomUUID();
  await new Promise<void>((resolve, reject) => {
    resourceWaiters.set(id, { resolve, reject });
    post({ type: 'resource:acquire', id, memoryMiB, threads });
  });
  let live = true;
  return () => { if (live) { live = false; post({ type: 'resource:release', id }); } };
});
self.onmessage = (e: MessageEvent<ExportRequest>) => {
  const req = e.data;
  if (req.type === 'resource:result') {
    const pending = resourceWaiters.get(req.id); resourceWaiters.delete(req.id);
    if (req.error) pending?.reject(new Error(req.error)); else pending?.resolve();
    return;
  }
  if (req.type === "start") {
    void runExport(req).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.error("[weftcut/export] worker threw:", err);
      motifInbox.dispose(err instanceof Error ? err : new Error(String(err)));
      const fault = thrownFault(err);
      if (!cancelled) post({ type: "error", message: msg, ...(fault ? { fault } : {}) });
    });
  } else if (req.type === "cancel") {
    cancelled = true;
    motifInbox.dispose();
    cancelDecode?.();
  } else if (req.type === "motif:frame") {
    motifInbox.push(req.packet);
  } else if (req.type === "chunk-ack") {
    const resolve = pendingChunkAck;
    pendingChunkAck = null;
    resolve?.();
  }
};

// Ready handshake so the main thread knows we've parsed and the
// message handler is attached.
post({ type: "ready" });

/// Planning batch (~2 s at 30 fps). Controls clip grouping and diagnostics,
/// not buffer capacity; producers and eviction operate across these edges.
const CHUNK_FRAMES = 60;

async function runExport(req: Extract<ExportRequest, { type: "start" }>) {
  const startedAtMs = performance.now();

  await initEval();

  const tenBit = req.bitDepth === 10;
  const sinkFmt = req.nativeSink?.pixFmt ?? null;
  const nativeSink = sinkFmt !== null;
  // Stills: render as export does, then hand each frame back as a JPEG.
  const stills = !nativeSink ? req.stills ?? null : null;

  // Register every font Text draws with into the Worker's font set BEFORE
  // the renderer initializes, the way preview does. OffscreenCanvas has no
  // system-font fallback chain, so unregistered families (e.g. CJK) would
  // rasterize as blank boxes.
  // Cast: TypeScript types `self` as Window in tsconfig lib, but inside a
  // DedicatedWorker `self.fonts` (FontFaceSet) is available at runtime.
  const faceSet = (self as unknown as { fonts: FontFaceSet }).fonts;
  await loadFontsIntoFaceSet(faceSet, req.fonts.bundled);
  const failedFaces = await syncFaces(
    faceSet,
    req.fonts.faces.map(({ ref, bytes }) => ({ ref, bytes: () => Promise.resolve(bytes) })),
  );
  if (failedFaces.length > 0) {
    // Their families fall through to the next one, as they do in preview.
    // eslint-disable-next-line no-console
    console.warn("[weftcut/export] font faces could not be registered", failedFaces);
  }
  // 1. PixiJS Application against the transferred OffscreenCanvas.
  // Any native-sink export (8-bit or 10-bit) needs WebGL2 — the pack shaders
  // (PackYuv420p10 / PackYuvPlanar) need a GL renderer, and 10-bit additionally
  // needs EXT_color_buffer_float for rgba16float targets. Native-DECODE
  // routing needs WebGL2 too: relay frames convert through the GL ingest
  // passes (Nv12Ingest / TenBitIngest). The WebCodecs path prefers WebGPU to
  // match the preview surface; PixiJS auto-falls back to WebGL when the
  // worker context doesn't expose `navigator.gpu`.
  const nativeDecodeRouted = (req.nativeDecode?.mediaIds.length ?? 0) > 0;
  const needsGl = nativeSink || tenBit || nativeDecodeRouted;
  const app = new Application();
  await app.init({
    canvas: req.canvas as unknown as HTMLCanvasElement,
    width: req.project.width,
    height: req.project.height,
    background: 0x000000,
    autoStart: false,
    preference: needsGl ? "webgl" : "webgpu",
  });

  // `preference` is a PREFERENCE, not a requirement: PixiJS silently falls back
  // to another renderer when the worker context cannot create a WebGL2 context,
  // and every GL-dependent pass then reads `renderer.gl` as undefined — which
  // surfaces as a `createBuffer` TypeError deep inside plane readback, naming
  // neither the renderer nor the missing context. Assert once, here, for EVERY
  // path that asked for WebGL. The runner already resolves `auto` engines to
  // what the host runs (rendererCapability.ts); this is the backstop for a
  // context that went away since.
  if (needsGl && !("gl" in app.renderer)) {
    throw new Error(
      `export needs the WebGL2 renderer (native encoder, native decode, or 10-bit); ` +
        `got ${app.renderer.name} — no WebGL2 context is available in this worker. ` +
        `Set encoder_engine and decode_engine to webcodecs at bit_depth 8, or export on a host with WebGL2`,
    );
  }
  // The same backstop for content: refuse what this renderer cannot draw
  // rather than composite the frames without it. Effects a still was asked to
  // skip (`stills.effects: false`) are not drawn, so not asked for.
  const effects = stills?.effects !== false;
  {
    const summary = req.project.summary as ProjectSummary;
    const refusal = cannotDraw(
      capabilityOf(rendererNameOf(app.renderer.name), app.renderer.name === "webgl"),
      drawNeeds(summary, summary.root_id, req.startUs, req.endUs, undefined, effects),
    );
    if (refusal) throw new Error(cannotDrawMessage(refusal, stills ? "render_frames" : "export"));
  }

  if (tenBit) {
    // Capability check: render 1 px into an f16 target and read it back —
    // fails loudly here rather than producing a silent black export on a
    // context without renderable float16 (EXT_color_buffer_float).
    {
      const renderer = app.renderer as WebGLRenderer;
      const probe = RenderTexture.create({ width: 1, height: 1, format: "rgba16float" });
      // Drain any stale GL errors left by PixiJS init before the probe so
      // a pre-existing error doesn't false-positive as a probe failure.
      while (renderer.gl.getError() !== renderer.gl.NO_ERROR) { /* drain stale errors */ }
      renderer.render({ container: new Container(), target: probe });
      renderer.renderTarget.bind({ target: probe, clear: false });
      const px = new Float32Array(4);
      renderer.gl.readPixels(0, 0, 1, 1, renderer.gl.RGBA, renderer.gl.FLOAT, px);
      const err = renderer.gl.getError();
      probe.destroy(true);
      if (err !== 0) {
        throw new Error(`10-bit export: float16 render targets unsupported (glError ${err})`);
      }
    }
  }

  if (tenBit) {
    // Pixi's FilterSystem allocates filter intermediates from this global
    // TexturePool; its default 8-bit format would band the 10-bit signal at the
    // first filter. Set it to rgba16float ONCE, here at init, before any
    // filtering. NEVER TexturePool.clear(true) on a live FilterSystem — it
    // destroys pooled textures the persistent filter bind group references
    // (null-resources crash); the pool is empty at init so no clear is needed.
    TexturePool.textureOptions = { ...TexturePool.textureOptions, format: "rgba16float" };
  }

  // 2. Dedicated export decoder pool — bypasses the preview-tuned
  // lookahead pump entirely.
  const exportPool = new ExportDecoderPool();

  // 3. Compositor in export mode with the export pool injected.
  const compositor = new Compositor({
    app,
    width: req.project.width,
    height: req.project.height,
    mode: "export",
    effects,
    pool: exportPool,
    fontIndex: req.fonts.index,
    proxyAssetUrl: (mediaId: string) =>
      req.project.proxyAssetUrls[mediaId] ??
      // Native-routed media may have NO export proxy at all (they skip the
      // pre-export full-proxy wait), but ensureClip needs a non-null source
      // or it silently skips the clip's sprite — BLACK frames with healthy
      // decode counters. The original's URL here is identity/acquire fodder
      // only: the dispatch loop (6a) creates the NATIVE handle under the same
      // exportHandleKey before any composite (6b), so ensureClip's acquire
      // returns that handle and never opens a WebCodecs decoder on this
      // (WebCodecs-blind) original URL.
      (req.nativeDecode?.mediaIds.includes(mediaId)
        ? req.project.originalAssetUrls[mediaId] ?? null
        : null),
    originalAssetUrl: (mediaId: string) =>
      req.project.originalAssetUrls[mediaId] ?? null,
    // Export drives `exportPool.acquire` directly (threading `mediaColor`
    // there itself). The Compositor's own `ensureClip` acquire DOES run in
    // export mode, but 6a has already created the handle under the same
    // `exportHandleKey`, so it only ever resolves to that handle; this
    // resolver just has to stay consistent with that wiring.
    sourceColor: (mediaId: string) => req.project.mediaColor[mediaId],
    mediaById: (mediaId: string): MediaSummary | undefined => {
      const d = req.project.mediaDims[mediaId];
      if (!d) return undefined;
      return {
        id: mediaId,
        label: "",
        path: "",
        kind: "",
        duration_us: null,
        width: d.width,
        height: d.height,
        start_pts_us: req.project.mediaStartPtsUs[mediaId] ?? null,
        video_start_pts_us: req.project.mediaStartPtsUs[mediaId] ?? null,
        size_bytes: 0,
        available: true,
        decode_route: { route: "bypass" },
        codec: null,
        pix_fmt: null,
      };
    },
  });
  // No open id: export renders the ROOT whatever composition the editor has
  // open (compositionAnchorStore.ts). A Group is a source, and a file of one
  // alone is a file nobody asked for.
  compositor.setProject(req.project.summary as ProjectSummary, null);
  compositor.setMasterPlayState(false);
  // Pre-load all ImageOverlay image data before the frame loop so that
  // animated GIFs are fully decoded and every output frame sees a valid
  // bitmap (ensureImage fires loadFromAsset fire-and-forget; without this
  // wait the decoder races the frame loop and all frames composite black).
  // An image the range draws that did not load fails the export: preview
  // leaves it blank, an export would ship without it.
  const imageFault = failedImagesFault(
    req.project.summary as ProjectSummary,
    { startUs: req.startUs, endUs: req.endUs },
    await compositor.preloadImages(),
  );
  if (imageFault) throw new ExportFaultError(imageFault);

  // Output fps: caller override (resolution/fps dialog) or composition fps.
  const outFpsNum = req.outputFpsNum ?? req.project.fpsNum;
  const outFpsDen = req.outputFpsDen ?? req.project.fpsDen;

  // Target output dimensions are the ENCODER's dimensions, which may be a
  // downscale of the composition render size. The render target (canvas /
  // compositor / app) stays at composition size; we blit down at capture.
  const outWidth = req.encoderConfig.width;
  const outHeight = req.encoderConfig.height;
  const needsScale =
    outWidth !== req.project.width || outHeight !== req.project.height;

  // 4. Encoder pipeline. Dims/fps come from the encoder config + output fps.
  // For the native-sink path, encoding rides the Rust ffmpeg sink (pack +
  // IPC write), so the WebCodecs EncoderSink is not created.
  const encoder = nativeSink || stills
    ? null
    : new EncoderSink({
        config: req.encoderConfig,
        width: outWidth,
        height: outHeight,
        fpsNum: outFpsNum,
        fpsDen: outFpsDen,
        onChunk: postChunk,
      });

  // 4b. native-sink resources: composite render target (rgba16float for the
  // 10-bit precision lane, rgba8unorm otherwise) and YUV packer. pack() ctor
  // throws on odd-ish dims — that propagates out of runExport as an `error`
  // event (desired; don't catch it here).
  let compositeRT: RenderTexture | null = null;
  let pack: PackYuv420p10 | PackYuvPlanar | null = null;
  if (nativeSink) {
    compositeRT = RenderTexture.create({
      width: req.project.width,
      height: req.project.height,
      format: tenBit ? "rgba16float" : "rgba8unorm",
    });
    pack =
      sinkFmt === "yuv420p10le"
        ? new PackYuv420p10(app.renderer as WebGLRenderer, outWidth, outHeight, req.nativeSink!.readbackFrames)
        : new PackYuvPlanar(app.renderer as WebGLRenderer, outWidth, outHeight, sinkFmt!, req.nativeSink!.readbackFrames);
  }

  // 5. Frame grid — driven by OUTPUT fps. The grid is time-based, so a lower
  // output fps naturally samples fewer composition frames (drops); a higher
  // one duplicates. No frame-resampling machinery needed.
  //
  // Frame TIMES + COUNT come from the exact rational grid — see frameGrid.ts
  // for why a floored per-frame duration must not be used.
  const startUs = Math.max(0, req.startUs);
  const endUs = Math.min(req.project.durationUs, req.endUs);
  const frameTimeUs = (i: number): number =>
    gridFrameTimeUs(startUs, i, outFpsNum, outFpsDen);
  // Per-frame duration for the captured VideoFrame / encoder cadence only — the
  // nominal value is fine here; it never feeds the source-time grid above.
  const frameDurUs = approxFrameDurUs(outFpsNum, outFpsDen);
  const totalFrames = exportFrameCount(startUs, endUs, outFpsNum, outFpsDen);
  post({ type: "progress", framesEncoded: 0, totalFrames });
  // Forced-keyframe cadence at the OUTPUT fps, from the caller's keyframe
  // interval (seconds); defaults to 1 second. Shared formula with the ffmpeg
  // path so both encode routes agree.
  const outFps = outFpsNum / Math.max(1, outFpsDen);
  const gop = gopFrames(req.keyframeIntervalSec ?? 1, outFps);

  // Reusable downscale target — allocated once, drawn into per frame.
  // Not used on the native-sink path: the pack shaders (PackYuv420p10 /
  // PackYuvPlanar) sample the composite at output dims directly.
  const scaleCanvas = !nativeSink && !stills && needsScale
    ? new OffscreenCanvas(outWidth, outHeight)
    : null;
  const stillWidth = stills ? Math.max(16, Math.min(req.project.width, Math.round(stills.width))) : 0;
  const stillHeight = stills ? Math.max(16, Math.round((req.project.height * stillWidth) / req.project.width)) : 0;
  const stillCanvas = stills ? new OffscreenCanvas(stillWidth, stillHeight) : null;
  const stillCtx = stillCanvas ? stillCanvas.getContext("2d", { alpha: false }) : null;
  const scaleCtx = scaleCanvas
    ? scaleCanvas.getContext("2d", { alpha: false })
    : null;

  const summary = req.project.summary as ProjectSummary;

  // Aggregated per-span timings across the whole export. Per-chunk
  // deltas are logged inline; the final summary below lets us spot the
  // dominant cost without scrolling through every chunk line.
  const totals = {
    decodeMs: 0,
    waitMs: 0,
    compositeMs: 0,
    captureMs: 0,
    encodeMs: 0,
    queueWaitMs: 0,
    evictMs: 0,
  };

  // Native-sink frames leave on their own port; as many as one readback batch
  // are on their way while the next batch composites.
  const sinkFrames = req.nativeSink ? new SinkFrameStream(req.nativeSink.frames, req.nativeSink.readbackFrames) : null;

  // 6. Bounded decode producer + consuming compositor/encoder. Planning chunks
  // do not join producers: a GOP can extend far beyond the current chunk.
  cancelDecode = () => exportPool.dispose();
  try {
    for (let chunkStart = 0; chunkStart < totalFrames;) {
      if (cancelled) {
        // eslint-disable-next-line no-console
        console.log("[weftcut/export] cancelled");
        return;
      }
      let chunkEnd = Math.min(chunkStart + CHUNK_FRAMES, totalFrames);
      const chunkStartUs = frameTimeUs(chunkStart);
      let stagedClips = activeVideoClips(summary, chunkStartUs, frameTimeUs(chunkEnd - 1));
      // Sequential clips inside one 60-frame block must not pay for simultaneous
      // decoder sessions. Split at the next active-set change on the OUTPUT grid.
      // Use the last sampled time, not the whole last frame's interval: a cut
      // between grid points must not admit the next source a frame early.
      for (const clip of stagedClips) {
        for (const boundary of [clip.tStartUs, clip.tEndUs]) {
          if (boundary > chunkStartUs) {
            chunkEnd = Math.min(chunkEnd, exportFrameCount(startUs, boundary, outFpsNum, outFpsDen));
          }
        }
      }
      stagedClips = activeVideoClips(summary, chunkStartUs, frameTimeUs(chunkEnd - 1));

      // 6a. Dispatch decode for every active VideoClip in this chunk.
      // Await readiness only. A range producer can park on frame capacity, so
      // consumption starts without awaiting its completion. No mid-range flush.
      //
      // Clips are grouped per decode pipeline (`exportHandleKey`: mediaId +
      // timeline→source phase) and each group dispatches ONE merged range.
      // Per-clip dispatch on a shared handle let two overlapping clips of one
      // source interleave `decodeRange` calls — the cursor raced and the
      // export wedged (frame counter frozen mid-run); same-phase clips also
      // each paid a full decode for identical ranges.
      const stagedGroups = groupStagedClips(stagedClips);
      exportPool.retainOnly(new Set(stagedGroups.keys()));
      const decodeT0 = performance.now();
      await Promise.all(
        [...stagedGroups.values()].map(async (g) => {
          // For 10-bit media, acquire the ORIGINAL asset URL and mark the lane
          // so the decoder pool uses the software path. preferSoftware is a
          // correctness requirement for AV1-10 (the HW decoder succeeds but
          // emits opaque format=null frames with no copyTo); for Hi10P it just
          // skips a doomed HW attempt (no HW path exists).
          const tenBitSource = tenBit && req.tenBitMedia?.[g.mediaId] === true;
          const url = tenBitSource
            ? req.project.originalAssetUrls[g.mediaId]
            : req.project.proxyAssetUrls[g.mediaId];
          // Native export-decode routing: when this media is in the
          // `nativeDecode` table AND its original path resolved, mark the acquire
          // so the pool builds a `NativeExportSourceHandle` (decode the ORIGINAL
          // in a native session over its own port). Membership only — the
          // resolver on the main thread owns the policy.
          const routeNative = req.nativeDecode?.mediaIds.includes(g.mediaId) === true;
          const nativeOriginalPath = routeNative ? req.project.originalFilePaths[g.mediaId] : undefined;
          // Truthy narrows `nativeOriginalPath` to a non-empty string here.
          const nativeExport = nativeOriginalPath && req.nativeDecode
            ? {
                sourcePath: nativeOriginalPath,
                outFormat: req.nativeDecode.outFormat,
                window: req.nativeDecode.window ?? 6,
              }
            : undefined;
          // Only the WebCodecs path needs an asset URL. A native-routed
          // blind-spot source may have NO proxy at all (it skips the pre-export
          // full-proxy wait); the native handle never reads proxyAssetUrl.
          if (!url && !nativeExport) return;
          // The media's resolved colour, for original AND proxy decodes (a
          // proxy preserves the source colorimetry; its own colr tag outranks
          // this per-field in withDefaultColorSpace).
          const sourceColor = req.project.mediaColor[g.mediaId];
          if (!sourceColor) throw new Error(`Internal: no colour for media ${g.mediaId} in the export snapshot.`);
          const handle = exportPool.acquire({
            layerId: g.clips[0]!.layerId,
            mediaId: g.mediaId,
            handleKey: g.key,
            exportFrameWindow: req.frameWindows?.[g.mediaId],
            proxyAssetUrl: url ?? "",
            sourceColor,
            sourceStartPtsUs: req.project.mediaStartPtsUs[g.mediaId] ?? null,
            ...(tenBitSource ? { tenBitLane: true, preferSoftware: true } : {}),
            // The WebCodecs export lane composites each decoded VideoFrame via a
            // 2D-canvas `drawImage` (VideoClipSprite.bindFromSnapshot). On
            // Linux/NVIDIA a HARDWARE-decoded VideoFrame is an opaque GPU handle
            // NO JS import path can read — drawImage / createImageBitmap /
            // texImage2D / copyTo all return zeros (issue #7) — with no
            // decoder error to trip the HW→SW fallback, so every exported frame
            // goes silently black. The lane therefore pins prefer-software
            // UNLESS the main thread's platform allowlist vouches that HW frames
            // are readable here (`hwExportDecodeAllowed`; Windows verified,
            // macOS untested ⇒ software). The error-driven downgrade in
            // decoderFallback.ts stays as the net for HW combos that DO error.
            // (Native-routed lanes bind their own textures and are unaffected.)
            ...(url && !nativeExport && req.allowHwExportDecode !== true
              ? { preferSoftware: true }
              : {}),
            ...(nativeExport ? { nativeExport } : {}),
          });
          try {
            await handle.ensureReady();
          } catch (error) {
            throw openFailure(error, namedMedia(summary, g.mediaId));
          }
          // Dispatch can park on its admitted frame window. Consumption must
          // start now, and may cross a planning-block boundary before dispatch
          // through a long GOP finishes. The handle serializes subsequent ranges.
          void handle.decodeRange(g.srcAUs, g.srcBUs).catch(error => {
            handle.ring.fail(String(error));
          });
        }),
      );
      const decodeMs = performance.now() - decodeT0;
      totals.decodeMs += decodeMs;

      // 6b. Composite + encode every frame in the chunk; the per-frame evict
      // below is what keeps the decoder pool from saturating.
      let compositeMs = 0;
      let captureMs = 0;
      let encodeMs = 0;
      let queueWaitMs = 0;
      let waitMs = 0;
      for (let i = chunkStart; i < chunkEnd; i++) {
        if (cancelled) {
          return;
        }
        const tUs = frameTimeUs(i);
        const activeNow = stagedClips.filter(
          (c) => c.tStartUs <= tUs && tUs < c.tEndUs,
        );

        const waitT0 = performance.now();
        if (activeNow.length > 0) {
          await Promise.all(
            activeNow.map((c) => {
              const handle = exportPool.handles.get(c.key);
              if (!handle) return Promise.resolve();
              return handle.ring.waitForPts(clipSrcPtsAt(c, tUs));
            }),
          );
        }
        waitMs += performance.now() - waitT0;

        const motifWaitT0 = performance.now();
        const motifPacket = req.motifStream ? await motifInbox.take(i) : null;
        if (motifPacket) compositor.setMotifFrames(motifPacket.frames);
        waitMs += performance.now() - motifWaitT0;
        const compT0 = performance.now();
        try {
          compositor.setAnchorTime(tUs);
          compositor.compositeFrame(tUs);

          if (nativeSink) {
            // Native-sink path: render into the composite RenderTexture (rgba16float
            // for the 10-bit precision lane, rgba8unorm otherwise), pack to `sinkFmt`,
            // then stream to the Rust sink on the frame port.
            app.renderer.render({ container: app.stage, target: compositeRT! });
            compositeMs += performance.now() - compT0;

            // Readback runs a batch behind: frames queue on the GPU until the
            // ring is full, then all of them are read with one wait for the GPU.
            const capT0 = performance.now();
            pack!.submit(compositeRT!);
            const batch = pack!.full ? pack!.drain(sinkFrames!.buffer) : [];
            captureMs += performance.now() - capT0;

            // `encodeMs` is the stall waiting for the sink to take frames,
            // not the transport itself.
            const encT0 = performance.now();
            for (const bytes of batch) await sinkFrames!.send(bytes);
            encodeMs += performance.now() - encT0;
          } else if (stills) {
            // Stills: the same composite, scaled down and posted as a JPEG. A
            // still is the first frame its sprites ever composite, and a
            // sprite places itself against its anchor only once its texture's
            // size is known, so the frame is composited twice: the first pass
            // binds the textures, the second is the one captured.
            app.render();
            compositor.compositeFrame(tUs);
            app.render();
            compositeMs += performance.now() - compT0;
            const capT0 = performance.now();
            stillCtx!.drawImage(req.canvas as unknown as CanvasImageSource, 0, 0, stillWidth, stillHeight);
            const blob = await stillCanvas!.convertToBlob({ type: "image/jpeg", quality: stills.quality });
            const jpeg = await blob.arrayBuffer();
            post({ type: "still", index: i, tUs, width: stillWidth, height: stillHeight, jpeg }, [jpeg]);
            captureMs += performance.now() - capT0;
          } else {
            // WebCodecs path: render to the OffscreenCanvas, capture as a VideoFrame,
            // push to the WebCodecs EncoderSink.
            app.render();
            compositeMs += performance.now() - compT0;

            const capT0 = performance.now();
            let source: CanvasImageSource = req.canvas as unknown as CanvasImageSource;
            if (scaleCtx && scaleCanvas) {
              scaleCtx.drawImage(
                req.canvas as unknown as CanvasImageSource,
                0,
                0,
                outWidth,
                outHeight,
              );
              source = scaleCanvas as unknown as CanvasImageSource;
            }
            const captured = new VideoFrame(source, {
              timestamp: tUs - startUs,
              duration: frameDurUs,
            });
            captureMs += performance.now() - capT0;

            const isKey = i % gop === 0;
            const encT0 = performance.now();
            encoder!.encodeFrame(captured, isKey);
            encodeMs += performance.now() - encT0;
          }

        } finally {
          if (motifPacket) {
            compositor.setMotifFrames({});
            closeMotifPacket(motifPacket);
            post({ type: "motif:consumed", index: i });
          }
        }

        // Per-frame evict — drop source frames whose intervals end at
        // or before the NEXT output frame's source PTS. For the last
        // output frame in the chunk, drop everything through srcBUs.
        // This is what keeps the WebCodecs decoder pool from
        // saturating. The cutoff is aggregated per GROUP (min across the
        // group's active clips): a per-clip evict on a shared ring would
        // let one clip drop frames a sibling still needs next frame.
        const nextTUs = i + 1 < chunkEnd ? frameTimeUs(i + 1) : null;
        const cutoffByKey = new Map<string, number>();
        for (const c of activeNow) {
          const cutoff =
            nextTUs !== null && c.tStartUs <= nextTUs && nextTUs < c.tEndUs
              ? clipSrcPtsAt(c, nextTUs)
              : c.srcBUs + 1;
          const prev = cutoffByKey.get(c.key);
          cutoffByKey.set(c.key, prev === undefined ? cutoff : Math.min(prev, cutoff));
        }
        for (const [key, cutoff] of cutoffByKey) {
          exportPool.handles.get(key)?.evictBefore(cutoff);
        }

        if (i % 5 === 0) {
          post({ type: "progress", framesEncoded: i + 1, totalFrames });
        }
        const qT0 = performance.now();
        if (encoder) {
          await encoder.awaitQueueBelow(8);
        }
        queueWaitMs += performance.now() - qT0;
      }
      totals.compositeMs += compositeMs;
      totals.captureMs += captureMs;
      totals.encodeMs += encodeMs;
      totals.queueWaitMs += queueWaitMs;
      totals.waitMs += waitMs;

      // 6c. Defensive end-of-chunk evict: anything still sitting in
      // any handle's ring beyond the encoder's last consumed PTS.
      // After the per-frame evict above this should be a no-op for
      // single-clip projects, but multi-clip projects can leave
      // stale frames in handles that weren't active at the last
      // output frame.
      const evictT0 = performance.now();
      for (const g of stagedGroups.values()) {
        exportPool.handles.get(g.key)?.evictBefore(g.srcBUs + 1);
      }
      const evictMs = performance.now() - evictT0;
      totals.evictMs += evictMs;

      const elapsedMs = performance.now() - startedAtMs;
      const fps = elapsedMs > 0 ? Math.round((chunkEnd * 1000) / elapsedMs) : 0;
      const nFrames = chunkEnd - chunkStart;
      // eslint-disable-next-line no-console
      console.log(
        `[weftcut/export] chunk [${chunkStart}..${chunkEnd}) done — ` +
          `${chunkEnd}/${totalFrames} frames (~${fps} fps wall-clock) | ` +
          `setup=${decodeMs.toFixed(0)}ms ` +
          `wait=${waitMs.toFixed(0)}ms ` +
          `(${(waitMs / nFrames).toFixed(1)}ms/f) ` +
          `composite=${compositeMs.toFixed(0)}ms ` +
          `(${(compositeMs / nFrames).toFixed(1)}ms/f) ` +
          `capture=${captureMs.toFixed(0)}ms ` +
          `(${(captureMs / nFrames).toFixed(1)}ms/f) ` +
          `encode=${encodeMs.toFixed(0)}ms ` +
          `queueWait=${queueWaitMs.toFixed(0)}ms ` +
          `evict=${evictMs.toFixed(0)}ms`,
      );
      chunkStart = chunkEnd;
    }

    // Send and settle the native sink's last batch BEFORE posting `done`: the
    // main thread finishes the sink on `done`, so a frame still unread or
    // unwritten would race ffmpeg's end of input.
    if (pack && sinkFrames) {
      for (const bytes of pack.drain(sinkFrames.buffer)) await sinkFrames.send(bytes);
      await sinkFrames.settle();
    }

    const totalMs = performance.now() - startedAtMs;
    const overallFps = totalMs > 0 ? (totalFrames * 1000) / totalMs : 0;
    const pct = (ms: number) => ((ms / totalMs) * 100).toFixed(1);
    // eslint-disable-next-line no-console
    console.log(
      `[weftcut/export] PERF SUMMARY: ${totalFrames} frames in ${totalMs.toFixed(0)}ms ` +
        `(${overallFps.toFixed(1)} fps wall-clock)\n` +
        `  setup       ${totals.decodeMs.toFixed(0).padStart(7)}ms  (${pct(totals.decodeMs)}%)  ` +
        `← source readiness + scheduling\n` +
        `  wait        ${totals.waitMs.toFixed(0).padStart(7)}ms  (${pct(totals.waitMs)}%)  ` +
        `${(totals.waitMs / totalFrames).toFixed(2)} ms/frame  ← awaiting decoder output\n` +
        `  composite   ${totals.compositeMs.toFixed(0).padStart(7)}ms  (${pct(totals.compositeMs)}%)  ` +
        `${(totals.compositeMs / totalFrames).toFixed(2)} ms/frame\n` +
        `  capture     ${totals.captureMs.toFixed(0).padStart(7)}ms  (${pct(totals.captureMs)}%)  ` +
        `${(totals.captureMs / totalFrames).toFixed(2)} ms/frame  ← GPU readback\n` +
        `  encode      ${totals.encodeMs.toFixed(0).padStart(7)}ms  (${pct(totals.encodeMs)}%)  ` +
        `${(totals.encodeMs / totalFrames).toFixed(2)} ms/frame\n` +
        `  queueWait   ${totals.queueWaitMs.toFixed(0).padStart(7)}ms  (${pct(totals.queueWaitMs)}%)  ` +
        `← awaiting encoder backpressure\n` +
        `  evict       ${totals.evictMs.toFixed(0).padStart(7)}ms  (${pct(totals.evictMs)}%)`,
    );

    // 7. Finalize.
    // Native sink: all frames already streamed via the chunk/ack channel; the
    // main thread calls exportVideoSinkFinish after receiving `done`.
    // WebCodecs: flush the encoder and finalize the mediabunny mux (flushes
    // trailing fMP4 fragments through the same onChunk path).
    if (encoder) {
      await encoder.finalize();
    }
    post({ type: "progress", framesEncoded: totalFrames, totalFrames });

    // Perf counters for the E2E harness (decode efficiency / re-seek redundancy;
    // `nativeHandles` rationale on `ExportPerf.nativeHandles`).
    const { totalDispatched, nativeHandles, colorDiag, sources } = exportPool.diagnostics();
    post({
      type: "done",
      perf: {
        totalFrames,
        totalDispatched,
        nativeHandles,
        decodeMs: Math.round(totals.decodeMs),
        waitMs: Math.round(totals.waitMs),
        queueWaitMs: Math.round(totals.queueWaitMs),
        totalMs: Math.round(totalMs),
        colorDiag,
        sources,
      },
    });

  } finally {
    cancelDecode = null;
    motifInbox.dispose();
    cleanup({ encoder, compositor, pool: exportPool, app, pack, compositeRT });
  }
}

interface CleanupArgs {
  encoder: EncoderSink | null;
  compositor: Compositor;
  pool: ExportDecoderPool;
  app: Application;
  pack: PackYuv420p10 | PackYuvPlanar | null;
  compositeRT: RenderTexture | null;
}

function cleanup({
  encoder,
  compositor,
  pool,
  app,
  pack,
  compositeRT,
}: CleanupArgs): void {
  pack?.dispose();
  compositeRT?.destroy(true);
  encoder?.dispose();
  compositor.dispose();
  pool.dispose();
  // Read before `destroy`, which drops Pixi's reference to the device without
  // destroying it. Left to die with the Worker, the device goes at an arbitrary
  // moment during the next export's setup, where Chromium 152 stalls the
  // renderer main thread on it. The `destroy()` is in `finally` so a throwing
  // `app.destroy` — the torn-down state the catch anticipates — cannot skip it
  // and leak the device it exists to reclaim.
  // See docs/notes/electron-chromium-behavior.md.
  const device = webgpuDeviceOf(app.renderer);
  try {
    app.destroy({ removeView: true, releaseGlobalResources: true });
  } catch {
    // app may already be in a torn-down state; ignore.
  } finally {
    device?.destroy();
  }
}

interface StagedClip {
  layerId: string;
  mediaId: string;
  /// Decode-pipeline identity (`exportHandleKey`): mediaId + timeline→source
  /// phase. Clips sharing a key share one handle and one merged range per
  /// chunk; the encode loop's waits + evicts look handles up by this.
  key: string;
  /// Source-local PTS interval to dispatch for this chunk: [srcAUs, srcBUs].
  srcAUs: number;
  srcBUs: number;
  /// Timeline interval the clip occupies on the composition. The
  /// per-frame encode loop checks `tStartUs <= tUs && tUs < tEndUs`
  /// to know whether to await a source frame for this clip.
  tStartUs: number;
  tEndUs: number;
  /// Source-in offset — source-local PTS for a timeline time t is
  /// `srcInUs + (t - tStartUs)`. Same shape activeVideoClips uses
  /// to compute srcAUs/srcBUs; we keep the raw inputs so the
  /// encode loop can compute the per-frame srcPts itself.
  srcInUs: number;
  rate?: number;
}

/// One decode pipeline's per-chunk work: the clips that share an
/// `exportHandleKey` and the union of their source ranges. Same-phase clips
/// have coinciding (or nested) ranges, so the union is contiguous and a
/// single `decodeRange` serves every clip in the group.
interface StagedGroup {
  key: string;
  mediaId: string;
  srcAUs: number;
  srcBUs: number;
  clips: StagedClip[];
}

function groupStagedClips(clips: StagedClip[]): Map<string, StagedGroup> {
  const groups = new Map<string, StagedGroup>();
  for (const c of clips) {
    const g = groups.get(c.key);
    if (!g) {
      groups.set(c.key, {
        key: c.key,
        mediaId: c.mediaId,
        srcAUs: c.srcAUs,
        srcBUs: c.srcBUs,
        clips: [c],
      });
    } else {
      g.srcAUs = Math.min(g.srcAUs, c.srcAUs);
      g.srcBUs = Math.max(g.srcBUs, c.srcBUs);
      g.clips.push(c);
    }
  }
  return groups;
}

/// Compute the source-local PTS that an output time `tUs` maps to
/// inside the clip's source media. Caller must ensure the clip is
/// active at tUs (tStartUs <= tUs < tEndUs) — outside that range
/// the value is meaningless.
function clipSrcPtsAt(c: StagedClip, tUs: number): number {
  return c.srcInUs + (tUs - c.tStartUs) * (c.rate ?? 1);
}

/// Collect every VideoClip live in [chunkStartUs, chunkEndUs] and translate
/// the overlap into source-local PTS bounds. Selection is delegated to
/// `selectActiveVideoLayers` (shared with the export-readiness gate); only the
/// PTS math lives here.
function activeVideoClips(
  summary: ProjectSummary,
  chunkStartUs: number,
  chunkEndUs: number,
): StagedClip[] {
  return selectActiveVideoLayers(summary, chunkStartUs, chunkEndUs).map((l) => {
    const overlapStartUs = Math.max(l.tStartUs, chunkStartUs);
    const overlapEndUs = Math.min(l.tEndUs - 1, chunkEndUs);
    return {
      layerId: l.layerId,
      mediaId: l.mediaId,
      key: exportHandleKey(l.mediaId, l.srcInUs, l.tStartUs, l.rate),
      srcAUs: l.srcInUs + (overlapStartUs - l.tStartUs) * (l.rate ?? 1),
      srcBUs: l.srcInUs + (overlapEndUs - l.tStartUs) * (l.rate ?? 1),
      tStartUs: l.tStartUs,
      tEndUs: l.tEndUs,
      srcInUs: l.srcInUs,
      rate: l.rate ?? 1,
    };
  });
}
