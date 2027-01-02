// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { createRef, useState, useMemo } from "react";
import type { ExportSettings } from "../render/exportSettings";
import type { ExportState } from "../panels/ExportPanel";
import type { TFunction } from "i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";

import enUS from "../i18n/locales/en-US";
import zhCN from "../i18n/locales/zh-CN";
import { DEFAULT_EXPORT_SETTINGS } from "../render/exportSettings";
import { ROOT_ID, summaryFixture } from "../testing/summaryFixture";
import type { LayerSummary, TrackSummary } from "../ipc";
import type { RunExportInit, RunExportResult } from "../render/worker/runExport";
import type { PreviewSuspendedBy } from "../preview/PreviewSuspendedNotice";

// The export's audio-effect gate, at both of the two sites that run it: the
// audio-only path and the full pipeline. Everything the hook reaches is driven
// through the ONE backend seam (`@/bridge/ipc`'s `invoke`, keyed by channel) and
// the event bridge, which is also how the listener-before-command ordering is
// observed. See ADR 0063.

const bridge = vi.hoisted(() => ({
  /// Channel -> answer. A channel with no entry resolves undefined.
  answers: new Map<string, (args: unknown) => unknown>(),
  /// Every backend call and every listener registration, in order.
  log: [] as string[],
  handlers: new Map<string, Array<(e: { payload: unknown }) => void>>(),
}));

vi.mock("@/bridge/ipc", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    bridge.log.push(`invoke ${cmd}`);
    return bridge.answers.get(cmd)?.(args);
  }),
  convertFileSrc: (p: string) => `weftcut-media://${p}`,
}));

vi.mock("@/bridge/events", () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
    bridge.log.push(`listen ${event}`);
    const list = bridge.handlers.get(event) ?? [];
    list.push(cb);
    bridge.handlers.set(event, list);
    return () => {
      bridge.handlers.set(
        event,
        (bridge.handlers.get(event) ?? []).filter((h) => h !== cb),
      );
    };
  }),
  emit: vi.fn(async () => { }),
}));

vi.mock("@/bridge/path", () => ({
  join: async (...parts: string[]) => parts.join("/"),
}));

vi.mock("@/bridge/window", () => ({
  ProgressBarStatus: { None: 0, Normal: 1, Error: 2 },
  SecondaryWindow: class { },
  getCurrentWindow: () => ({
    isFocused: async () => true,
    setProgressBar: async () => { },
    setTitle: async () => { },
  }),
}));

vi.mock("@/bridge/notification", () => ({
  isPermissionGranted: async () => false,
  requestPermission: async () => "denied",
  sendNotification: () => { },
}));

vi.mock("@/bridge/fs", () => ({
  remove: vi.fn(async () => { }),
  writeFile: async () => { },
}));

vi.mock("@/bridge/shell", () => ({ reveal: async () => { } }));

/// The WebCodecs smoke encode, which jsdom cannot run: a test sets what it
/// answers, and leaves the real one otherwise.
const webcodecsProbe = vi.hoisted(() => ({ answer: null as boolean | null }));
vi.mock("../render/exportCodecProbe", async (importActual) => {
  const actual = await importActual<typeof import("../render/exportCodecProbe")>();
  const smokeEncode: typeof actual.smokeEncode = (...args) =>
    webcodecsProbe.answer === null ? actual.smokeEncode(...args) : Promise.resolve(webcodecsProbe.answer);
  return { ...actual, smokeEncode };
});

/// Resolves a catalog's real copy for a dotted key and interpolates it, so the
/// assertions below read the shipped sentence rather than a stand-in.
const translatorFor = (catalog: unknown) => (key: string, vars?: Record<string, unknown>): string => {
  const raw = key
    .split(".")
    .reduce<unknown>(
      (node, part) =>
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[part]
          : undefined,
      catalog,
    );
  if (typeof raw !== "string") return key;
  return raw.replace(/{{(\w+)}}/g, (_m, name: string) =>
    String(vars?.[name] ?? ""),
  );
};
const translate = translatorFor(enUS);
/// The runner's `t` for a user whose UI is in Chinese.
const translateZh = translatorFor(zhCN);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: "en-US" } }),
}));

import { createExportRunner, queuedExportMessage } from "./exportRunner";
import { EXPORT_AUDIO_MIX_MIB } from "../../shared/export-resources";
import { capabilityOf, RendererCannotDrawError, type RendererCapability } from "../render/rendererCapability";
import { faultJobCode, faultMessage, faultOptions, type ExportFault, type FaultEncoder } from "../../shared/exportFault";
import { ExportFaultError } from "../../shared/exportFaultError";
import goldenJson from "../../../fixtures/export-fault-golden.json";

/** What native/src/export/fault.rs writes for each native kind, and the fault it is. */
const NATIVE = goldenJson as unknown as Array<{ message: string; fault: ExportFault }>;

const GPU = capabilityOf("webgpu", true);
const CANVAS = capabilityOf("canvas", false);

const AUDIO_LAYER: LayerSummary = {
  id: "layer-vo",
  label: null,
  t_start_us: 0,
  t_end_us: 2_000_000,
  kind: "Audio",
  color_hint: "#3c7",
  enabled: true,
  locked: false,
  effects: [],
  params: {
    kind: "Audio",
    media_id: "media-1",
    media_label: "vo.wav",
    src_in_us: 0,
    src_out_us: 2_000_000,
    gain_db: { mode: "Static", value: 0 },
    pan: { mode: "Static", value: 0 },
    fade_in_us: 0,
    fade_out_us: 0,
    mute: false,
    role: "dialogue",
  },
};

const COLOR_LAYER: LayerSummary = {
  id: "layer-bg",
  label: null,
  t_start_us: 0,
  t_end_us: 2_000_000,
  kind: "Color",
  color_hint: "#345",
  enabled: true,
  locked: false,
  effects: [],
  params: {
    kind: "Color",
    color: { mode: "Static", value: { r: 10, g: 20, b: 30, a: 255 } },
    width: 1920,
    height: 1080,
  },
};

function track(id: string, kind: string, layers: LayerSummary[]): TrackSummary {
  return {
    id,
    kind,
    label: id,
    enabled: true,
    locked: false,
    muted: false,
    solo: false,
    role: kind === "Audio" ? "audio-a" : "a-roll",
    transient: false,
    layers,
  };
}

const DENOISE_FAILED = {
  waiting: [],
  failed: [
    {
      layer_id: "layer-vo",
      effect_id: "effect-1",
      kind: "audio.denoise",
      cause: "bake",
      error: "ffmpeg exited 1",
    },
  ],
};
/// The same clip failing one step earlier: its audio could not be read.
const CONFORM_FAILED = {
  waiting: [],
  failed: [{ ...DENOISE_FAILED.failed[0]!, cause: "conform" }],
};
/// The export's error line for a failed audio effect: it names what a person
/// can find (the clip, the effect), and never carries ffmpeg's own words.
const fxFailure = (...names: string[]) => ({
  kind: "error",
  fault: expect.objectContaining({ error: "AudioEffectFailed" }),
  detail: expect.toSatisfy(
    (d: string) => names.every((n) => d.includes(n)) && !d.includes("ffmpeg exited 1"),
  ),
});

