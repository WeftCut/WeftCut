import { listen } from "@/bridge/events";
import { remove, writeFile } from "@/bridge/fs";
import { convertFileSrc } from "@/bridge/ipc";
import { isResourceCapacityError } from "../../shared/resource-policy";
import { decodeExportFault, faultCause, type EncodeContext, type ExportFault, type FaultEncoder, type FaultMedia } from "../../shared/exportFault";
import { thrownFault } from "../../shared/exportFaultError";
import { approxFrameDurUs } from "../frames";
import {
  ensureExportAudioConform,
  ensureExportAudioFx,
  ensureFullProxy,
  exportProjectAudioOnly,
  exportVideoSinkCancel,
  exportVideoSinkFinish,
  exportVideoEncoder,
  exportVideoSinkStart,
  type VideoEncoderAnswer,
  type VideoSinkStartArgs,
  MEDIA_JOB_EVENTS,
  muxExport,
  EXPORT_MUX_WAIT,
  type ExportMuxWait,
  projectSummary,
  type MediaJobEvent,
  type MediaSummary,
  type ProjectSummary,
} from "../ipc";
import { failedState, type ExportState } from "../panels/ExportPanel";
import { type ProxyState } from "../panels/mediaReadiness";
import { suspendExportPreview } from "../render/exportPreviewSuspension";
import { runExport, type RunExportResult } from "../render/worker/runExport";
import { referencedVideoMediaIds } from "../render/activeVideoLayers";
import { classifyWebcodecsDecodability } from "../render/decoder/probeSourceDecodable";
import { resolveDecode } from "../render/decodeRoute";
import { resolveEncodeTarget, type EncodeTarget, type NativeTarget } from "../render/encodeTarget";
import {
  cannotDraw,
  drawNeeds,
  rendererCapability,
  RendererCannotDrawError,
  type DrawNeeds,
  type OmittableFeature,
  type RendererCapability,
} from "../render/rendererCapability";
import { smokeEncode } from "../render/exportCodecProbe";
import {
  proxyWaitScope,
  resolveExportDecodeRouting,
  type ExportDecodeRouting,
} from "../render/exportDecodeRouting";
import { createExportFinalization } from "../render/exportFinalization";
import {
  createConformTracker,
  ExportCancelled,
  ExportProxyFailed,
  prepareExportMedia,
  runAudioFxGate,
  waitForProxies,
  type AudioFxGateOutcome,
  type ProbeState,
} from "../render/exportReadiness";
import { prepareExportResourcePlans } from '../render/exportResourcePlan';
import {
  bufferSizeApplies,
  codecString,
  compositeBitDepth,
  computeBitrate,
  defaultCrf,
  encoderHwHint,
  gopFrames,
  isIntermediateCodec,
  maxBitrateApplies,
  resolveOutputDims,
  type WebCodecsCodecId
} from "../render/exportSettings";
import { admitExportResources } from "../render/resourceClient";
import { useDecodeComponentStore } from "../settings/decodeComponentStore";
import { rootCompositionOf, useProjectStore } from "../state/projectStore";

import type { TFunction } from 'i18next';
import { EXPORT_AUDIO_MIX_MIB, type ExportResourceBlock } from "../../shared/export-resources";
import type { ExportMemoryStep, ExportRun } from '../../shared/exportJob';
/// The media a fault names, as the project store knows it.
function faultMedia(id: string): FaultMedia {
  const m = useProjectStore.getState().mediaById.get(id);
  return { media_id: id, label: m?.label ?? id, path: m?.path ?? null };
}

/// The fault for an exception out of a readiness gate. A proxy or conform
/// failure names its media; any other exception — a napi deserialization
/// error, an IPC fault — is reported as itself, because dressing it as a
/// media failure with no media hides the cause.
function gateFault(e: unknown, stage: "proxy" | "conform"): ExportFault {
  if (e instanceof ExportProxyFailed) return { error: "MediaUnreadable", media: [faultMedia(e.mediaId)], stage };
  return decodeExportFault(e);
}

/// What an audio failure knows of its encode: the mix writes through the
/// native encoder.
const audioEncode = (settings: ExportRun["settings"]): Partial<EncodeContext> =>
  ({ stream: "audio", encoder: { engine: "native", name: null, hardware: null }, codec: settings.audio.codec });

/// The name an export error gives one layer: its own label, else the source it
/// was cut from, else the id. `lib/layerName.ts`'s ladder minus the rungs no
/// Audio layer reaches — and minus the `t` a module-level helper cannot have,
/// which is why a kind name is never reached here.
///
/// Walks the compositions rather than `forEachLayer`: a layer can be muted or
/// sit on a disabled track and still have a failed bake to report, and the walk
/// skips exactly those.
function audioLayerLabel(summary: ProjectSummary | null, layerId: string): string {
  for (const comp of Object.values(summary?.compositions ?? {})) {
    for (const track of comp.tracks) {
      for (const layer of track.layers) {
        if (layer.id !== layerId) continue;
        const own = layer.label?.trim();
        if (own) return own;
        return layer.params.kind === "Audio" ? layer.params.media_label : layerId;
      }
    }
  }
  return layerId;
}

