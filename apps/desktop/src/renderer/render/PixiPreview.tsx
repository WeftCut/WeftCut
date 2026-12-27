// React mount for the PixiJS-backed preview surface. Uses @pixi/react's
// <Application> for the PIXI.Application lifecycle (StrictMode-safe,
// async-init, ref-forwarded); the Compositor is driven imperatively from
// onInit and does not own the Application itself.
//
// Plan: docs/render.md

import { useCropEditingStore } from '../state/cropEditingStore';
import { usePathEditingStore } from '../state/pathEditingStore';
import { hasColorOverrides } from './colorOverrides';
import {
  type CSSProperties,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { convertFileSrc } from "@/bridge/ipc";
import { useTranslation } from "react-i18next";
import { Application as PixiApplication } from "@pixi/react";
import { installPreviewPresentation } from "./installPreviewPresentation";
import { AccessibilitySystem, GlobalResourceRegistry, Rectangle, type Application } from "pixi.js";
import type { PlaybackResolution } from "../../shared/app-settings";

import { previewAudioEngine } from "./audio/previewAudioSession";
import { createNativeStage } from "./nativeViewer";
import { compositionOrRoot, useProjectStore } from "../state/projectStore";
import {
  previewRenderTargetId,
  usePreviewRenderTargetId,
} from "../state/compositionAnchorStore";
import { useAppSettingsStore, useDecodeEngine } from "../settings/appSettingsStore";
import {
  useDecodeComponentAvailable,
} from "../settings/decodeComponentStore";
import { containMap } from "../colorpick/pixel";
import { EffectInputCapture } from './effects/EffectInputCapture';
import {
  clearPreviewSampler,
  registerPreviewSampler,
  type PreviewSampler,
} from "../colorpick/previewSamplerRegistry";
import {
  clearGizmoProbe,
  registerGizmoProbe,
  type GizmoProbe,
} from "../preview/gizmoProbeRegistry";
import { bumpPreviewLayoutEpoch, observeClientRect, type ClientRectCache } from "../preview/layoutRectCache";
import {
  resetPreviewView,
  setPreviewFit,
  usePreviewViewStore,
} from "../state/previewViewStore";
import {
  setSlotFenceBackend,
} from "./decoder/transports/slotFenceQueue";
import { resolvePreviewSource } from "./decoder/resolvePreviewSource";
import {
  fitScale,
  fittedCanvasBox,
  playbackScaleDiv,
  previewRenderResolution,
  roomFrom,
  type HostBox,
} from "./decoder/playbackResolution";
import { noteResolution } from "./decoder/decodeCapability";
import { logEmit, type MediaSummary } from "../ipc";
import {
  resetUnderrunState,
  setUnderrunState,
} from "../state/underrunStore";
import {
  hasEffectOverrides,
  subscribeEffectOverrides,
} from "./effects/effectOverrides";
import { hasTransformOverrides, subscribeTransformOverrides } from "./transformOverrides";
import { subscribeMotifCatalog } from "./motifs/catalog";
import { subscribeMotifPreview } from "./motifs/previewOverlay";
import { Compositor, type ResolvedRendererSource } from "./Compositor";
import { resolveSourceColor, type SourceColor } from "./decoder/ffprobeColorSpace";
import { PerfTelemetryBridge } from "./PerfHUD";
import { PlaybackEngine } from "./PlaybackEngine";
import { UnsupportedClipCard } from "./UnsupportedClipCard";
import type { PixiPreviewHandle } from "./pixiPreviewFlag";
import { useExportPreviewSuspension } from "./exportPreviewSuspension";
import { paceSystemTicker } from "./pixiSystemTicker";
import { presentedDevices } from "./webgpuDevice";
import {
  setPixiPresentationVisible,
} from "./previewPresentation";
import type { PreviewFrameCapture } from "../testhook/e2eHook";

interface Props {
  // Explicit `| undefined` (not just `?`) so PreviewSurface can pass its own
  // optional prop straight through under `exactOptionalPropertyTypes`, where a
  // bare `?:` would reject an explicitly-`undefined` value. Handled internally
  // via `previewDecodableOf?.(…) ?? false`.
  previewDecodableOf?: ((mediaId: string) => boolean) | undefined;
  visible?: boolean;
  backgroundExportActive?: boolean;
  /// Pixi replaced its GPU device after losing the old one (a GPU process
  /// crash, a driver reset). Everything this preview holds on the GPU belonged
  /// to the old device, so the owner mounts a fresh preview in its place.
  onDeviceReplaced?: (() => void) | undefined;
}

const LOG = "[weftcut/pixi]";

// Pixi's accessibility layer turns on at the first Tab press anywhere in the
// window and lays focusable divs over the canvas; Tab belongs to the editor's
// own controls. Set as the default rather than an <Application> prop: @pixi/react
// types its props from a frozen key list that lacks `accessibilityOptions`.
AccessibilitySystem.defaultOptions.activateOnTab = false;
paceSystemTicker();

let previewResourceSequence = 0;

/// A suspended preview draws nothing, so its ticker stops with it: a ticker
/// left running is a rAF loop, which on Windows makes every synchronous GPU
/// call of the export Worker wait for a display frame (`paceSystemTicker`).
function holdTickerWhileSuspended(app: Application, suspended: boolean): void {
  if (suspended) app.ticker.stop();
  else app.ticker.start();
}

/// The render-target half of Playback Resolution, with the display fit folded
/// in: rasterize at `composition × fraction`, the fraction being the smaller of
/// how much of the composition the panel can show (never above 1) and the
/// knob, and put the canvas where the fit's buffer blits 1:1. Pixi shrinks only the canvas
/// backing store (`texture.source.pixelWidth`) — every sprite transform,
/// `containMap` and render texture keep composition coordinates and nothing
/// has to move. Below a fit of 1 the canvas box is the buffer's own size,
/// snapped to the device grid (`fittedCanvasBox`); at 1 the box is CSS's
/// contain-fit and the browser upscales the composition-sized buffer as it
/// always did. The downscale is then Pixi's own, which is the point: `Text`
/// follows `renderer.resolution` (the `resolutionChange` runner re-rasterizes
/// every glyph at the new density), where glyphs drawn at composition size and
/// shrunk by the compositor's 2×2 bilinear tap read as blurred. ADR 0071.
///
/// Size and fraction are applied together on purpose: a composition-size
/// change must carry the current fraction forward rather than reset it.
function applyPreviewFit(
  app: Application,
  size: { width: number; height: number },
  setting: PlaybackResolution | undefined,
  host: HostBox | null,
  resize = true,
): void {
  const { width, height } = size;
  // Publish what Fit is worth before reading the view: this is the only place
  // that knows the host's device-pixel box, and the readout, the wheel and the
  // stepping commands all resolve `"fit"` through the number written here.
  // Guarded inside the store, so re-applying an unchanged fit — every pan
  // frame — notifies nobody.
  setPreviewFit(fitScale(size, host?.available ?? null));
  const view = usePreviewViewStore.getState();
  const resolution = previewRenderResolution(setting, size, host?.available ?? null, view.zoom);
  // Panning only moves the DOM canvas. It must not re-rasterize glyphs.
  if (resize) {
    app.renderer.resize(width, height, resolution);
  }
  const box = host
    ? fittedCanvasBox({
        composition: { width, height },
        available: host.available,
        hostOrigin: host.origin,
        devicePixelRatio: window.devicePixelRatio || 1,
        view,
      })
    : null;
  const style = (app.canvas as HTMLCanvasElement).style;
  if (box) {
    style.position = "absolute";
    style.left = `${box.css.left}px`;
    style.top = `${box.css.top}px`;
    style.width = `${box.css.width}px`;
    style.height = `${box.css.height}px`;
  } else {
    for (const p of ["position", "left", "top", "width", "height"]) style.removeProperty(p);
  }
  bumpPreviewLayoutEpoch();
}

/// The host's device-pixel box and origin read synchronously, for the first
/// application at init: the observer's first reading arrives after this
/// frame's rAF, and a first frame drawn at composition size only to be redrawn
/// at the fit is the double render the init sequence is ordered to avoid. Null
/// before layout.
function measureHostBox(host: HTMLElement): HostBox | null {
  const r = host.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return null;
  const dpr = window.devicePixelRatio || 1;
  return {
    available: roomFrom(r.width, r.height, dpr),
    origin: { x: r.left * dpr, y: r.top * dpr },
  };
}

function sameHostBox(a: HostBox, b: HostBox): boolean {
  return (
    a.available.width === b.available.width &&
    a.available.height === b.available.height &&
    a.origin.x === b.origin.x &&
    a.origin.y === b.origin.y
  );
}

export const PixiPreview = forwardRef<PixiPreviewHandle, Props>(function PixiPreview(
  { previewDecodableOf, visible = true, backgroundExportActive = false, onDeviceReplaced },
  ref,
) {
  const { t } = useTranslation();
  const suspended = useExportPreviewSuspension(s => s.by !== null);
  const [capacityBlocked, setCapacityBlocked] = useState(false);
  const compositorRef = useRef<Compositor | null>(null);
  const engineRef = useRef<PlaybackEngine | null>(null);
  const applicationRef = useRef<Application | null>(null);
  /// Whether this preview is mounted. Pixi's init is async, so `handleInit` can
  /// run for an Application whose preview already unmounted.
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const deviceReplacedRef = useRef(onDeviceReplaced);
  deviceReplacedRef.current = onDeviceReplaced;
  // Yield synchronously so preparation cannot race a React render to decoder
  // admission. Async onInit reads the same hold before starting its ticker.
  useLayoutEffect(() => useExportPreviewSuspension.subscribe(({ by }) => {
    if (by !== null) engineRef.current?.resetViewer();
    compositorRef.current?.setSuspended(by !== null);
    const app = applicationRef.current;
    if (app) holdTickerWhileSuspended(app, by !== null);
  }), []);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const samplerRef = useRef<PreviewSampler | null>(null);
  const gizmoProbeRef = useRef<GizmoProbe | null>(null);
  /// The canvas box the gizmo probe hands out, cached because its readers are
  /// per-frame rAF loops (`preview/layoutRectCache.ts`). Lives beside the probe
  /// and retires with it.
  const canvasRectRef = useRef<ClientRectCache | null>(null);
  /// The composition's size as the renderer draws it, held HERE rather than
  /// read back off `app.screen`: below a fit of 1 Pixi's logical size drifts
  /// off the composition by a fraction of a pixel (`fitScale`), and every
  /// extract frame, `containMap` and render-texture allocation wants the
  /// integer the composition actually is. Seeded at init, followed by the
  /// composition-size effect.
  const logicalSizeRef = useRef<{ width: number; height: number } | null>(null);
  /// The device pixels the host offers and where it sits on the device grid,
  /// as last observed — the fit half of `applyPreviewFit`. Null until the host
  /// has a layout box.
  const hostBoxRef = useRef<HostBox | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const unsubOverridesRef = useRef<(() => void) | null>(null);
  const unsubTransformOverridesRef = useRef<(() => void) | null>(null);
  const unsubCropRef = useRef<(() => void) | null>(null);
  const [initializing, setInitializing] = useState(true);
  // On-screen media the Compositor can't decode with any engine — fed ONLY
  // by `Compositor.onUnsupported` (membership-change snapshots, never
  // per-frame; see that field's contract). This component must NEVER clear
  // it directly (React would desync from the Compositor's ground truth); to
  // react to a decode_engine / component-availability change, trigger a
  // re-composite (the `scheduleRepaint()` effect below) and let the
  // Compositor's next resolve fire the correction.
  const [unsupportedIds, setUnsupportedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useImperativeHandle(
    ref,
    () => ({
      currentDecodeDevices() {
        return compositorRef.current?.currentDecodeDevices() ?? [];
      },
      play() {
        engineRef.current?.play();
      },
      pause() {
        engineRef.current?.pause();
      },
      seek(tUs: number) {
        engineRef.current?.seek(tUs);
      },
      paused() {
        return !previewAudioEngine().isPlayRequested();
      },
      refreshSources() {
        const compositor = compositorRef.current;
        const engine = engineRef.current;
        if (!compositor) return;
        const t = engine?.positionUs() ?? 0;
        compositor.setProject(
          useProjectStore.getState().summary,
          previewRenderTargetId(),
        );
        compositor.setAnchorTime(t);
        compositor.compositeFrame(t);
      },
    }),
    [],
  );
  const summary = useProjectStore((s) => s.summary);
  const mediaById = useProjectStore((s) => s.mediaById);
  // The preview draws its RENDER TARGET (ADR 0053 decision 3;
  // compositionAnchorStore.ts) — the composition it is locked to, or the
  // editing target while it follows focus. Size and fps here must describe what
  // the Compositor draws, so both follow the same id. Nothing on the rendering
  // side has to change with it: a Group already composites into a texture of
  // its own for its parent to stage, so drawing the film while a Group is
  // edited is a change of argument. Export is unaffected: it renders the root.
  const targetId = usePreviewRenderTargetId();
  const composition = compositionOrRoot(summary, targetId) ?? undefined;
  useEffect(() => resetPreviewView(), [targetId]);
  const decodeEngine = useDecodeEngine();
  const decodeComponentAvailable = useDecodeComponentAvailable();

  // Called by @pixi/react once the underlying PIXI.Application is
  // ready. Handed an already-initialized Application — we wire the
  // Compositor and PlaybackEngine against it.
  const handleInit = useCallback(
    (app: Application) => {
      // Every device this Application presented from (the first, and each one
      // Pixi restored after a loss) dies one microtask after Pixi's own
      // teardown, and not a moment sooner. @pixi/react destroys the Application asynchronously
      // after this component's cleanup; inside that one synchronous
      // `Application.destroy()` Pixi destroys the stage, then the renderer, and
      // the stage's `destroyed` event is the public hook in between — the
      // microtask lands after the renderer half. Destroying the device before
      // Pixi has released the canvas swap chain and its textures reproduces the
      // Electron 44 freeze exactly as leaving it to the garbage collector does.
      // See docs/notes/electron-chromium-behavior.md.
      const devices = presentedDevices(app.renderer, () => {
        if (applicationRef.current === app) deviceReplacedRef.current?.();
      });
      app.stage.once("destroyed", () => queueMicrotask(() => {
        try {
          // @pixi/react calls app.destroy() without renderer options. Drain
          // the same pools as releaseGlobalResources after its teardown.
          // Preview is this realm's only Application; exports own Workers.
          GlobalResourceRegistry.release();
        } finally {
          for (const device of devices) device.destroy();
        }
      }));
      // LANDMINE: the Compositor and PlaybackEngine live exactly as long as
      // this Application. The engine subscribes to the session transport, which
      // outlives every preview; one left behind keeps compositing on every seek
      // into a destroyed renderer (a Group's render target then throws). So an
      // init that lands after unmount (unmounted mid-init; @pixi/react destroys
      // the app right after) wires nothing, and the app's teardown disposes
      // whatever is still wired to it.
      if (!mountedRef.current) return;
      applicationRef.current = app;
      app.stage.once("destroyed", () => {
        if (applicationRef.current !== app) return;
        engineRef.current?.dispose();
        compositorRef.current?.dispose();
        engineRef.current = null;
        compositorRef.current = null;
        applicationRef.current = null;
      });
      // LANDMINE: the Application was created at the size of the render that
      // started this init, and the size effect has nothing to resize until it
      // exists. Read the target's size as it is now, as the target itself is
      // read below; `app.screen` (exact only here, before the first `resize`)
      // stands in when no project is left.
      const current = compositionOrRoot(useProjectStore.getState().summary, previewRenderTargetId());
      const logical = current
        ? { width: current.width, height: current.height }
        : { width: app.screen.width, height: app.screen.height };
      logicalSizeRef.current = logical;
      /// The composition size for every closure below — never
      /// `renderer.width/height` (see `logicalSizeRef`).
      const logicalSize = (): { width: number; height: number } =>
        logicalSizeRef.current ?? logical;
      // The buffer follows the room the host offers (ADR 0071), taken as the
      // host's CSS box in whole device pixels (`roomFrom`). The HOST is
      // observed rather than the canvas because below a fit of 1 the canvas
      // box is WRITTEN from the fit (`applyPreviewFit`) and could not report
      // the room it has. Observed in `device-pixel-content-box` terms so a DPR
      // change fires it as a panel resize does. A hidden dock tab reads 0×0 and
      // is skipped, so the last good fit outlives the hide; an unchanged
      // reading is skipped so a layout pass that moved nothing costs no
      // `resize`. LANDMINE: a host that moves without resizing is not observed
      // — its origin is re-read only when its size changes.
      resizeObserverRef.current?.disconnect();
      const hostEl = hostRef.current ?? (app.canvas as HTMLCanvasElement).parentElement;
      hostBoxRef.current = hostEl ? measureHostBox(hostEl) : null;
      if (hostEl) {
        const observer = new ResizeObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry || applicationRef.current !== app) return;
          const dpr = window.devicePixelRatio || 1;
          const available = roomFrom(entry.contentRect.width, entry.contentRect.height, dpr);
          if (!(available.width > 0 && available.height > 0)) return;
          const r = hostEl.getBoundingClientRect();
          const next: HostBox = { available, origin: { x: r.left * dpr, y: r.top * dpr } };
          const prev = hostBoxRef.current;
          if (prev && sameHostBox(prev, next)) return;
          hostBoxRef.current = next;
          applyPreviewFit(
            app,
            logicalSize(),
            useAppSettingsStore.getState().settings.playback_resolution,
            next,
          );
        });
        observer.observe(hostEl, { box: "device-pixel-content-box" });
        resizeObserverRef.current = observer;
      }
      // Before the log so it reports the buffer we actually got, and before
      // the first composite so the very first frame rasterizes at the fit and
      // the user's setting instead of full res and then re-rendering.
      applyPreviewFit(
        app,
        logical,
        useAppSettingsStore.getState().settings.playback_resolution,
        hostBoxRef.current,
      );
      console.log(
        `${LOG} application init: canvas=${app.canvas.width}×${app.canvas.height} ` +
          `resolution=${app.renderer.resolution.toFixed(4)} renderer=${app.renderer.type}`,
      );
      // Hardware-lane slot acks: the read-completion signal is taken on THIS
      // device, because it is presented every frame and therefore serviced every
      // frame (see slotFenceQueue.ts — an unpresented context signals ~2 display
      // intervals late on an idle GPU). Registered from the host rather than
      // reached for by the transport: the device belongs to the Application's
      // lifecycle, not to any one decode session.
      installPreviewPresentation(app);
      // Display geometry: at a fit of 1 the canvas box is CSS's contain-fit
      // (`.pixi-preview-canvas`); below it `applyPreviewFit` writes the box as
      // the buffer's own device pixels, centered on the device grid. Either way
      // the Playback Resolution knob changes the backing pixels alone and never
      // the on-panel size.

      // Replace only the visual attachment. The session transport survives.
      engineRef.current?.dispose();
      compositorRef.current?.dispose();

      // THE preview decode resolver: the single injected gatherer that reads
      // the live stores, runs the PURE `resolveDecodeEngine`, and returns the
      // resolved source (engine + source + decode target + swap key). Impure
      // by design (store reads) but hands only plain values into the pure
      // core; a mid-session setting/component/probe flip takes effect on the
      // next `ensureClip` because every input is read live per call. Lane
      // (HW/SW) selection is NOT gathered here — `FfmpegSource` owns it (via
      // `pickInitialLane`/`ffmpegCapability`); the pool acquires by `engine`.
      const resolveSource = (mediaId: string): ResolvedRendererSource | null => {
        const m = useProjectStore.getState().mediaById.get(mediaId);
        if (!m) return null;
        const r = resolvePreviewSource(m, previewDecodableOf?.(mediaId) ?? false);
        noteResolution(mediaId, r);
        return r;
      };
      const originalAssetUrl = (mediaId: string): string | null => {
        const m = useProjectStore.getState().mediaById.get(mediaId);
        if (!m) return null;
        return convertFileSrc(m.path);
      };
      const sourceColor = (mediaId: string): SourceColor | undefined => {
        const m = useProjectStore.getState().mediaById.get(mediaId);
        return m ? resolveSourceColor(m) : undefined;
      };
      const lookupMedia = (mediaId: string): MediaSummary | undefined =>
        useProjectStore.getState().mediaById.get(mediaId);
      const audio = previewAudioEngine();

      const compositor = new Compositor({
        app,
        // LANDMINE: the composition's size, not `app.canvas.width/height` and
        // not `app.screen` either. The canvas is the physical backing store,
        // which the fit and the playback-resolution fraction shrink, and below
        // a fit of 1 the logical size drifts off the composition by a fraction
        // of a pixel (`fitScale`); these two become `compositionWidth`/
        // `Height` and size the effect + transition render textures, so either
        // would silently render effects at the wrong size and diverge from
        // export.
        width: logical.width,
        height: logical.height,
        mode: "preview",
        resolveSource,
        // Membership-change snapshot only (see `compositeFrame`'s reset/
        // diff/fire around its layer sweep) — safe to feed straight into
        // React state.
        onUnsupported: setUnsupportedIds,
        onCapacityBlocked: setCapacityBlocked,
        // Edge-triggered + throttled (UnderrunTracker) — feeds the
        // transport bar's DroppedFramesIndicator via the module store.
        onUnderrun: setUnderrunState,
        originalAssetUrl,
        sourceColor,
        mediaById: lookupMedia,
      });
      // Playback resolution: seed the pool BEFORE the first `ensureClip` so the
      // very first source opens at the user's setting instead of full res and
      // then re-opening. Deliberately NOT part of the swap key that
      // `resolveSource` builds — the divisor is a transport property, and
      // `FfmpegSource` re-opens its transport in place (same ring, no flash),
      // which is both cheaper and gapless compared to rebuilding the handle.
      compositor.setPlaybackScaleDiv(
        playbackScaleDiv(useAppSettingsStore.getState().settings.playback_resolution),
      );
      // Export can start while PIXI Application is still initializing.
      compositor.setSuspended(useExportPreviewSuspension.getState().by !== null);
      holdTickerWhileSuspended(app, useExportPreviewSuspension.getState().by !== null);
      compositor.setPresentationVisible(visibleRef.current);
      // Shared initialization above installs the timed present even when this
      // visibility call early-returns for the already-visible initial state.
      setPixiPresentationVisible(app, visibleRef.current);
      const initialSummary = useProjectStore.getState().summary;
      // Read imperatively: Application init is async, so the target at mount
      // time is whatever the store holds NOW, not what the render that started
      // the init closed over. The effect below re-targets on every later change.
      const initialTargetId = previewRenderTargetId();
      compositor.setProject(initialSummary, initialTargetId);

      const viewer = createNativeStage(app, compositor, audio, () => {
        if (!visibleRef.current || useExportPreviewSuspension.getState().by !== null) return null;
        if (hasTransformOverrides() || hasEffectOverrides() || hasColorOverrides()) return null;
        const { playback_resolution, decode_engine } = useAppSettingsStore.getState().settings;
        if (playback_resolution !== "full" || decode_engine !== "auto") return null;
        if (useCropEditingStore.getState().layerId || usePathEditingStore.getState().layerId) return null;
        const project = useProjectStore.getState().summary;
        const root = project?.compositions[project.root_id];
        if (!project || !root?.duration_us || compositionOrRoot(project, previewRenderTargetId()) !== root) return null;
        return { project_id: project.project_id, root_id: project.root_id, endUs: root.duration_us,
          fps_num: root.fps_num, fps_den: root.fps_den };
      });
      const engine = new PlaybackEngine({ compositor, ticker: app.ticker, audio, viewer });
      const resourceGeneration = ++previewResourceSequence;
      compositorRef.current = compositor;
      engineRef.current = engine;

      // Session-end underrun summary → status log. FCP-style "warn after
      // playback": the transport indicator shows the counts live; this row
      // makes them durable + explains the cause. `takeUnderrun
      // SessionSummary` is once-per-session, so a pause-during-warmup
      // (which also fires playing=false) can't re-log a stale count.
      //
      // The two counts stay separate phrases: "dropped" is a decoder that
      // fell behind, "late" is a composite loop that stalled with a full
      // ring. Merging them would point the reader at the wrong subsystem.
      engine.onPlayStateChange((playing) => {
        if (playing) return;
        const { droppedFrames, lateFrames } =
          compositor.takeUnderrunSessionSummary();
        if (droppedFrames === 0 && lateFrames === 0) return;
        const causes: string[] = [];
        if (droppedFrames > 0) {
          causes.push(
            `${droppedFrames} frame${droppedFrames === 1 ? "" : "s"} dropped (decoding fell behind)`,
          );
        }
        if (lateFrames > 0) {
          causes.push(
            `${lateFrames} frame${lateFrames === 1 ? "" : "s"} late (the render loop stalled)`,
          );
        }
        void logEmit({
          level: "warn",
          category: { kind: "System" },
          source: { kind: "System" },
          message: `Playback couldn't keep up — ${causes.join("; ")}`,
          i18n_key: "log.playback_dropped_frames",
          i18n_args: { dropped: droppedFrames, late: lateFrames },
        });
      });

      // Color picker: register the sampling surface (same replace-on-remount
      // lifecycle as the transport registration above). captureFrame reuses the
      // composition-sized offscreen extraction used by conformance captures.
      // An effect pick taps the real filter input during that render.
      unsubOverridesRef.current?.();
      const previewSampler: PreviewSampler = {
        captureFrame: async (opts) => {
          const target = opts?.effectInput;
          const tap = target ? new EffectInputCapture() : null;
          try {
            compositor.compositeFrame(engine.positionUs(), target && tap ? { ...target, tap } : undefined);
            const options = {
              target: app.stage,
              frame: new Rectangle(0, 0, logicalSize().width, logicalSize().height),
              // Pinned, because `extract` otherwise inherits
              // `renderer.resolution` while `mapClientToComposition` below maps
              // through the composition size — a fitted or throttled preview
              // would hand the eyedropper a buffer the coordinates don't index.
              resolution: 1,
            };
            // Restore the ordinary scene before the async GPU readback yields.
            if (tap) {
              const texture = app.renderer.textureGenerator.generateTexture(options);
              texture.destroy(true);
              compositor.compositeFrame(engine.positionUs());
              return await tap.result();
            }
            const out = app.renderer.extract.pixels(options);
            return { pixels: out.pixels, width: out.width, height: out.height };
          } finally {
            if (tap) {
              try { compositor.compositeFrame(engine.positionUs()); }
              finally { tap.destroy(); }
            }
          }
        },
        mapClientToComposition: (clientX, clientY) => {
          const rect = (app.canvas as HTMLCanvasElement).getBoundingClientRect();
          const { width, height } = logicalSize();
          return containMap(clientX, clientY, rect, width, height);
        },
        canvasRect: () => (app.canvas as HTMLCanvasElement).getBoundingClientRect(),
      };
      registerPreviewSampler(previewSampler);
      samplerRef.current = previewSampler;

      // On-canvas gizmo: geometry only (no pixels), same register-on-init /
      // identity-guarded-clear lifecycle as the sampler above.
      // Cached, unlike the sampler's own `canvasRect` above: the gizmo's readers
      // are rAF loops running alongside the timeline playhead's `style.left`
      // write, where a live read costs a full-document reflow every frame. The
      // sampler reads at event time, where a fresh box is the point.
      canvasRectRef.current?.dispose();
      canvasRectRef.current = observeClientRect(app.canvas as HTMLCanvasElement);
      const canvasRect = canvasRectRef.current;
      const gizmoProbe: GizmoProbe = {
        canvasRect: () => canvasRect.rect(),
        naturalSizeOf: (layerId) => compositor.naturalSizeOf(layerId),
        textFitOf: (layerId) => compositor.textFitOf(layerId),
      };
      registerGizmoProbe(gizmoProbe);
      gizmoProbeRef.current = gizmoProbe;
      // Hover live-apply while paused: sync() only runs inside compositeFrame,
      // so poke one on every transient-override change.
      unsubOverridesRef.current = subscribeEffectOverrides(() => {
        engine.resetViewer();
        compositor.compositeFrame(engine.positionUs());
      });
      // On-canvas gizmo drag: same reason as the two above — the transient
      // delta is only read inside compositeFrame, and while paused nothing
      // else calls it, so the dragged layer would not move until the commit.
      unsubTransformOverridesRef.current?.();
      unsubTransformOverridesRef.current = subscribeTransformOverrides(() => {
        engine.resetViewer();
        compositor.compositeFrame(engine.positionUs());
      });

      unsubCropRef.current?.();
      unsubCropRef.current = useCropEditingStore.subscribe((state, previous) => {
        if (state.draft !== previous.draft || state.layerId !== previous.layerId) {
          engine.resetViewer();
          compositor.compositeFrame(engine.positionUs());
        }
      });

      // E2E-only: register a live bridge so the WebDriver hooks
      // (window.__weftcutTest.weftcutSeekUs / weftcutSampleComposite) can drive
      // a real seek and read pixels straight off the composited canvas. Dynamic
      // import behind the static VITE_WEFTCUT_E2E check → stripped from prod.
      if (import.meta.env.VITE_WEFTCUT_E2E === "1") {
        void Promise.all([
          import("../testhook/e2eHook"),
          import("../testhook/previewRecovery"),
        ]).then(([{ installPreviewBridge }, { previewRecoveryControls }]) => {
          installPreviewBridge({
            setTickerEnabled: (enabled) => { if (enabled) app.ticker.start(); else app.ticker.stop(); },
            recovery: previewRecoveryControls(app),
            seekUs: (us: number) => {
              engine.seek(us);
            },
            sampleComposite: async (x: number, y: number) => {
              // Pull a full-composition RGBA buffer via renderer.extract.pixels
              // (reliable on WebGPU/WebGL regardless of preserveDrawingBuffer,
              // and avoids the OffscreenCanvas 2D-context quirks of the
              // canvas()+drawImage route). Frame is pinned to the WHOLE
              // composition AND `resolution: 1`, so (x,y) are
              // ABSOLUTE composition pixels no matter what the playback-
              // resolution knob does to the canvas — the countdown sits at
              // (0,0) scale 1, so its center is (W/2, H/2).
              const { width: W, height: H } = logicalSize();
              // Force a render of the live tree before extracting so the
              // freshly-bound motif texture is on the framebuffer (the
              // always-on ticker also renders, but extracting right after an
              // explicit render removes any race with removeChildren()).
              compositor.compositeFrame(engine.positionUs());
              app.renderer.render(app.stage);
              const readFrom = (
                target: import("pixi.js").Container,
              ): import("../testhook/e2eHook").CompositeSample => {
                const out = app.renderer.extract.pixels({
                  target,
                  frame: new Rectangle(0, 0, W, H),
                  resolution: 1,
                });
                const buf = out.pixels;
                const w = out.width;
                const px = Math.max(0, Math.min(w - 1, Math.round(x)));
                const py = Math.max(0, Math.min(out.height - 1, Math.round(y)));
                const i = (py * w + px) * 4;
                // Whole-frame scan: count opaque pixels AND accent-colored
                // pixels (the countdown's accent #ff4d4d = rgb(255,77,77):
                // high red, low green/blue, opaque). Reporting the accent
                // count + a representative accent pixel lets the spec assert
                // "renders accent-colored content" without depending on where
                // a single glyph stroke lands (the numeral's exact center can
                // fall in the "3"'s transparent hollow).
                let nonTransparent = 0;
                let maxA = 0;
                let accentCount = 0;
                let ar = 0;
                let ag = 0;
                let ab = 0;
                for (let j = 0; j < buf.length; j += 4) {
                  const r = buf[j]!;
                  const g = buf[j + 1]!;
                  const b = buf[j + 2]!;
                  const a = buf[j + 3]!;
                  if (a > 0) nonTransparent++;
                  if (a > maxA) maxA = a;
                  if (a === 255 && r > 180 && g < 150 && b < 150) {
                    if (accentCount === 0) {
                      ar = r;
                      ag = g;
                      ab = b;
                    }
                    accentCount++;
                  }
                }
                return {
                  r: buf[i] ?? 0,
                  g: buf[i + 1] ?? 0,
                  b: buf[i + 2] ?? 0,
                  a: buf[i + 3] ?? 0,
                  w,
                  h: out.height,
                  nonTransparent,
                  maxA,
                  accentCount,
                  accentR: ar,
                  accentG: ag,
                  accentB: ab,
                };
              };
              // Prefer the app root (the live presented tree). If it reads all-
              // transparent, fall back to the compositor's own stage container —
              // a divergence localises the bug (root-vs-container extract).
              const root = readFrom(app.stage);
              if (root.nonTransparent > 0) return root;
              return readFrom(compositor.stage);
            },
            // Preview-sw conformance: report the active clip's decode source +
            // sprite straight off the live Compositor.
            activeClipProbe: (layerId?: string) =>
              compositor.activeClipProbe(layerId),
            // Preview conformance: encode the current composited frame and
            // return the exact clip-frame identity bound during that same
            // capture. Ring bounds alone cannot establish what was painted.
            captureFrame: async (layerId?: string): Promise<PreviewFrameCapture> => {
              const { width: W, height: H } = logicalSize();
              // Re-composite + render so the freshly-decoded frame is on the
              // framebuffer before the read (mirrors sampleComposite).
              const positionUs = engine.positionUs();
              compositor.compositeFrame(positionUs);
              app.renderer.render(app.stage);
              const clip = compositor.activeClipProbe(layerId);
              const { presentedCompositeCount } = compositor.presentationSnapshot();
              const out = app.renderer.extract.pixels({
                target: app.stage,
                frame: new Rectangle(0, 0, W, H),
                // Conformance PNGs are composition-sized at every playback
                // resolution — a gate must not read a preview performance knob.
                resolution: 1,
              });
              const canvas = new OffscreenCanvas(out.width, out.height);
              const ctx = canvas.getContext("2d");
              if (!ctx) throw new Error("capturePng: no 2d context");
              ctx.putImageData(
                new ImageData(
                  new Uint8ClampedArray(out.pixels),
                  out.width,
                  out.height,
                ),
                0,
                0,
              );
              const blob = await canvas.convertToBlob({ type: "image/png" });
              const buf = await blob.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let binary = "";
              for (let i = 0; i < bytes.byteLength; i++) {
                binary += String.fromCharCode(bytes[i]!);
              }
              return {
                pngBase64: btoa(binary),
                positionUs,
                presentedCompositeCount,
                clip,
              };
            },
            resourceProbe: () => ({
              generation: resourceGeneration,
              nativePositionUs: viewer?.positionUs() ?? null,
              engineStats: viewer?.stats() ?? null,
              tickPositionUs: engine.tickPositionUs(),
              playing: engine.isPlaying(),
              positionUs: engine.positionUs(),
              ...compositor.presentationSnapshot(),
            }),
            visibleSourceTimeUs: (layerId?: string) =>
              viewer?.positionUs() ?? compositor.activeClipProbe(layerId)?.boundFramePtsUs ?? null,
            // Playback bench: read the product's OWN per-frame accounting
            // (dropped frames, per-clip rings, HW handoff barrier) rather than
            // having the driver recompute frame timing from outside.
            perfSnapshot: () => compositor.getPerfSnapshot(),
          });
        });
      }

      const restoreUs = engine.positionUs();
      compositor.setAnchorTime(restoreUs);
      compositor.compositeFrame(restoreUs);
      setInitializing(false);
    },
    [previewDecodableOf],
  );

  useEffect(() => {
    const compositor = compositorRef.current;
    const app = applicationRef.current;
    if (!visible) engineRef.current?.resetViewer();
    compositor?.setPresentationVisible(visible);
    if (app) setPixiPresentationVisible(app, visible);
  }, [visible]);

  // A Standard switch (from the card's own button or the settings panel) or
  // the ffmpeg component finishing load can change whether a given media is
  // decodable — but `unsupportedIds` must be updated ONLY by the Compositor's
  // `onUnsupported` callback: a direct `setUnsupportedIds` here races it and
  // can permanently hide the card for a still-unsupported clip. Request a
  // re-composite instead; the Compositor re-resolves every on-screen clip
  // and fires exactly once if membership actually changed.
  useEffect(() => {
    compositorRef.current?.scheduleRepaint();
  }, [decodeEngine, decodeComponentAvailable]);

  // Playback resolution can change mid-session, and drives BOTH halves of the
  // setting from this one subscription: the decode side (fewer pixels shipped
  // over IPC) and the raster side (fewer pixels drawn). Subscribed to the store
  // DIRECTLY rather than read through a hook: a re-render is the wrong
  // response — the pool hands the new divisor to every live `FfmpegSource`,
  // which re-opens its transport in place keeping the ring, and the renderer
  // resize keeps every logical coordinate put, so playback continues without a
  // rebuild or a black frame. Neither target may exist yet (async onInit);
  // `handleInit` seeds both itself in that case.
  useEffect(() => {
    return useAppSettingsStore.subscribe((s) => {
      compositorRef.current?.setPlaybackScaleDiv(
        playbackScaleDiv(s.settings.playback_resolution),
      );
      const app = applicationRef.current;
      const logical = logicalSizeRef.current;
      if (app && logical) {
        applyPreviewFit(app, logical, s.settings.playback_resolution, hostBoxRef.current);
      }
    });
  }, []);

  // The view's own changes. `fit` is NOT one of them: it is written from
  // inside `applyPreviewFit` by whatever geometry change is already applying,
  // so re-entering here would re-apply the same box a second time.
  useEffect(() => usePreviewViewStore.subscribe((view, previous) => {
    if (view.zoom === previous.zoom && view.pan === previous.pan) return;
    const app = applicationRef.current;
    const logical = logicalSizeRef.current;
    if (app && logical) {
      applyPreviewFit(app, logical, useAppSettingsStore.getState().settings.playback_resolution,
        hostBoxRef.current, view.zoom !== previous.zoom);
    }
  }), []);

  // Re-applies size + fraction together (why: `applyPreviewFit`). No-ops while
  // the pixel dimensions are unchanged — Pixi compares them.
  const compositionWidth = composition?.width;
  const compositionHeight = composition?.height;
  useEffect(() => {
    const app = applicationRef.current;
    if (!app || compositionWidth === undefined || compositionHeight === undefined)
      return;
    const logical = { width: compositionWidth, height: compositionHeight };
    logicalSizeRef.current = logical;
    applyPreviewFit(
      app,
      logical,
      useAppSettingsStore.getState().settings.playback_resolution,
      hostBoxRef.current,
    );
    // The renderer alone is not enough: the Compositor sizes the transition RT
    // pool and each ImageOverlaySprite's decode cap off its own copy.
    compositorRef.current?.setCompositionSize(compositionWidth, compositionHeight);
  }, [compositionWidth, compositionHeight]);

  // Forward summary updates — and a change of RENDER TARGET — to the
  // Compositor without remounting the Application. `setProject` rebuilds the
  // node from scratch when the id changes: every sprite, mixer and decode
  // session belonged to the composition being left. The size effect above is
  // declared first, so the Compositor already knows the new frame size by the
  // time the node is built against it.
  useEffect(() => {
    if (!compositorRef.current) return;
    engineRef.current?.projectChanged();
    compositorRef.current.setProject(summary, targetId);
    const t = engineRef.current?.positionUs() ?? 0;
    compositorRef.current.setAnchorTime(t);
    compositorRef.current.compositeFrame(t);
  }, [summary, targetId, composition, mediaById]);

  // A project Motif edited, updated or gone changes the render catalog (via the
  // async motifs:changed → syncProjectMotifsFromBackend → setProjectMotifs chain). We
  // subscribe to the catalog CHANGE-NOTIFIER rather than the raw backend event so
  // we refresh only AFTER `setProjectMotifs` has landed the new manifests in the
  // catalog and bumped its revision — subscribing to the raw event races the
  // async re-sync and re-captures stale source. Refresh the live Motif sprites
  // against the fresh catalog + recapture at the current playhead. The
  // compositor may not be initialized yet (async onInit) — read the ref live
  // and bail if absent.
  useEffect(() => {
    return subscribeMotifCatalog(() => {
      const c = compositorRef.current;
      if (!c) return;
      c.refreshMotifs();
      c.compositeFrame(engineRef.current?.positionUs() ?? 0);
    });
  }, []);

  // A Motif params page previewing a gesture writes pending props into the
  // overlay store instead of the state actor, so no `summary` ever changes and
  // the effect above never fires. Ride the same signal path a catalog change
  // uses — the overlay is folded in at the frame descriptor, so re-arming the
  // sprites and recompositing is all it takes for the new props to reach the
  // canvas (the last bitmap holds until the fresh capture lands, so no flash).
  useEffect(() => {
    return subscribeMotifPreview(() => {
      const c = compositorRef.current;
      if (!c) return;
      c.refreshMotifs();
      c.compositeFrame(engineRef.current?.positionUs() ?? 0);
    });
  }, []);

  // Dispose Compositor + PlaybackEngine on unmount. The library
  // disposes the Application itself.
  useEffect(() => {
    return () => {
      resetUnderrunState();
      if (samplerRef.current) clearPreviewSampler(samplerRef.current);
      samplerRef.current = null;
      if (gizmoProbeRef.current) clearGizmoProbe(gizmoProbeRef.current);
      gizmoProbeRef.current = null;
      canvasRectRef.current?.dispose();
      canvasRectRef.current = null;
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      hostBoxRef.current = null;
      logicalSizeRef.current = null;
      unsubOverridesRef.current?.();
      unsubOverridesRef.current = null;
      unsubTransformOverridesRef.current?.();
      unsubTransformOverridesRef.current = null;
      unsubCropRef.current?.();
      unsubCropRef.current = null;
      engineRef.current?.dispose();
      compositorRef.current?.dispose();
      compositorRef.current = null;
      engineRef.current = null;
      applicationRef.current = null;
      // The device goes with the Application. Slots already pending keep their
      // own probes and still ack — see `SlotFenceQueue.setBackend`.
      setSlotFenceBackend(null);
      // E2E-only: clear the preview bridge so seek/readback hooks don't
      // hold a stale closure over the disposed engine + compositor.
      if (import.meta.env.VITE_WEFTCUT_E2E === "1") {
        void import("../testhook/e2eHook").then(({ clearPreviewBridge }) => {
          clearPreviewBridge();
        });
      }
    };
  }, []);

  if (!composition) {
    return (
      <span className="placeholder" data-testid="pixi-preview-loading">
        Loading project…
      </span>
    );
  }

  // The card is a single overlay: with multiple simultaneously-unsupported
  // clips it targets one representative id (Set iteration order, i.e.
  // first-inserted this composite) — an accepted simplification.
  const unsupportedMediaId = unsupportedIds.values().next().value;

  return (
    <div
      ref={hostRef}
      className="pixi-preview-host"
      style={
        {
          "--pixi-preview-canvas-width": `min(100cqw, ${
            (composition.width / composition.height) * 100
          }cqh)`,
          "--pixi-preview-canvas-height": `min(100cqh, ${
            (composition.height / composition.width) * 100
          }cqw)`,
        } as CSSProperties
      }
    >
      <PixiApplication
        width={composition.width}
        height={composition.height}
        background={0x000000}
        antialias
        // Prefer WebGPU; PixiJS falls back to WebGL, then to the 2D-canvas
        // renderer, which draws no effects, crops or transitions — the
        // status area says so while any is in view (rendererCapability.ts,
        // RendererLimitIndicator). `app.renderer.type` in the init log reads
        // 2 for WebGPU, 1 for WebGL, 4 for canvas.
        preference="webgpu"
        onInit={handleInit}
        className="pixi-preview-canvas"
      />
      {initializing && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          }}
          data-testid="pixi-preview-initializing"
        >
          <div className="preview-spinner" />
        </div>
      )}
      {(import.meta.env.DEV || import.meta.env.VITE_WEFTCUT_E2E === "1") && (
        <PerfTelemetryBridge compositorRef={compositorRef} engineRef={engineRef} />
      )}
      {visible && backgroundExportActive && !suspended && capacityBlocked && (
        <div className="preview-export-capacity" role="status">{t("preview.export_capacity")}</div>
      )}
      {unsupportedMediaId !== undefined && (
        <UnsupportedClipCard mediaId={unsupportedMediaId} />
      )}
    </div>
  );
});