function summary(tracks: TrackSummary[]) {
  return summaryFixture({
    root: { duration_us: 2_000_000, tracks },
  });
}

/** What the native side answers when asked which encoder an export would run. */
const ENCODER_ANSWER = { encoder: "libx264", hardware: false, memoryMiB: 300, lowMemoryMiB: 120 };

type ExportHarness = {
  suspendPreview(by: PreviewSuspendedBy): () => void;
  render(opts: RunExportInit): Promise<RunExportResult>;
};
function mount(pipeline = createRef<ExportHarness>(), cap: RendererCapability = GPU, background = true, t = translate) {
  let output = '';
  const controller = new AbortController();
  const states: Array<ExportState | null> = [];
  const encoders: FaultEncoder[] = [];
  const memorySteps: string[][] = [];
  return renderHook(() => {
    const [exportState, setState] = useState<ExportState | null>(null);
    const runner = useMemo(() => createExportRunner({
      render: init => pipeline.current!.render(init),
      suspendPreview: by => pipeline.current?.suspendPreview(by) ?? (() => {}),
      proxyStateRef: { current: new Map() }, decodeProbeMemo: { current: new Map() },
      t: t as TFunction, onState: next => { states.push(next); setState(next); }, cancel: () => controller.abort(), publish: async () => output,
      capability: async () => cap, onEncoder: encoder => { encoders.push(encoder); }, onMemorySteps: steps => { memorySteps.push(steps); },
}), []);
    return {
exportState, runner, controller, states, encoders, memorySteps, runExportWithSettings: async (settings: ExportSettings, path: string, range?: { startUs: number; endUs: number }) => {
        output = path;
        await runner.run({ job_id: 'test', state: 'preparing', filename: 'out.mp4', renderer_token: 'test', agent: false, settings, range: range ?? { startUs: 0, endUs: 2_000_000 }, output_path: path, staging_path: path, encoded_video_path: '/tmp/video.mp4', encoded_audio_path: '/tmp/audio.m4a' }, controller, background);
      }
};
  });
}