/** The holder an export queued for admission names, by ledger kind. */
const QUEUED_HOLDER: Record<string, string> = {
  proxy: "export.holder_proxy", quick_proxy: "export.holder_proxy", proxy_bypass: "export.holder_proxy",
  proxy_decision: "export.holder_proxy", waveform: "export.holder_waveform",
  filmstrip: "export.holder_thumbnails", thumbnails: "export.holder_thumbnails", shots: "export.holder_shots", import: "export.holder_import",
  model: "export.holder_model", export: "export.holder_export",
};
/** The panel's sentence for a queued export: memory, else the largest holder
 *  it can name, else other processing. */
export function queuedExportMessage(t: TFunction, block: ExportResourceBlock): string {
  if (block.reason === "host-pressure" || block.reason === "pressure") return t("export.wait_memory");
  const holder = block.holders?.map((h) => QUEUED_HOLDER[h.kind]).find(Boolean);
  return holder ? t("export.wait_holder", { holder: t(holder) }) : t("export.wait_resources");
}

/** The panel's sentence for a mux tail waiting on a CPU slot: the render is
 *  done, so what starts automatically is writing the file. */
export function queuedMuxMessage(t: TFunction, holders: ExportResourceBlock["holders"] = []): string {
  const holder = holders.map((h) => QUEUED_HOLDER[h.kind]).find(Boolean);
  return holder ? t("export.wait_holder_mux", { holder: t(holder) }) : t("export.wait_resources_mux");
}

export function createExportRunner(deps: {
  render?: typeof runExport;
  suspendPreview?: typeof suspendExportPreview;
  proxyStateRef: React.MutableRefObject<Map<string, ProxyState>>;
  decodeProbeMemo: React.MutableRefObject<Map<string, ProbeState>>;
  t: TFunction;
  onState: (state: ExportState | null) => void;
  cancel: () => void;
  publish: () => Promise<string>;
  /// The host renderer's capability; the shared query unless a test injects one.
  capability?: () => Promise<RendererCapability>;
  /// The video encoder the export runs, once chosen, for the job record.
  onEncoder?: (encoder: FaultEncoder) => void;
  /// The export did not fit beside the editor and stepped down to fit
  /// (`ExportJob.memory_steps`).
  onMemorySteps?: (steps: ExportMemoryStep[]) => void;
}) {
  const { proxyStateRef, decodeProbeMemo, t } = deps;
  const render = deps.render ?? runExport;
  const suspendPreview = deps.suspendPreview ?? suspendExportPreview;
  const capability = deps.capability ?? rendererCapability;
  const runningRef = { current: false };
  const pendingFinalization = { current: null as ReturnType<typeof createExportFinalization> | null };
  let state: ExportState | null = null;
  let exportController = new AbortController();
  /// A cancelled export reports no failure: once its signal aborts, whatever a
  /// stage answers is the cancel's doing (main stops the native stages).
  const setExportState = (next: ExportState | null) => {
    state = next?.kind === "error" && exportController.signal.aborted ? null : next;
    deps.onState(state);
  };
  /// Every failure leaves through here: the run reports a kind and its
  /// subjects; main words it for the agent, the panel for the user.
  const fail = (fault: ExportFault) => setExportState(failedState(t, fault));
  /// A mux behind a running derivative reads queued and names it, as admission
  /// does, then returns to the step it was on.
  async function watchMuxWait(mux: () => Promise<void>) {
    const off = await listen<ExportMuxWait>(EXPORT_MUX_WAIT, ({ payload }) => {
      if (!payload.waiting) { setExportState({ kind: "finalizing", step: "mux", onCancel: deps.cancel }); return; }
      const message = queuedMuxMessage(t, payload.holders);
      setExportState({ kind: "preparing", labels: [message], message, onCancel: deps.cancel, queued: { reason: "busy", holders: payload.holders } });
    });
    try { await mux(); } finally { off(); }
  }
  async function finalize(mux: () => Promise<void>, cleanup: () => Promise<void>, durationUs: number) {
    let muxed = false;
    let actual = '';
    const finalization = createExportFinalization({
      mux: async () => { if (!muxed) { await watchMuxWait(mux); muxed = true; } actual = await deps.publish(); },
      cleanup: async () => { await cleanup(); pendingFinalization.current = null; },
      onRunning: () => setExportState({ kind: 'finalizing', step: 'mux', onCancel: deps.cancel }),
      onFailure: error => setExportState({ ...failedState(t, decodeExportFault(error, {}, 'finishing the file')), onRetry: async () => { await finalization.retry(); }, onDiscard: async () => { await finalization.discard(); setExportState(null); } }),
      onComplete: () => setExportState({ kind: 'complete', payload: { outputPath: actual, durationUs } }),
    });
    pendingFinalization.current = finalization;
    await finalization.retry();
  }
  const audioFxGate =
    (
      proj: ProjectSummary | null,
      range: { startUs: number | null; endUs: number | null },
    ): Promise<AudioFxGateOutcome> =>
      runAudioFxGate({
        listen,
        ensure: (r) => ensureExportAudioFx(r),
        range,
        layerName: (id) => audioLayerLabel(proj, id),
        onWaiting: (labels) => {
          const ctrl = exportController;
          setExportState({
            kind: "preparing",
            labels,
            onCancel: deps.cancel,
          });
          return ctrl.signal;
        },
      });


  /// Confirms every video source a render of [startUs, endUs) decodes is
  /// ready: resolves the decode routing once (Decode-engine resolution runs
  /// BEFORE the readiness gate so native-routed blind-spot media never enter
  /// the probe / full-proxy machinery — they export straight off their
  /// originals; rules in exportDecodeRouting.ts), then waits for any proxy
  /// still encoding. `detail: null` is a cancel.
  async function videoGate(
    proj: ProjectSummary, startUs: number, endUs: number, settings: ExportRun["settings"], cap: RendererCapability,
    signal: AbortSignal, onWaiting: (labels: string[]) => void,
  ): Promise<{ ok: true; decodeRouting: ExportDecodeRouting } | { ok: false; fault: ExportFault | null }> {
    const store = useProjectStore.getState();
    const referencedMedia = [...referencedVideoMediaIds(proj, startUs, endUs)]
      .map((id) => store.mediaById.get(id))
      .filter((m): m is MediaSummary => !!m);
    // Native decode converts relay frames in GL ingest passes: without WebGL
    // it is as unusable as a missing component, so `auto` keeps every source
    // on WebCodecs (blind spots via their full proxy).
    const decodeRouting = resolveExportDecodeRouting({
      setting: settings.decodeEngine,
      componentAvailable: useDecodeComponentStore.getState().available && cap.webgl,
      bitDepth: compositeBitDepth(settings),
      media: referencedMedia,
    });
    const prep = await prepareExportMedia(proxyWaitScope(referencedMedia, decodeRouting), {
      probe: (url) => classifyWebcodecsDecodability(url),
      ensureFullProxy: (id) => ensureFullProxy(id),
      proxyStateOf: (id) => proxyStateRef.current.get(id),
      urlForOriginal: (m) => convertFileSrc(m.path),
      memo: decodeProbeMemo.current,
    });
    if (prep.failed.length > 0) return { ok: false, fault: { error: "MediaUnreadable", media: prep.failed.map(faultMedia), stage: "proxy" } };
    if (prep.waiting.length > 0) {
      onWaiting(prep.waiting.map((id) => store.mediaById.get(id)?.label ?? id));
      try {
        await waitForProxies(prep.waiting, {
          pathReady: (id) => {
            const m = useProjectStore.getState().mediaById.get(id);
            return m != null && resolveDecode(m).exportPath != null;
          },
          subscribeStore: (cb) => useProjectStore.subscribe(cb),
          onProxyError: (cb) => {
            // `listen` is async; guard against it resolving after cleanup
            // (which would leak the listener).
            let off: (() => void) | null = null;
            let disposed = false;
            void listen<MediaJobEvent>(MEDIA_JOB_EVENTS.error, (e) => {
              if (e.payload.kind === "proxy") cb(e.payload.media_id);
            }).then((u) => {
              if (disposed) u();
              else off = u;
            });
            return () => {
              disposed = true;
              off?.();
            };
          },
          signal,
        });
      } catch (e) {
        if (e instanceof ExportCancelled) return { ok: false, fault: null };
        return { ok: false, fault: gateFault(e, "proxy") };
      }
    }
    return { ok: true, decodeRouting };
  }

  /// `render_frames`: the composition at each time, rendered by the export
  /// pipeline (same decode routing, Motif frames and compositor) and handed
  /// back as JPEGs instead of encoded. One frame-long range per time. Never
  /// alongside an export, and invisible to the export panel. `without:
  /// ["effects"]` composites with clip effects skipped (the preview's
  /// effects-off mode) and marks each frame that held one `omitted`.
  async function runStills(
    request: { times_us: number[]; width: number; settings: ExportRun["settings"]; without?: readonly OmittableFeature[] },
    signal: AbortSignal,
  ): Promise<Array<{ t_us: number; width: number; height: number; jpeg: ArrayBuffer; omitted?: OmittableFeature[] }>> {
    if (runningRef.current || pendingFinalization.current) throw new Error("an export is running; render frames after it finishes");
    runningRef.current = true;
    const restorePreview = suspendPreview("agent");
    try {
      const summary = await projectSummary().catch(() => useProjectStore.getState().summary);
      if (!summary) throw new Error("No project loaded.");
      const comp = rootCompositionOf(summary);
      const frameUs = Math.ceil((1_000_000 * comp.fps_den) / comp.fps_num);
      const times = [...new Set(request.times_us.map((t) => Math.max(0, Math.min(Math.round(t), Math.max(0, comp.duration_us - frameUs)))))].sort((a, b) => a - b);
      if (!times.length) return [];
      // Refuse before rendering anything when a requested frame holds content
      // this renderer cannot draw; frames without it render as usual. Effects
      // the caller asked to skip are not asked of the renderer.
      const effects = !request.without?.includes("effects");
      const cap = await capability();
      const refusedAt = times.filter((t) => cannotDraw(cap, drawNeeds(summary, summary.root_id, t, t + frameUs, undefined, effects)) !== null);
      const needs: DrawNeeds = new Map();
      for (const t of refusedAt) drawNeeds(summary, summary.root_id, t, t + frameUs, needs, effects);
      const refusal = cannotDraw(cap, needs);
      if (refusal) throw new RendererCannotDrawError({ ...refusal, t_us: refusedAt });
      // The frames whose picture the skip changed: never a silent degrade.
      const omittedAt = new Set(effects ? [] : times.filter((t) => drawNeeds(summary, summary.root_id, t, t + frameUs).has("effects")));
      const gate = await videoGate(summary, times[0]!, times.at(-1)! + frameUs, request.settings, cap, signal, () => { });
      if (!gate.ok) throw new Error(gate.fault ? faultCause(gate.fault) : "render cancelled");
      const out: Array<{ t_us: number; width: number; height: number; jpeg: ArrayBuffer; omitted?: OmittableFeature[] }> = [];
      for (const t of times) {
        if (signal.aborted) throw new Error("render cancelled");
        const range = { startUs: t, endUs: t + frameUs };
        const { plans } = await prepareExportResourcePlans({
          summary, media: useProjectStore.getState().mediaById, routing: gate.decodeRouting, ...range,
          bitDepth: 8, sinkPixFmt: null, outputWidth: comp.width, outputHeight: comp.height, signal,
        });
        const reservation = await admitExportResources(plans, false, signal, () => { });
        try {
          let got: { width: number; height: number; jpeg: ArrayBuffer } | null = null;
          await render({
            summary, mediaById: useProjectStore.getState().mediaById,
            finalizationToken: reservation.token,
            resourcePlan: reservation.plan,
            encoderConfig: { codec: "", width: comp.width, height: comp.height, bitrate: 1, framerate: comp.fps_num / comp.fps_den },
            outputFps: { num: comp.fps_num, den: comp.fps_den },
            ...range,
            writeChunk: async () => { },
            signal,
            bitDepth: 8,
            decodeRouting: gate.decodeRouting,
            stills: effects ? { width: request.width } : { width: request.width, effects: false },
            onStill: (s) => { if (!got) got = { width: s.width, height: s.height, jpeg: s.jpeg }; },
          });
          if (!got) throw new Error(`no frame rendered at ${t} µs`);
          out.push({ t_us: t, ...(got as { width: number; height: number; jpeg: ArrayBuffer }), ...(omittedAt.has(t) ? { omitted: ["effects" as const] } : {}) });
        } finally {
          reservation.release();
        }
      }
      return out;
    } finally {
      restorePreview?.();
      runningRef.current = false;
    }
  }

  async function run(request: ExportRun, controller: AbortController, background = false) {
    const { settings, range, agent, staging_path: path } = request;
    // A double click or stale command cannot replace an unfinished export.
    if (runningRef.current || pendingFinalization.current) return;
    runningRef.current = true;
    let cleanup: (() => Promise<void>) | undefined;
    let retained = false;
    // The audio mix writes into a temp file `cleanup` removes: it is awaited
    // (it never rejects) before cleanup on every path.
    let audioJob: Promise<boolean> = Promise.resolve(false);
    exportController = controller;
    const onCancel = deps.cancel;
    // Admission (the audio-only export's plan; else the metadata preflight's,
    // then the working set's) waits as long as the budget is held (the job
    // reads queued); cancel is the only way out of the wait. Everything the
    // export claims afterwards, the audio mix included, borrows from the plan.
    let queued = false;
    const onQueued = (block: ExportResourceBlock) => {
      queued = true;
      const message = queuedExportMessage(t, block);
      setExportState({ kind: "preparing", labels: [message], message, onCancel,
        queued: { reason: block.reason === "budget-too-small" ? "busy" : block.reason, holders: block.holders ?? [] } });
    };
    // Name the run for the log mirror before any state can transition.

    // Preparation can wait for proxy or conform work that yields to playback.
    // Release preview leases until the export has its own admitted working set.
    let restorePreview: (() => void) | undefined;
    const resumePreview = () => {
      const restore = restorePreview;
      restorePreview = undefined;
      restore?.();
    };
    try {
      restorePreview = suspendPreview("export");
      const cap = await capability();
      // A video export that draws nothing is refused by main's start gate
      // (`main/exportJobs.ts` `gate`) before this runs.
      if (settings.includeVideo) {
        // Read the project from Rust, not the event-driven store: the store summary
        // can lag a just-added layer (its autofit `duration_us` arrives a tick
        // later), so a stale `duration_us` of 0 windows the export to [0,0].
        // Same hazard the audio-only path below guards against by reading
        // fresh from Rust.
        const proj = await projectSummary().catch(() => useProjectStore.getState().summary);
        if (proj) {
          const sUs = range?.startUs ?? 0;
          // Export renders the ROOT, whatever composition is open (compositionAnchorStore.ts).
          const eUs = range?.endUs ?? rootCompositionOf(proj).duration_us;
          // ---- Renderer capability ------------------------------------------
          // Every video path composites with this renderer (the GL ones need
          // WebGL, which draws everything), so content it cannot draw refuses
          // here, before any wait or encode — never an export without it.
          const refusal = cannotDraw(cap, drawNeeds(proj, proj.root_id, sUs, eUs));
          if (refusal) {
            fail(refusal);
            return;
          }
        }
      }

      // ---- Audio-only export: skip every video stage -----------------------
      // No decode/proxy gate, motif bake, encode, sink, or mux — just conform the
      // audible layers and write the audio file straight to `path` (.m4a/.mka by
      // the dialog's extension). Video-only is NOT handled here: it keeps the full
      // video pipeline and simply omits the audio mux (settings.audio.include is
      // false), which the existing code below already does.
      if (settings.includeAudio && !settings.includeVideo) {
        const store = useProjectStore.getState();
        // Read the project from Rust directly, not the event-driven store — the
        // stale-`duration_us` hazard the no-material guard above spells out;
        // here it windows the export to [0,0] → empty plan → a false
        // "no audio material".
        const proj = await projectSummary().catch(() => store.summary);
        if (!proj) {
          fail({ error: "ExportFailed", detail: "No project loaded." });
          return;
        }
        const startUs = range?.startUs ?? 0;
        const endUs = range?.endUs ?? rootCompositionOf(proj).duration_us;
        setExportState({ kind: "starting" });
        const tracker = createConformTracker(listen);
        try {
          await tracker.ready; // listeners first — a fast job must not slip by
          const conformWaiting = await ensureExportAudioConform({ startUs, endUs });
          if (conformWaiting.length > 0) {
            const ctrl = exportController;
            setExportState({
              kind: "preparing",
              labels: conformWaiting.map(
                (id) => store.mediaById.get(id)?.label ?? id,
              ),
              onCancel: deps.cancel,
            });
            await tracker.waitFor(conformWaiting, ctrl.signal);
          }
        } catch (e) {
          if (e instanceof ExportCancelled) {
            setExportState(null);
            return;
          }
          fail(gateFault(e, "conform"));
          return;
        } finally {
          tracker.dispose();
        }
        // The mixer reads a baked sibling wherever a chain is desired, so the
        // conform gate above is only half the audio wait.
        const fx = await audioFxGate(proj, { startUs, endUs });
        if (fx.kind === "cancelled") {
          setExportState(null);
          return;
        }
        if (fx.kind === "error") {
          fail(fx.fault);
          return;
        }
        let audioPlan: { token: string; release: () => void } | undefined;
        try {
          audioPlan = await admitExportResources([{ memoryMiB: EXPORT_AUDIO_MIX_MIB, workerMiB: 0, motifBufferBytes: 0, frameWindows: {}, readbackFrames: 0 }],
            false, exportController.signal, onQueued);
          if (background) resumePreview();
          setExportState({ kind: "starting" });
          const produced = await exportProjectAudioOnly(
            path,
            {
              codec: settings.audio.codec,
              bitrate: settings.audio.bitrate,
              sampleRate: settings.audio.sampleRate,
              channels: settings.audio.channels,
            },
            { startUs, endUs },
            audioPlan.token,
          );
          if (!produced) {
            // No audio layers in range → Rust wrote nothing. Surface it rather
            // than reporting a "complete" export with no file on disk.
            fail({ error: "NoMaterial", stream: "audio", range: { t_start_us: startUs, t_end_us: endUs } });
            return;
          }
        } catch (e) {
          if (exportController.signal.aborted) {
            setExportState(null);
            return;
          }
          console.error("[weftcut/pixi] audio-only export failed:", e);
          fail(decodeExportFault(e, audioEncode(settings), "audio export"));
          return;
        } finally {
          audioPlan?.release();
        }
        retained = true;
        await finalize(async () => { }, async () => { }, endUs - startUs);
        return;
      }

      // ---- Encoder this host can run ----------------------------------------
      // Resolved before any wait: `auto` picks WebCodecs where there is no
      // WebGL; a combination with no path on this host names the setting.
      const resolved = resolveEncodeTarget(settings, cap.webgl);
      if (resolved.engine === "unavailable") {
        fail({ error: "EncoderUnavailable", engine: "native", codec: settings.codec, bit_depth: settings.bitDepth,
          renderer: cap.renderer, option: "encoder_engine", needs: "WebGL2" });
        return;
      }

      // ---- Export-readiness gate -------------------------------------------
      // Confirm every video source the export will decode is ready. Undecodable
      // DirectExport sources are route-corrected here; sources whose proxy is
      // still encoding put the panel into "preparing" and auto-start when ready.
      let decodeRouting: ExportDecodeRouting | null = null;
      {
        const store = useProjectStore.getState();
        const proj = store.summary; // block-scoped; avoids shadowing the later `summary` local
        if (!proj) {
          fail({ error: "ExportFailed", detail: "No project loaded." });
          return;
        }
        const startUs = range?.startUs ?? 0;
        const endUs = range?.endUs ?? rootCompositionOf(proj).duration_us;
        // ---- Decode-engine resolution + proxy readiness ---------------------
        // Shared with stills (`videoGate`), so `render_frames` decodes exactly
        // as this export will.
        setExportState({ kind: "starting" });
        const gate = await videoGate(proj, startUs, endUs, settings, cap, exportController.signal, (labels) =>
          setExportState({ kind: "preparing", labels, onCancel: deps.cancel }));
        if (!gate.ok) {
          if (gate.fault) fail(gate.fault); else setExportState(null);
          return;
        }
        decodeRouting = gate.decodeRouting;

        // ---- Audio conform gate ---------------------------------------------
        // Every audible Audio layer in range needs its conform PCM — the Rust
        // export mixer reads only conform files (docs/audio.md). Selection +
        // readiness live Rust-side (`ensure_export_audio_conform`, sharing the
        // mix plan's layer walk so gate and plan can't disagree); completion is
        // job-event-tracked because a stale conform_path (cache file deleted)
        // reads identically in the store before and after the re-conform.
        if (settings.audio.include) {
          const tracker = createConformTracker(listen);
          try {
            await tracker.ready; // listeners first — a fast job must not slip by
            const conformWaiting = await ensureExportAudioConform({
              startUs,
              endUs,
            });
            if (conformWaiting.length > 0) {
              const ctrl = exportController;
              setExportState({
                kind: "preparing",
                labels: conformWaiting.map(
                  (id) => store.mediaById.get(id)?.label ?? id,
                ),
                onCancel: deps.cancel,
              });
              await tracker.waitFor(conformWaiting, ctrl.signal);
            }
          } catch (e) {
            if (e instanceof ExportCancelled) {
              setExportState(null);
              return;
            }
            fail(gateFault(e, "conform"));
            return;
          } finally {
            tracker.dispose();
          }
          // ---- Audio effect-chain gate --------------------------------------
          // Same two-part wait as the audio-only path: the conform above, then
          // the bakes that read it.
          const fx = await audioFxGate(proj, { startUs, endUs });
          if (fx.kind === "cancelled") {
            setExportState(null);
            return;
          }
          if (fx.kind === "error") {
            fail(fx.fault);
            return;
          }
        }
      }
      // ---- end gate --------------------------------------------------------

      // Allocate unique temp paths up-front so cleanup in `finally`
      // can hit them whether or not the respective stage completed.
      const tempVideoPath = request.encoded_video_path;
      const tempAudioPath = request.encoded_audio_path;
      let releaseFinalization = () => { };
      cleanup = async () => {
        releaseFinalization();
        await Promise.all([tempVideoPath, tempAudioPath].map(file => remove(file).catch(() => { })));
      };

      const summary = useProjectStore.getState().summary!;
      const comp = rootCompositionOf(summary);
      const exportRange = {
        startUs: range?.startUs ?? 0,
        endUs: range?.endUs ?? comp.duration_us,
      };

      // Motif pixels are streamed under the export worker's byte budget.

      const dims = resolveOutputDims(comp, settings);
      const fpsNum = settings.fps != null ? settings.fps : comp.fps_num;
      const fpsDen = settings.fps != null ? 1 : comp.fps_den;
      const outFps = fpsNum / fpsDen;
      // `path` already carries the chosen container extension (set by the dialog).

      // The encode target resolved above (see docs/render.md §"Encode exits").
      // A WebCodecs target smoke-encodes one frame first: an encoder that
      // cannot run fails here, before the sink or the Worker starts, with no
      // fallback.
      let target: EncodeTarget = resolved;
      if (target.engine === "webcodecs" && !await smokeEncode(target.workerCodec, dims.width, dims.height, outFps)) {
        fail({ error: "EncoderUnavailable", engine: "webcodecs", codec: settings.codec, bit_depth: settings.bitDepth });
        return;
      }
      // `let`, not `const`: a native sink-start failure under `auto` can flip
      // this trio to a consent-gated WebCodecs retry below. `sinkTarget`
      // is nulled out alongside the flip so its type (`NativeTarget | null`)
      // stays honest — no consumer below may assert it non-null with `!`;
      // each site re-checks `sinkTarget` (or reads it after the flip settles).
      let nativeSink = target.engine === "native";
      let sinkTarget = target.engine === "native" ? target : null;
      /// The adapter the native sink reports it runs.
      let sinkEncoder: FaultEncoder | null = null;
      /// What a video failure knows of its encode, read when it fails (the
      /// fallback below can change the engine).
      const videoEncode = (): Partial<EncodeContext> => ({
        stream: "video", encoder: nativeSink ? sinkEncoder ?? { engine: "native", name: null, hardware: null } : { engine: "webcodecs", name: null, hardware: null },
        codec: settings.codec, bit_depth: settings.bitDepth, width: dims.width, height: dims.height,
      });

      /// The native sink's request, less the admitted plan it starts under.
      const sinkRequest = (native: NativeTarget): Omit<VideoSinkStartArgs, "finalizationToken" | "lowMemory"> => ({
        width: dims.width,
        height: dims.height,
        fpsNum,
        fpsDen,
        codec: settings.codec,
        pixFmt: native.pixFmt,
        bitrate: computeBitrate(settings, dims.width, dims.height, outFps),
        cbr: settings.rateMode === "cbr",
        // Peak/buffer ride the same *Applies predicates the dialog shows the
        // fields under, so what the encoder receives is exactly what the user
        // could see and edit — an inert-but-persisted value (a VBR peak left
        // behind after switching to CBR) never leaks into the argv.
        ...(maxBitrateApplies(settings) && settings.maxBitrate != null
          ? { maxBitrate: settings.maxBitrate }
          : {}),
        ...(bufferSizeApplies(settings) && settings.bufferSize != null
          ? { bufferSize: settings.bufferSize }
          : {}),
        gop: gopFrames(settings.keyframeIntervalSec, outFps),
        software:
          settings.hwAccel === "software" || settings.rateMode === "quality",
        ...(settings.rateMode === "quality" && !isIntermediateCodec(settings.codec)
          ? { crf: settings.crf ?? defaultCrf(settings.codec) }
          : {}),
        preset: settings.preset,
        ...(settings.codec === "prores" ? { profile: settings.proresProfile } : {}),
        ...(settings.codec === "dnxhr" ? { profile: settings.dnxhrProfile } : {}),
        outputPath: tempVideoPath,
      });
      /// The native encoder cannot run. Under `auto`, on a combination
      /// WebCodecs can take (8-bit, non-intermediate), the user may consent to
      /// that encoder instead — never a silent swap. True when the export
      /// goes on, on WebCodecs; false when it has ended (failed, declined or
      /// cancelled). Pinned-native, 10-bit and intermediate-codec failures
      /// keep the native fault.
      const nativeEncoderFailed = async (e: unknown): Promise<boolean> => {
        if (exportController.signal.aborted) { setExportState(null); return false; }
        const msg = e instanceof Error ? e.message : String(e);
        const nativeFault = decodeExportFault(e, videoEncode(), "native encoder start");
        console.error("[weftcut/pixi] video sink start failed:", e);
        const canFallBack =
          !agent && settings.rateMode !== "quality" && settings.encoderEngine === "auto" &&
          !isIntermediateCodec(settings.codec) &&
          settings.bitDepth === 8;
        if (isResourceCapacityError(msg) || !canFallBack || !window.confirm(t("export_dialog.native_unavailable_fallback"))) {
          fail(nativeFault);
          return false;
        }
        const fallbackOk = await smokeEncode(
          settings.codec as WebCodecsCodecId,
          dims.width,
          dims.height,
          outFps,
        );
        // Neither engine can write it: the native start's words stay the detail.
        if (!fallbackOk) {
          fail({ error: "EncoderUnavailable", engine: null, codec: settings.codec, bit_depth: settings.bitDepth, ...(nativeFault.detail ? { detail: nativeFault.detail } : {}) });
          return false;
        }
        target = {
          engine: "webcodecs",
          workerCodec: settings.codec as WebCodecsCodecId,
        };
        nativeSink = false;
        sinkTarget = null;
        return true;
      };

      setExportState({ kind: "preparing", labels: [t("export.plan_resources")], message: t("export.plan_resources"), onCancel });
      // Which native encoder will run, asked before the plan: what it holds
      // depends on the encoder, so the plan is sized for that one.
      let encoderMemory: VideoEncoderAnswer | undefined;
      if (sinkTarget) {
        try { encoderMemory = await exportVideoEncoder(sinkRequest(sinkTarget)); }
        catch (e) { if (!await nativeEncoderFailed(e)) return; }
      }
      const resourcePlans = await prepareExportResourcePlans({
        summary, media: useProjectStore.getState().mediaById,
        routing: decodeRouting, ...exportRange, bitDepth: compositeBitDepth(settings), sinkPixFmt: sinkTarget?.pixFmt ?? null,
        outputWidth: dims.width, outputHeight: dims.height, signal: exportController.signal, waiting: onQueued,
        audio: settings.audio.include, ...(sinkTarget && encoderMemory ? { encoder: encoderMemory } : {}),
      });

      const finalizationReservation = await admitExportResources(resourcePlans.plans, nativeSink, exportController.signal, onQueued, resourcePlans.lean);
      releaseFinalization = finalizationReservation.release;
      if (queued) setExportState({ kind: "preparing", labels: [], onCancel });

      let audioProduced = false;
      // The mix runs beside the video, under the admitted plan, which counts
      // both (`buildExportResourcePlans`). A failed mix stops the video. Both
      // finish before mux, so a retry needs only immutable files and cannot
      // mix a newer timeline.
      let audioError: unknown = null;
      const audioFailed = new AbortController();
      if (settings.audio.include) {
        audioJob = exportProjectAudioOnly(tempAudioPath, {
          codec: settings.audio.codec, bitrate: settings.audio.bitrate,
          sampleRate: settings.audio.sampleRate, channels: settings.audio.channels,
        }, exportRange, finalizationReservation.token).catch((error: unknown) => {
          audioError = error;
          audioFailed.abort();
          return false;
        });
      }

      // Native-sink path: start the native-encode video sink (ffmpeg, frames
      // streamed over IPC) before the Worker starts. On the WebCodecs path the
      // existing fMP4 streaming path is used.
      if (nativeSink && sinkTarget) {
        try {
          sinkEncoder = await exportVideoSinkStart({
            finalizationToken: finalizationReservation.token,
            ...sinkRequest(sinkTarget),
            ...(finalizationReservation.lean ? { lowMemory: true } : {}),
          });
        } catch (e) {
          if (!await nativeEncoderFailed(e)) return;
        }
      }
      // Said once the encoder runs: a WebCodecs fallback from the low-memory
      // step encodes as usual.
      const memorySteps = [...(finalizationReservation.alone ? ["alone" as const] : []),
        ...(finalizationReservation.lean && nativeSink ? ["low_memory_encoder" as const] : [])];
      if (memorySteps.length) deps.onMemorySteps?.(memorySteps);
      deps.onEncoder?.(videoEncode().encoder!);
      // `target`/`nativeSink` are final past this point (the only reassignment
      // is the fallback retry above) — safe to read `target` while building the
      // worker-facing encoder config below.
      const workerBitrate = computeBitrate(settings, dims.width, dims.height, outFps);
      // Encoder-acceleration hint (WebCodecs path only — the worker IS the
      // final encode there). Present only under the user's software pin:
      // Chromium treats the hint as MANDATORY, so an "auto" prefer-hardware ask
      // hard-errors at configure() wherever no HW encoder exists rather than
      // falling back (encoderHwHint, issue #7 boundary #10).
      const hwHint = encoderHwHint(settings.hwAccel);
      const encoderConfig: VideoEncoderConfig = {
        // codecString only runs on the WebCodecs path, where target.workerCodec
        // is a genuine WebCodecsCodecId. On the native-sink path settings.codec
        // can be a prores/dnxhr intermediate — codecString throws on those — so
        // the field carries an inert "": the Worker never constructs an
        // EncoderSink from this config when nativeSink is set (exportWorker.ts
        // reads only .width/.height there).
        codec: target.engine === "webcodecs" ? codecString(target.workerCodec) : "",
        width: dims.width,
        height: dims.height,
        bitrate: workerBitrate,
        framerate: outFps,
        bitrateMode: settings.rateMode === "cbr" ? "constant" : "variable",
        ...(hwHint ? { hardwareAcceleration: hwHint } : {}),
      };

      const startedAtMs = performance.now();

      const onProgress = (encoded: number, total: number) => {
        if (total <= 0) return;
        const elapsedSec = (performance.now() - startedAtMs) / 1000;
        const fps = elapsedSec > 0 ? encoded / elapsedSec : 0;
        // `encoded * nominal` is exactly the accumulating product frames.ts warns
        // against — fine here because nothing reads it as a grid time: it feeds
        // the progress/speed readout, where lagging ~1 frame per hour of output
        // is invisible.
        const currentTimeUs = encoded * approxFrameDurUs(fpsNum, fpsDen);
        const speed = elapsedSec > 0 ? currentTimeUs / 1e6 / elapsedSec : 0;
        setExportState({
          kind: "progress",
          onCancel,
          progress: {
            progress: encoded / total,
            currentTimeUs,
            frame: encoded,
            fps,
            speed,
          },
        });
      };

      // WebCodecs path: stream the worker's output to the temp file. It emits
      // the MP4 in sequential slices (fMP4) which we append here, so the whole
      // file is never held in one ArrayBuffer (V8's ~2GB cap OOM'd long
      // exports). `writeFile` with `append` is used instead of an open
      // FileHandle because the fs bridge exposes append-write but no
      // open-handle API. The temp path is a fresh UUID, so the first append
      // creates it (create defaults true). A native sink's frames leave on
      // its own port (`runExport`) and never come through here.
      const writeChunk = async (data: ArrayBuffer): Promise<void> => {
        await writeFile(tempVideoPath, new Uint8Array(data), { append: true });
      };

      // An export admitted alone holds the memory the preview would take.
      if (background && !finalizationReservation.alone) resumePreview();
      onProgress(0, 1);
      let result: RunExportResult;
      try {
        result = await render({
          summary, mediaById: useProjectStore.getState().mediaById,
          finalizationToken: finalizationReservation.token,
          resourcePlan: finalizationReservation.plan,
          onProgress,
          encoderConfig,
          outputFps: { num: fpsNum, den: fpsDen },
          startUs: exportRange.startUs,
          endUs: exportRange.endUs,
          keyframeIntervalSec: settings.keyframeIntervalSec,
          writeChunk,
          signal: AbortSignal.any([exportController.signal, audioFailed.signal]),
          bitDepth: compositeBitDepth(settings),
          ...(nativeSink && sinkTarget ? { nativeSinkPixFmt: sinkTarget.pixFmt } : {}),
          ...(decodeRouting ? { decodeRouting } : {}),
        });
      } catch (e) {
        if (nativeSink) await exportVideoSinkCancel().catch(() => { });
        if (exportController.signal.aborted) {
          setExportState(null);
          return;
        }
        // A failed mix stops the video; its error is the one to report.
        await audioJob;
        console.error("[weftcut/pixi] export failed:", audioError ?? e);
        fail(audioError ? decodeExportFault(audioError, audioEncode(settings), "audio mix") : thrownFault(e) ?? decodeExportFault(e, videoEncode()));
        return;
      }

      // On the native-sink path, signal the sink that all frames have been
      // sent. The sink flushes its encoder + muxer and writes the final
      // tempVideoPath. Must run BEFORE mux.
      if (nativeSink) {
        setExportState({ kind: "finalizing", step: "sink" });
        try {
          await exportVideoSinkFinish();
        } catch (e) {
          if (exportController.signal.aborted) { setExportState(null); return; }
          console.error("[weftcut/pixi] sink finish failed:", e);
          fail(decodeExportFault(e, videoEncode(), "native encoder finish"));
          return;
        }
      }

      audioProduced = await audioJob;
      if (audioError) {
        if (exportController.signal.aborted) { setExportState(null); return; }
        fail(decodeExportFault(audioError, audioEncode(settings), "audio mix"));
        return;
      }
      const durationUs = Math.round((result.totalFrames * 1_000_000 * fpsDen) / fpsNum);
      retained = true;
      await finalize(() => muxExport(tempVideoPath, tempAudioPath, path, { token: finalizationReservation.token, audioRequired: audioProduced, stagingOutput: true }), cleanup, durationUs);
    } catch (error) {
      fail(thrownFault(error) ?? decodeExportFault(error));
    } finally {
      await audioJob;
      if (!retained) await cleanup?.();
      resumePreview();
      runningRef.current = false;
    }

  }
  return {
    run,
    runStills,
    state: () => state,
    retry: async () => { await pendingFinalization.current?.retry(); },
    discard: async () => { await pendingFinalization.current?.discard(); setExportState(null); },
  };
}