describe("exportRunner", () => {
  beforeEach(() => {
    Object.defineProperty(window, 'api', {
      configurable: true, value: {
        resources: {
          planExport: vi.fn(async () => ({ index: 0, alone: false, lean: false })), onExportWaiting: () => () => { }, release: vi.fn(),
        }
      }
    });
    bridge.answers.clear();
    bridge.log.length = 0;
    bridge.handlers.clear();
    bridge.answers.set("ensure_export_audio_conform", () => []);
    bridge.answers.set("audio_fx_snapshot", () => ({}));
    bridge.answers.set("export_video_encoder", () => ENCODER_ANSWER);
  });

  it.each([
    ['success', true, false], ['success', false, false], ['sink failure', true, false],
    ['worker failure', true, false], ['finish failure', true, false], ['mux failure', true, false],
    // Admitted alone, the export holds the memory the preview would take.
    ['success', true, true],
  ] as const)("yields for encoder admission and keeps the foreground hold through encoding: %s (beta: %s, alone: %s)", async (outcome, background, alone) => {
    const project = summary([track("track-v", "Video", [COLOR_LAYER])]);
    const { useProjectStore } = await import("../state/projectStore");
    act(() => { useProjectStore.getState().apply(project); });
    bridge.answers.set("project_summary", () => project);
    let suspended = false;
    const suspendedBy: string[] = [];
    const restore = vi.fn(() => { suspended = false; });
    // Each stage records whether the preview was held when it ran; an expect
    // thrown inside a stage would read as that stage failing.
    const stages: Array<[string, boolean]> = [];
    const reach = (stage: string) => { stages.push([stage, suspended]); };
    const pipeline = createRef<ExportHarness>();
    pipeline.current = {
      suspendPreview: (by: string) => { suspended = true; suspendedBy.push(by); return restore; },
      render: async () => {
        reach('render');
        if (outcome === 'worker failure') throw new Error('worker failed');
        return { framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 };
      },
    } as unknown as ExportHarness;
    bridge.answers.set("export_video_sink_start", () => {
      reach('sink_start');
      // Reproduce the CI ledger: 4 retained preview decoders reserve 764 of
      // 921 MiB. The encoder cannot acquire its 192 MiB until preview yields.
      if (!suspended) throw new Error('Resources are busy');
      if (outcome === 'sink failure') throw new Error('encoder failed');
    });
    bridge.answers.set("export_video_sink_finish", () => {
      reach('sink_finish');
      if (outcome === 'finish failure') throw new Error('finish failed');
    });
    bridge.answers.set("export_video_sink_cancel", () => { reach('sink_cancel'); });
    bridge.answers.set("mux_export", () => {
      reach('mux');
      if (outcome === 'mux failure') throw new Error('mux failed');
    });
    if (alone) vi.mocked(window.api.resources.planExport).mockImplementation(async () => ({ index: 0, alone: true, lean: false }));
    const { result } = mount(pipeline, GPU, background);
    await act(async () => {
      await result.current.runExportWithSettings({
        ...DEFAULT_EXPORT_SETTINGS, encoderEngine: 'native', includeVideo: true,
        audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false },
      }, '/out/movie.mp4');
    });
    // Admission runs with the preview yielded; encoding keeps the hold in the
    // foreground only, and only a failed render cancels the started sink.
    const held = !background || alone;
    const encoded: Array<[string, boolean]> = [['sink_start', true], ['render', held], ['sink_finish', held], ['mux', held]];
    expect(stages).toEqual({
      'success': encoded,
      'sink failure': encoded.slice(0, 1),
      'worker failure': [...encoded.slice(0, 2), ['sink_cancel', held]],
      'finish failure': encoded.slice(0, 3),
      'mux failure': encoded,
    }[outcome]);
    expect(result.current.exportState?.kind).toBe(outcome === 'success' ? 'complete' : 'error');
    expect(restore).toHaveBeenCalledOnce();
    // The surface names who holds the preview; an export says so.
    expect(suspendedBy).toEqual(["export"]);
    expect(suspended).toBe(false);
  });

  // Main aborts the run, then stops the native stages; the stage in flight
  // answers with the stop's error.
  it.each(["export_project_audio_only", "export_video_sink_start", "export_video_sink_finish", "mux_export"])(
    "a cancel that stops %s reports no failure and asks no fallback question", async (stage) => {
      const project = summary([track("track-v", "Video", [COLOR_LAYER]), track("track-a", "Audio", [AUDIO_LAYER])]);
      const { useProjectStore } = await import("../state/projectStore");
      act(() => useProjectStore.getState().apply(project));
      bridge.answers.set("project_summary", () => project);
      bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
      bridge.answers.set("export_project_audio_only", () => true);
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const pipeline = createRef<ExportHarness>();
      pipeline.current = { suspendPreview: () => () => { }, render: async () => ({ framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 }) } as unknown as ExportHarness;
      const { result } = mount(pipeline);
      bridge.answers.set(stage, () => {
        result.current.controller.abort();
        throw new Error("export cancelled");
      });
      try {
        await act(async () => result.current.runExportWithSettings({
          ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "auto", includeVideo: true,
          audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: true },
        }, "/out/movie.mp4"));
        expect(bridge.log).toContain(`invoke ${stage}`);
        expect(result.current.states.filter(s => s?.kind === "error")).toEqual([]);
        expect(result.current.exportState).toBeNull();
        expect(confirm).not.toHaveBeenCalled();
      } finally { confirm.mockRestore(); }
    });

  it("a mux behind a running derivative reads queued, names it, and returns to finalizing", async () => {
    const project = summary([track("track-v", "Video", [COLOR_LAYER])]);
    const { useProjectStore } = await import("../state/projectStore");
    act(() => useProjectStore.getState().apply(project));
    bridge.answers.set("project_summary", () => project);
    const pipeline = createRef<ExportHarness>();
    pipeline.current = { suspendPreview: () => () => { }, render: async () => ({ framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 }) } as unknown as ExportHarness;
    const { result } = mount(pipeline);
    const wait = (payload: unknown) => act(async () => { for (const handler of bridge.handlers.get("export:mux_wait") ?? []) handler({ payload }); });
    const holders = [{ kind: "proxy", media_id: "m-1", mib: 900, threads: 2 }];
    let finishMux: (() => void) | undefined;
    bridge.answers.set("mux_export", () => new Promise<void>((resolve) => { finishMux = resolve; }));
    let run!: Promise<unknown>;
    act(() => {
      run = result.current.runExportWithSettings({
        ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native", includeVideo: true,
        audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false },
      }, "/out/movie.mp4");
    });
    await act(async () => { await vi.waitFor(() => expect(finishMux).toBeDefined()); });
    await wait({ waiting: true, holders });
    expect(result.current.exportState).toMatchObject({ kind: "preparing", queued: { reason: "busy", holders }, onCancel: expect.any(Function),
      message: "Waiting for proxy generation to finish; the file is written automatically" });
    await wait({ waiting: false });
    expect(result.current.exportState).toMatchObject({ kind: "finalizing", step: "mux" });
    await act(async () => { finishMux!(); await run; });
    expect(result.current.exportState?.kind).toBe("complete");
    expect(bridge.handlers.get("export:mux_wait") ?? []).toHaveLength(0);
  });

  it("retains encoded files after mux failure and retries only mux, then cleans up", async () => {
    const project = summary([track("track-v", "Video", [COLOR_LAYER])]);
    const { useProjectStore } = await import("../state/projectStore");
    const { remove } = await import("@/bridge/fs");
    vi.mocked(remove).mockClear();
    act(() => useProjectStore.getState().apply(project));
    bridge.answers.set("project_summary", () => project);
    const encode = vi.fn(async () => ({ framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 }));
    const pipeline = createRef<ExportHarness>();
    pipeline.current = { suspendPreview: () => () => { }, render: encode } as unknown as ExportHarness;
    const mux = vi.fn().mockRejectedValueOnce(new Error("Resources are busy")).mockResolvedValue(undefined);
    bridge.answers.set("mux_export", mux);
    const { result } = mount(pipeline);
    await act(async () => result.current.runExportWithSettings({
      ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native", includeVideo: true,
      audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false },
    }, "/out/movie.mp4"));
    expect(result.current.exportState).toMatchObject({ kind: "error", onRetry: expect.any(Function) });
    expect(remove).not.toHaveBeenCalled();
    const failed = result.current.exportState;
    if (failed?.kind !== "error" || !("onRetry" in failed)) throw new Error("retry missing");
    await act(async () => { await (failed.onRetry as () => Promise<void>)(); });
    expect(result.current.exportState?.kind).toBe("complete");
    expect(encode).toHaveBeenCalledOnce();
    expect(bridge.log.filter(c => c === "invoke export_video_sink_start")).toHaveLength(1);
    expect(mux).toHaveBeenCalledTimes(2);
    expect(mux.mock.calls[0]).toEqual(mux.mock.calls[1]);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("prepares audio once beside the video and preserves it through repeated mux failures and discard", async () => {
    const project = summary([track("track-v", "Video", [COLOR_LAYER]), track("track-a", "Audio", [AUDIO_LAYER])]);
    const { useProjectStore } = await import("../state/projectStore");
    const { remove } = await import("@/bridge/fs");
    vi.mocked(remove).mockClear();
    act(() => useProjectStore.getState().apply(project));
    bridge.answers.set("project_summary", () => project);
    bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
    const audio = vi.fn(() => true);
    bridge.answers.set("export_project_audio_only", audio);
    const encode = vi.fn(async () => {
      expect(audio).toHaveBeenCalledOnce();
      return { framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 };
    });
    const mux = vi.fn().mockRejectedValue(new Error("disk full"));
    bridge.answers.set("mux_export", mux);
    const pipeline = createRef<ExportHarness>();
    pipeline.current = { suspendPreview: () => () => { }, render: encode } as unknown as ExportHarness;
    const { result } = mount(pipeline);
    const settings = {
      ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native" as const, includeVideo: true,
      audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: true }
    };
    await act(async () => result.current.runExportWithSettings(settings, "/out/movie.mp4"));
    const failed = result.current.exportState;
    if (failed?.kind !== "error" || !failed.onRetry || !failed.onDiscard) throw new Error("retry missing");
    await act(async () => { await failed.onRetry!(); });
    await act(async () => { await result.current.runExportWithSettings(settings, "/out/other.mp4"); });
    expect(encode).toHaveBeenCalledOnce();
    expect(audio).toHaveBeenCalledOnce();
    expect(mux).toHaveBeenCalledTimes(2);
    expect(mux.mock.calls[0]![0]).toMatchObject({ audioRequired: true });
    expect(remove).not.toHaveBeenCalled();
    await act(async () => { await failed.onDiscard!(); });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(result.current.exportState).toBeNull();
    await act(async () => { await failed.onRetry!(); });
    expect(mux).toHaveBeenCalledTimes(2);
  });

  it("a failed audio mix stops the video it runs beside and is the failure reported", async () => {
    const project = summary([track("track-v", "Video", [COLOR_LAYER]), track("track-a", "Audio", [AUDIO_LAYER])]);
    const { useProjectStore } = await import("../state/projectStore");
    const { remove } = await import("@/bridge/fs");
    vi.mocked(remove).mockClear();
    act(() => useProjectStore.getState().apply(project));
    bridge.answers.set("project_summary", () => project);
    bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
    let failAudio: (() => void) | undefined;
    bridge.answers.set("export_project_audio_only", () => new Promise((_, reject) => { failAudio = () => reject(new Error("audio encoder failed")); }));
    const mux = vi.fn();
    bridge.answers.set("mux_export", mux);
    // The video renders until its signal stops it.
    const render = vi.fn((init: { signal: AbortSignal }) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("export cancelled")), { once: true });
      failAudio!();
    }));
    const pipeline = createRef<ExportHarness>();
    pipeline.current = { suspendPreview: () => () => { }, render } as unknown as ExportHarness;
    const { result } = mount(pipeline);
    await act(async () => result.current.runExportWithSettings({
      ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native", includeVideo: true,
      audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: true },
    }, "/out/movie.mp4"));
    expect(render).toHaveBeenCalledOnce();
    expect(result.current.exportState).toMatchObject({ kind: "error", fault: { error: "ExportFailed", detail: "audio mix: audio encoder failed" } });
    expect(mux).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("gates the audio-only export and names the layer and the effect", async () => {
    bridge.answers.set("project_summary", () =>
      summary([track("track-a", "Audio", [AUDIO_LAYER])]),
    );
    bridge.answers.set("ensure_export_audio_fx", () => DENOISE_FAILED);
    const { result } = mount();

    await act(async () => {
      await result.current.runExportWithSettings(
        { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true },
        "/out/mix.m4a",
      );
    });

    await waitFor(() => {
      expect(result.current.exportState).toEqual(fxFailure("Denoise", "vo.wav"));
    });
    // Failures never fall back to the raw conform (spec Decision 9): the mix
    // must not run at all.
    expect(bridge.log).not.toContain("invoke export_project_audio_only");
  });

  it("says a clip's audio could not be read in its own words, apart from a failed effect", async () => {
    bridge.answers.set("project_summary", () =>
      summary([track("track-a", "Audio", [AUDIO_LAYER])]),
    );
    const detailFor = async (answer: unknown): Promise<string> => {
      bridge.answers.set("ensure_export_audio_fx", () => answer);
      const { result, unmount } = mount();
      await act(async () => {
        await result.current.runExportWithSettings(
          { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true },
          "/out/mix.m4a",
        );
      });
      await waitFor(() => expect(result.current.exportState?.kind).toBe("error"));
      const state = result.current.exportState as { detail: string };
      unmount();
      return state.detail;
    };
    const conform = await detailFor(CONFORM_FAILED);
    expect(conform).toContain("vo.wav");
    expect(conform).not.toContain("ffmpeg exited 1");
    expect(conform).not.toBe(await detailFor(DENOISE_FAILED));
  });

  // A bake completing between the command and the registration would never be
  // seen, and the wait would hang.
  it("registers the status listener before asking for the gate", async () => {
    bridge.answers.set("project_summary", () =>
      summary([track("track-a", "Audio", [AUDIO_LAYER])]),
    );
    bridge.answers.set("ensure_export_audio_fx", () => DENOISE_FAILED);
    const { result } = mount();

    await act(async () => {
      await result.current.runExportWithSettings(
        { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true },
        "/out/mix.m4a",
      );
    });

    const listenAt = bridge.log.lastIndexOf("listen audio_fx:status");
    const ensureAt = bridge.log.indexOf("invoke ensure_export_audio_fx");
    expect(listenAt).toBeGreaterThanOrEqual(0);
    expect(ensureAt).toBeGreaterThan(listenAt);
  });

  // The full pipeline runs the same gate after its own conform wait; the error
  // stops it before a single frame is encoded.
  it("gates the full export too", async () => {
    bridge.answers.set("project_summary", () =>
      summary([
        track("track-v", "Video", [COLOR_LAYER]),
        track("track-a", "Audio", [AUDIO_LAYER]),
      ]),
    );
    bridge.answers.set("ensure_export_audio_fx", () => DENOISE_FAILED);
    const { result } = mount();
    // The video path reads the store, not the command, for its own gate.
    const { useProjectStore } = await import("../state/projectStore");
    act(() => {
      useProjectStore
        .getState()
        .apply(
          summary([
            track("track-v", "Video", [COLOR_LAYER]),
            track("track-a", "Audio", [AUDIO_LAYER]),
          ]),
        );
    });

    await act(async () => {
      await result.current.runExportWithSettings(
        { ...DEFAULT_EXPORT_SETTINGS, includeVideo: true, includeAudio: true },
        "/out/movie.mp4",
      );
    });

    await waitFor(() => {
      expect(result.current.exportState).toEqual(fxFailure("Denoise", "vo.wav"));
    });
    expect(bridge.log).toContain("invoke ensure_export_audio_conform");
    expect(bridge.log).not.toContain("invoke export_video_sink_start");
  });

  // Issue 21: right after import a quick proxy holds the only CPU slot. A
  // fresh audio claim waited 15 s behind it and failed the export busy; the
  // mix must instead run under the export's admitted plan.
  describe("the audio mix borrows the export's admitted plan", () => {
    function recordPlans() {
      const plans: Array<{ id: string; options: number[] }> = [];
      const waiters = new Set<(event: { id: string } & Record<string, unknown>) => void>();
      let admit = () => { };
      const held = new Promise<void>((resolve) => { admit = resolve; });
      Object.assign(window.api.resources, {
        onExportWaiting: (cb: (event: { id: string } & Record<string, unknown>) => void) => { waiters.add(cb); return () => waiters.delete(cb); },
        planExport: vi.fn(async (request: { id: string; options: number[] }) => {
          plans.push(request);
          bridge.log.push(`plan ${request.options.join(",")}`);
          return { index: 0, alone: false, lean: false };
        }),
      });
      /// The next plan request blocks, queued behind a quick proxy, until `admit`.
      const blockNext = () => {
        vi.mocked(window.api.resources.planExport).mockImplementationOnce(async (request: { id: string; options: number[] }) => {
          plans.push(request);
          bridge.log.push(`plan ${request.options.join(",")}`);
          for (const cb of waiters) cb({ id: request.id, kind: "blocked", reason: "busy", requestedMiB: request.options[0]!, availableMiB: 0, workMiB: 512, revision: 1,
            holders: [{ kind: "quick_proxy", media_id: "media-2", mib: 128, threads: 1 }] });
          await held;
          return { index: 0, alone: false, lean: false };
        });
      };
      return { plans, blockNext, admit: () => admit() };
    }

    it("mixes a full export's audio under its working-set plan, after admission", async () => {
      const project = summary([track("track-v", "Video", [COLOR_LAYER]), track("track-a", "Audio", [AUDIO_LAYER])]);
      const { useProjectStore } = await import("../state/projectStore");
      act(() => useProjectStore.getState().apply(project));
      bridge.answers.set("project_summary", () => project);
      bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
      const audio = vi.fn((_args: unknown) => true);
      bridge.answers.set("export_project_audio_only", audio);
      const { plans } = recordPlans();
      const pipeline = createRef<ExportHarness>();
      pipeline.current = { suspendPreview: () => () => { }, render: async () => ({ framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 }) } as unknown as ExportHarness;
      const { result } = mount(pipeline);
      await act(async () => result.current.runExportWithSettings({
        ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native", includeVideo: true,
        audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: true },
      }, "/out/movie.mp4"));
      expect(result.current.exportState?.kind).toBe("complete");
      expect(audio).toHaveBeenCalledOnce();
      const workingSet = plans.at(-1)!;
      expect(audio.mock.calls[0]![0]).toMatchObject({ finalizationToken: workingSet.id });
      expect(bridge.log.indexOf(`plan ${workingSet.options.join(",")}`)).toBeLessThan(bridge.log.indexOf("invoke export_project_audio_only"));
      expect(Math.min(...workingSet.options)).toBeGreaterThanOrEqual(EXPORT_AUDIO_MIX_MIB);
    });

    it("queues an audio-only export for its plan, then mixes under it", async () => {
      bridge.answers.set("project_summary", () => summary([track("track-a", "Audio", [AUDIO_LAYER])]));
      bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
      const audio = vi.fn((_args: unknown) => true);
      bridge.answers.set("export_project_audio_only", audio);
      const { plans, blockNext, admit } = recordPlans();
      blockNext();
      const { result } = mount();
      let run!: Promise<void>;
      act(() => { run = result.current.runExportWithSettings({ ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true }, "/out/mix.m4a"); });
      await waitFor(() => expect(result.current.exportState).toMatchObject({
        kind: "preparing", queued: { reason: "busy", holders: [{ kind: "quick_proxy" }] },
        message: "Waiting for proxy generation to finish; the export starts automatically",
      }));
      expect(audio).not.toHaveBeenCalled();
      await act(async () => { admit(); await run; });
      expect(plans).toEqual([expect.objectContaining({ options: [EXPORT_AUDIO_MIX_MIB] })]);
      expect(audio.mock.calls[0]![0]).toMatchObject({ finalizationToken: plans[0]!.id });
      expect(window.api.resources.release).toHaveBeenCalledWith(plans[0]!.id);
      expect(result.current.exportState?.kind).toBe("complete");
    });
  });

  it("lets an export with nothing to bake through the gate", async () => {
    bridge.answers.set("project_summary", () =>
      summary([track("track-a", "Audio", [AUDIO_LAYER])]),
    );
    bridge.answers.set("ensure_export_audio_fx", () => ({
      waiting: [],
      failed: [],
    }));
    bridge.answers.set("export_project_audio_only", () => true);
    const { result } = mount();

    await act(async () => {
      await result.current.runExportWithSettings(
        { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true },
        "/out/mix.m4a",
      );
    });

    await waitFor(() => {
      expect(result.current.exportState?.kind).toBe("complete");
    });
  });

  // `ROOT_ID` is what the gate windows against, so a fixture that lost the root
  // would silently gate an empty range instead.
  it("windows the gate over the whole root composition", async () => {
    const calls: unknown[] = [];
    bridge.answers.set("project_summary", () =>
      summary([track("track-a", "Audio", [AUDIO_LAYER])]),
    );
    bridge.answers.set("ensure_export_audio_fx", (args) => {
      calls.push(args);
      return DENOISE_FAILED;
    });
    const { result } = mount();

    await act(async () => {
      await result.current.runExportWithSettings(
        { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true },
        "/out/mix.m4a",
      );
    });

    expect(calls).toEqual([{ startUs: 0, endUs: 2_000_000 }]);
    expect(summary([]).compositions[ROOT_ID]).toBeDefined();
  });

  // Spec D1 on a host without WebGPU or WebGL2: the canvas fallback draws no
  // effects, so a frame that holds one is refused with the typed reason, and a
  // plain frame renders as before.
  describe("on the canvas renderer", () => {
    const DARK: LayerSummary = { ...COLOR_LAYER, id: "layer-dark", t_start_us: 1_000_000, effects: [{ id: "fx-1", kind: "brightness", enabled: true, params: {} }] };
    const CROPPED: LayerSummary = { ...COLOR_LAYER, id: "layer-crop", kind: "VideoClip", t_start_us: 1_000_000, params: { kind: "VideoClip", crop: { x: 0.1, y: 0, w: 0.9, h: 1 } } as never };
    type RunOpts = RunExportInit;
    function stillsPreview(rendered: number[], runs: RunOpts[] = []) {
      const pipeline = createRef<ExportHarness>();
      pipeline.current = {
        suspendPreview: () => () => { },
        render: async (opts: RunOpts) => {
          rendered.push(opts.startUs!);
          runs.push(opts);
          opts.onStill?.({ index: 0, tUs: opts.startUs!, width: 640, height: 360, jpeg: new ArrayBuffer(4) });
          return { framesEncoded: 1, totalFrames: 1, fpsNum: 30, fpsDen: 1 };
        },
      } as unknown as ExportHarness;
      return pipeline;
    }
    async function load(project: ReturnType<typeof summary>) {
      const { useProjectStore } = await import("../state/projectStore");
      act(() => { useProjectStore.getState().apply(project); });
      bridge.answers.set("project_summary", () => project);
    }

    it("render_frames refuses a frame with an effect layer, before rendering any", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      const rendered: number[] = [];
      const { result } = mount(stillsPreview(rendered), CANVAS);
      const err = await result.current.runner.runStills({ times_us: [500_000, 1_500_000], width: 640, settings: DEFAULT_EXPORT_SETTINGS }, new AbortController().signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RendererCannotDrawError);
      // Effects are all it lacks, so the refusal offers to look without them.
      expect((err as RendererCannotDrawError).fault).toEqual({
        error: "RendererCannotDraw", renderer: "canvas", missing: ["effects"], layer_ids: ["layer-dark"], needs: "WebGPU or WebGL2", t_us: [1_500_000],
        options: [{ action: "render_without_effects", tool: "render_frames", without: ["effects"] }],
      });
      expect((err as Error).message).toContain("layer-dark");
      expect((err as Error).message).toContain('without: ["effects"]');
      expect(rendered).toEqual([]);
    });

    it("render_frames holds the preview as the agent until it answers, rendered or refused", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      // A plain frame, then one this renderer refuses.
      for (const times_us of [[500_000], [1_500_000]]) {
        const held: string[] = [];
        const pipeline = stillsPreview([]);
        pipeline.current!.suspendPreview = (by) => { held.push(by); return () => { held.push("restored"); }; };
        const { result } = mount(pipeline, CANVAS);
        await result.current.runner.runStills({ times_us, width: 640, settings: DEFAULT_EXPORT_SETTINGS }, new AbortController().signal).catch(() => { });
        expect(held).toEqual(["agent", "restored"]);
      }
    });

    it("render_frames without effects draws with effects off and marks the frames that held one", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      const rendered: number[] = [];
      const runs: RunOpts[] = [];
      const { result } = mount(stillsPreview(rendered, runs), CANVAS);
      const frames = await result.current.runner.runStills({ times_us: [500_000, 1_500_000], width: 640, settings: DEFAULT_EXPORT_SETTINGS, without: ["effects"] }, new AbortController().signal);
      expect(rendered).toEqual([500_000, 1_500_000]);
      expect(runs.map((r) => r.stills)).toEqual([{ width: 640, effects: false }, { width: 640, effects: false }]);
      expect(frames.map((f) => [f.t_us, f.omitted])).toEqual([[500_000, undefined], [1_500_000, ["effects"]]]);
    });

    it("render_frames without effects still refuses a crop, and offers no without", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK]), track("track-c", "Video", [CROPPED])]));
      for (const without of [["effects" as const], undefined]) {
        const rendered: number[] = [];
        const { result } = mount(stillsPreview(rendered), CANVAS);
        const err = await result.current.runner.runStills({ times_us: [1_500_000], width: 640, settings: DEFAULT_EXPORT_SETTINGS, ...(without ? { without } : {}) }, new AbortController().signal).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RendererCannotDrawError);
        const fault = (err as RendererCannotDrawError).fault;
        expect(fault).toMatchObject({ error: "RendererCannotDraw", missing: without ? ["crop"] : ["effects", "crop"] });
        expect(fault).not.toHaveProperty("options");
        expect((err as Error).message).not.toContain("without:");
        expect(rendered).toEqual([]);
      }
    });

    it("render_frames without effects on a GPU host still skips them, labelled", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      const runs: RunOpts[] = [];
      const { result } = mount(stillsPreview([], runs), GPU);
      const frames = await result.current.runner.runStills({ times_us: [1_500_000], width: 640, settings: DEFAULT_EXPORT_SETTINGS, without: ["effects"] }, new AbortController().signal);
      expect(runs[0]!.stills).toEqual({ width: 640, effects: false });
      expect(frames[0]!.omitted).toEqual(["effects"]);
    });

    it("render_frames renders a plain frame", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      const rendered: number[] = [];
      const runs: RunOpts[] = [];
      const { result } = mount(stillsPreview(rendered, runs), CANVAS);
      const frames = await result.current.runner.runStills({ times_us: [500_000], width: 640, settings: DEFAULT_EXPORT_SETTINGS }, new AbortController().signal);
      expect(frames.map((f) => f.t_us)).toEqual([500_000]);
      expect(frames[0]).not.toHaveProperty("omitted");
      expect(rendered).toEqual([500_000]);
      expect(runs[0]!.stills).toEqual({ width: 640 });
    });

    it("an export whose range holds an effect fails before encoding, typed", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER, DARK])]));
      const { result } = mount(stillsPreview([]), CANVAS);
      await act(async () => {
        await result.current.runExportWithSettings({ ...DEFAULT_EXPORT_SETTINGS, includeVideo: true, audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false } }, "/out/movie.mp4");
      });
      expect(result.current.exportState).toMatchObject({ kind: "error", fault: { error: "RendererCannotDraw", layer_ids: ["layer-dark"] } });
      expect(bridge.log).not.toContain("invoke export_video_sink_start");
    });

    it("an auto export without WebGL encodes with WebCodecs, not the native sink", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER])]));
      const runs: RunOpts[] = [];
      const { result } = mount(stillsPreview([], runs), CANVAS);
      await act(async () => {
        await result.current.runExportWithSettings({ ...DEFAULT_EXPORT_SETTINGS, codec: "h264", includeVideo: true, audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false } }, "/out/movie.mp4");
      });
      expect(bridge.log).not.toContain("invoke export_video_sink_start");
      expect(runs).toHaveLength(1);
      expect(runs[0]!.nativeSinkPixFmt).toBeUndefined();
      expect(runs[0]!.encoderConfig?.codec).toMatch(/^avc1\./);
      await waitFor(() => expect(result.current.exportState?.kind).toBe("complete"));
      // The job names the engine; WebCodecs never says which encoder or whether it is hardware.
      expect(result.current.encoders).toEqual([{ engine: "webcodecs", name: null, hardware: null }]);
    });

    it("a native pin without WebGL fails naming encoder_engine", async () => {
      await load(summary([track("track-v", "Video", [COLOR_LAYER])]));
      const { result } = mount(stillsPreview([]), CANVAS);
      await act(async () => {
        await result.current.runExportWithSettings({ ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native", includeVideo: true, audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false } }, "/out/movie.mp4");
      });
      expect(result.current.exportState).toMatchObject({ kind: "error", fault: { error: "EncoderUnavailable", option: "encoder_engine" } });
      expect((result.current.exportState as { detail: string }).detail).toContain("encoder_engine");
    });
  });

  // Each failure point reports its kind and the subjects it names; main writes
  // the agent's record from that (`export_job_update { state, fault }` →
  // `recordError`, whose completions exportJobs.test.ts covers) with the
  // shared words used here. The user reads Chinese: the panel's detail is in
  // Chinese, the agent's message in English.
  describe("each failure point reports its kind, in English for the agent whatever the UI language", () => {
    const CJK = /[㐀-鿿]/;
    const VIDEO_ONLY = { ...DEFAULT_EXPORT_SETTINGS, encoderEngine: "native" as const, includeVideo: true, audio: { ...DEFAULT_EXPORT_SETTINGS.audio, include: false } };
    const AUDIO_ONLY = { ...DEFAULT_EXPORT_SETTINGS, includeVideo: false, includeAudio: true };
    const FX: LayerSummary = { ...COLOR_LAYER, id: "layer-fx", effects: [{ id: "fx-1", kind: "brightness", enabled: true, params: {} }] };
    const ENCODED = { framesEncoded: 60, totalFrames: 60, fpsNum: 30, fpsDen: 1 };
    const pipelineOf = (render: () => Promise<unknown> = async () => ENCODED) => {
      const pipeline = createRef<ExportHarness>();
      pipeline.current = { suspendPreview: () => () => { }, render } as unknown as ExportHarness;
      return pipeline;
    };
    async function load(tracks: TrackSummary[]) {
      const project = summary(tracks);
      const { useProjectStore } = await import("../state/projectStore");
      act(() => { useProjectStore.getState().apply(project); });
      bridge.answers.set("project_summary", () => project);
    }
    /// Runs one export for a zh-CN user and answers its failure: the panel's
    /// state and the record main writes for the agent from it.
    async function failure(settings: ExportSettings, opts: { cap?: RendererCapability; render?: () => Promise<unknown> } = {}) {
      const { result } = mount(pipelineOf(opts.render), opts.cap ?? GPU, true, translateZh);
      await act(async () => { await result.current.runExportWithSettings(settings, "/out/movie.mp4"); });
      const state = result.current.exportState;
      if (state?.kind !== "error") throw new Error(`no failure: ${JSON.stringify(state)}`);
      expect(state.detail).toMatch(CJK);
      const ctx = state.onRetry ? { awaiting_retry_job_id: "job-1" } : {};
      const record = { ...state.fault, code: state.onRetry ? "finalization_failed" : faultJobCode(state.fault), message: faultMessage(state.fault, ctx), options: faultOptions(state.fault, ctx) };
      // Nothing in the record is in the UI language: not the message, not a
      // name or the detail the failure point put in the fault.
      expect(JSON.stringify(record)).not.toMatch(CJK);
      return { fault: state.fault, record, state };
    }

    // Main's start gate refuses a video export that draws nothing
    // (`main/exportJobs.ts` `gate`); the runner has no guard of its own and
    // goes on to its next check.
    it("a video export that draws nothing is not the runner's to refuse", async () => {
      await load([track("track-v", "Video", [])]);
      const { fault } = await failure(VIDEO_ONLY, { cap: CANVAS });
      expect(fault.error).toBe("EncoderUnavailable");
    });

    it("an audio-only export with nothing audible: NoMaterial for audio", async () => {
      await load([track("track-a", "Audio", [AUDIO_LAYER])]);
      bridge.answers.set("ensure_export_audio_fx", () => ({ waiting: [], failed: [] }));
      bridge.answers.set("export_project_audio_only", () => false);
      const { fault } = await failure(AUDIO_ONLY);
      expect(fault).toEqual({ error: "NoMaterial", stream: "audio", range: { t_start_us: 0, t_end_us: 2_000_000 } });
    });

    it("the capability check: RendererCannotDraw naming the clips", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER, FX])]);
      const { fault, record } = await failure(VIDEO_ONLY, { cap: CANVAS });
      expect(fault).toMatchObject({ error: "RendererCannotDraw", missing: ["effects"], layer_ids: ["layer-fx"] });
      expect(record).toMatchObject({ code: "renderer_cannot_draw", message: expect.stringContaining("layer-fx") });
      expect(record.options).toContainEqual({ action: "call", tool: "delete_effect", layer_ids: ["layer-fx"] });
    });

    it("no WebGL for the native encoder: EncoderUnavailable naming encoder_engine", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const { fault, record } = await failure(VIDEO_ONLY, { cap: CANVAS });
      expect(fault).toMatchObject({ error: "EncoderUnavailable", engine: "native", codec: VIDEO_ONLY.codec, option: "encoder_engine" });
      expect(record).toMatchObject({ code: "encoder_unavailable" });
      expect(record.options).toContainEqual({ action: "call", tool: "start_export", change: ["settings.encoder_engine"] });
    });

    it("a WebCodecs encoder that cannot encode one frame: EncoderUnavailable for WebCodecs", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      // No WebGL, so `auto` encodes with WebCodecs; this host has no VideoEncoder.
      const { fault, record } = await failure({ ...VIDEO_ONLY, encoderEngine: "auto", codec: "hevc" }, { cap: CANVAS });
      expect(fault).toEqual({ error: "EncoderUnavailable", engine: "webcodecs", codec: "hevc", bit_depth: 8 });
      expect(record).toMatchObject({ code: "encoder_unavailable", message: expect.stringContaining("hevc") });
    });

    it("a source whose audio cannot be conformed: MediaUnreadable at conform, naming it", async () => {
      await load([track("track-a", "Audio", [AUDIO_LAYER])]);
      bridge.answers.set("ensure_export_audio_conform", () => {
        for (const h of bridge.handlers.get("media:job_error") ?? []) h({ payload: { media_id: "media-1", kind: "conform" } });
        return ["media-1"];
      });
      const { fault, record } = await failure(AUDIO_ONLY);
      expect(fault).toMatchObject({ error: "MediaUnreadable", stage: "conform", media: [{ media_id: "media-1" }] });
      expect(record.message).toContain("media-1");
    });

    it("the audio-effect gate: AudioEffectFailed naming the clip and the effect", async () => {
      await load([track("track-a", "Audio", [AUDIO_LAYER])]);
      bridge.answers.set("ensure_export_audio_fx", () => DENOISE_FAILED);
      const { fault, record } = await failure(AUDIO_ONLY);
      expect(fault).toMatchObject({ error: "AudioEffectFailed", failures: [{ layer_id: "layer-vo", effect_id: "effect-1", cause: "bake" }] });
      expect(record.options).toContainEqual({ action: "call", tool: "delete_effect", args: { layer_id: "layer-vo", effect_id: "effect-1" } });
    });

    it("a refused admission at the sink start: ResourceBusy, its text kept for main to read the numbers from", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_sink_start", () => {
        throw new Error(`Error invoking remote method 'backend:invoke': Error: resource-capacity-exceeded: {"availableMiB":372,"kind":"blocked","reason":"busy","requestedMiB":414,"revision":3,"workMiB":512}`);
      });
      const { fault, record } = await failure(VIDEO_ONLY);
      expect(fault).toMatchObject({ error: "ResourceBusy", reason: "busy", detail: expect.stringContaining('"requestedMiB":414') });
      expect(record.options).toContainEqual(expect.objectContaining({ action: "wait" }));
    });

    it("a stalled encoder at the sink finish: EncoderFailed, stalled, with the encode it stopped", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_sink_finish", () => { throw new Error("ffmpeg wait: ffmpeg-stalled: ffmpeg made no progress for 400 s and was stopped"); });
      const { fault } = await failure(VIDEO_ONLY);
      expect(fault).toMatchObject({ error: "EncoderFailed", stage: "stalled", stream: "video", codec: VIDEO_ONLY.codec, width: 1920, height: 1080,
        encoder: { engine: "native", name: null, hardware: null }, detail: expect.stringMatching(/^native encoder finish: /) });
    });

    // Native code names its own failure (native/src/export/fault.rs); the
    // runner keeps it whole, with the step it came from leading the detail.
    it("a native encoder failure: EncoderFailed naming the adapter the sink reported, with the software retry", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const hardware = NATIVE.find(n => n.fault.error === "EncoderFailed" && n.fault.encoder?.hardware)!;
      bridge.answers.set("export_video_sink_start", () => ({ engine: "native", name: "h264_nvenc", hardware: true }));
      bridge.answers.set("export_video_sink_finish", () => { throw new Error(`Error invoking remote method 'backend:invoke': Error: ${hardware.message}`); });
      const { fault, record } = await failure(VIDEO_ONLY);
      expect(fault).toEqual({ ...hardware.fault, detail: `native encoder finish: ${hardware.fault.detail}` });
      expect(record.options).toContainEqual({ action: "call", tool: "start_export", args: { settings: { hw_accel: "software" } } });
    });

    it("a native encoder that fails mid-encode keeps its kind through the render's rejection", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const hardware = NATIVE.find(n => n.fault.error === "EncoderFailed" && n.fault.encoder?.hardware)!;
      bridge.answers.set("export_video_sink_start", () => ({ engine: "native", name: "h264_nvenc", hardware: true }));
      // The Worker relays the sink write's error as its message (runExport rejects with it).
      const { fault, record } = await failure(VIDEO_ONLY, { render: async () => { throw new Error(hardware.message); } });
      expect(fault).toEqual(hardware.fault);
      expect(record.options).toContainEqual({ action: "call", tool: "start_export", args: { settings: { hw_accel: "software" } } });
    });

    it("the encoder the native sink runs is reported for the job", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_sink_start", () => ({ engine: "native", name: "libx264", hardware: false }));
      const { result } = mount(pipelineOf(), GPU);
      await act(async () => { await result.current.runExportWithSettings(VIDEO_ONLY, "/out/movie.mp4"); });
      expect(result.current.encoders).toEqual([{ engine: "native", name: "libx264", hardware: false }]);
    });

    it("no native encoder for the codec: EncoderUnavailable with what was tried, code encoder_unavailable", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const unavailable = NATIVE.find(n => n.fault.error === "EncoderUnavailable")!;
      // The encoder is asked for before the plan, so that is where it is found missing.
      bridge.answers.set("export_video_encoder", () => { throw new Error(unavailable.message); });
      const { fault, record } = await failure(VIDEO_ONLY);
      expect(fault).toEqual({ ...unavailable.fault, detail: `native encoder start: ${unavailable.fault.detail}` });
      expect(record).toMatchObject({ code: "encoder_unavailable", message: expect.stringContaining("tried hevc_nvenc") });
      expect(window.api.resources.planExport).not.toHaveBeenCalled();
      expect(bridge.log).not.toContain("invoke export_video_sink_start");
    });

    it("the encoder is asked for before the plan, which is sized by its answer and offers the low-memory plans", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const { result } = mount(pipelineOf(), GPU);
      await act(async () => { await result.current.runExportWithSettings(VIDEO_ONLY, "/out/movie.mp4"); });
      const request = vi.mocked(window.api.resources.planExport).mock.calls.at(-1)![0];
      expect(request.nativeEncoder).toBe(true);
      expect(request.lean).toHaveLength(request.options.length);
      expect(request.options.map((mib, i) => mib - request.lean![i]!)).toEqual(request.options.map(() => ENCODER_ANSWER.memoryMiB - ENCODER_ANSWER.lowMemoryMiB));
      const order = bridge.log.filter(c => c === "invoke export_video_encoder" || c === "invoke export_video_sink_start");
      expect(order).toEqual(["invoke export_video_encoder", "invoke export_video_sink_start"]);
      // Admitted as asked: the sink starts as asked and the job records no step.
      expect(result.current.memorySteps).toEqual([]);
    });

    // The plan is sized by the answer's figures. An answer without them is a
    // failure, never an encoder that holds nothing.
    it("an encoder answer without its memory fails the export before any plan is asked", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_encoder", () => ({ encoder: "libx264", hardware: false, memoryMib: 500, lowMemoryMib: 200 }));
      const { fault } = await failure(VIDEO_ONLY);
      expect(fault.detail).toContain("export_video_encoder answered no encoder memory");
      expect(window.api.resources.planExport).not.toHaveBeenCalled();
      expect(bridge.log).not.toContain("invoke export_video_sink_start");
    });

    it("an encoder with no low-memory form offers no second set of plans", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_encoder", () => ({ encoder: "h264_nvenc", hardware: true, memoryMiB: 300, lowMemoryMiB: null }));
      const { result } = mount(pipelineOf(), GPU);
      await act(async () => { await result.current.runExportWithSettings(VIDEO_ONLY, "/out/movie.mp4"); });
      expect(vi.mocked(window.api.resources.planExport).mock.calls.at(-1)![0]).not.toHaveProperty("lean");
    });

    it.each([
      [{ index: 0, alone: false, lean: true }, ["low_memory_encoder"], true],
      [{ index: 0, alone: true, lean: true }, ["alone", "low_memory_encoder"], true],
      [{ index: 0, alone: true, lean: false }, ["alone"], false],
    ] as const)("an export admitted on a lower rung %j records the steps and starts the sink on that rung", async (rung, steps, lowMemory) => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      vi.mocked(window.api.resources.planExport).mockImplementation(async () => ({ ...rung }));
      const started: Array<Record<string, unknown>> = [];
      bridge.answers.set("export_video_sink_start", (args) => { started.push((args as { args: Record<string, unknown> }).args); return { engine: "native", name: "libx264", hardware: false }; });
      const { result } = mount(pipelineOf(), GPU);
      await act(async () => { await result.current.runExportWithSettings(VIDEO_ONLY, "/out/movie.mp4"); });
      expect(result.current.exportState?.kind).toBe("complete");
      expect(result.current.memorySteps).toEqual([steps]);
      expect(started).toHaveLength(1);
      expect(started[0]!.lowMemory === true).toBe(lowMemory);
    });

    // The low-memory step is said only of an encode that ran that way: after
    // the native start fails and the user takes WebCodecs, the job names none.
    it("a WebCodecs fallback from the low-memory rung does not record the low-memory encoder", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      vi.mocked(window.api.resources.planExport).mockImplementation(async () => ({ index: 0, alone: false, lean: true }));
      bridge.answers.set("export_video_sink_start", () => { throw new Error("spawn ffmpeg: no such file"); });
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      webcodecsProbe.answer = true;
      try {
        const { result } = mount(pipelineOf(), GPU);
        await act(async () => { await result.current.runExportWithSettings({ ...VIDEO_ONLY, encoderEngine: "auto" }, "/out/movie.mp4"); });
        expect(confirm).toHaveBeenCalledOnce();
        expect(result.current.encoders).toEqual([expect.objectContaining({ engine: "webcodecs" })]);
        expect(result.current.memorySteps).toEqual([]);
      } finally { webcodecsProbe.answer = null; confirm.mockRestore(); }
    });

    it("a Motif frame that fails mid-render: MotifFrameFailed naming the Motif, its clip and the time", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      // What the render's Motif stream rejects with (motifStream.ts).
      const frame = { error: "MotifFrameFailed", motif_id: "lower-third", layer_id: "layer-m", t_us: 1_000_000, cause: "timeout", detail: "capture step ran past its deadline" } as const;
      const { fault, record } = await failure(VIDEO_ONLY, { render: async () => { throw new ExportFaultError(frame); } });
      expect(fault).toEqual(frame);
      expect(record.message).toMatch(/lower-third.*layer-m.*1000000.*timeout/);
      expect(record.options).toContainEqual({ action: "call", tool: "read_motif", args: { motif_id: "lower-third" } });
    });

    it("an image or source the render could not load: MediaUnreadable at decode, naming it", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      const logo = { media_id: "media-logo", label: "logo.png", path: "/home/u/Project/Media/logo.png" };
      const { fault, record } = await failure(VIDEO_ONLY, { render: async () => {
        throw new ExportFaultError({ error: "MediaUnreadable", media: [logo], stage: "decode", detail: "image media-logo (clip layer-logo): the file could not be read (HTTP 404)" });
      } });
      expect(fault).toMatchObject({ error: "MediaUnreadable", stage: "decode", media: [logo] });
      expect(record.message).toContain("media-logo");
      expect(record.options).toContainEqual({ action: "call", tool: "update_layer_params", change: ["layer_id", "patch"] });
    });

    it("anything else at a native stage: ExportFailed, its words kept with the stage", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("export_video_sink_start", () => { throw new Error("Permission denied (os error 13)"); });
      const { fault, record } = await failure(VIDEO_ONLY);
      expect(fault).toEqual({ error: "ExportFailed", detail: "native encoder start: Permission denied (os error 13)" });
      expect(record.message).not.toContain("os error");
    });

    it("a failed mux: the retry is offered, and the agent is told to retry_export that job", async () => {
      await load([track("track-v", "Video", [COLOR_LAYER])]);
      bridge.answers.set("mux_export", () => { throw new Error("mux failed"); });
      const { fault, record, state } = await failure(VIDEO_ONLY);
      expect(state.onRetry).toBeTypeOf("function");
      expect(fault).toEqual({ error: "ExportFailed", detail: "finishing the file: mux failed" });
      expect(record).toMatchObject({ code: "finalization_failed" });
      expect(record.options).toContainEqual({ action: "call", tool: "retry_export", args: { job_id: "job-1" }, change: ["filename"] });
    });
  });
});

describe("queued export message", () => {
  const block = { kind: "blocked", reason: "busy", requestedMiB: 800, availableMiB: 100, workMiB: 1024, revision: 1 } as const;
  const t = translate as unknown as TFunction;
  it("names the largest holder it knows, waiting without a deadline", () => {
    expect(queuedExportMessage(t, { ...block, holders: [{ kind: "proxy", media_id: "m-1", mib: 900, threads: 1 }] }))
      .toBe("Waiting for proxy generation to finish; the export starts automatically");
    expect(queuedExportMessage(t, { ...block, holders: [{ kind: "editor", mib: 900, threads: 1 }, { kind: "waveform", mib: 64, threads: 1 }] }))
      .toBe("Waiting for waveform generation to finish; the export starts automatically");
  });
  it("falls back to other processing, and memory reasons say memory", () => {
    expect(queuedExportMessage(t, block)).toBe(enUS.export.wait_resources);
    expect(queuedExportMessage(t, { ...block, reason: "host-pressure", holders: [{ kind: "proxy", mib: 900, threads: 1 }] })).toBe(enUS.export.wait_memory);
  });
});
