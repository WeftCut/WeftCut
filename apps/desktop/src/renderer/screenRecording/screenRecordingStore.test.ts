import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenRecordingHooks, ScreenRecordingOutcome } from "./recorder";

const mock = vi.hoisted(() => ({
  hooks: null as ScreenRecordingHooks | null,
  settle: (_outcome: ScreenRecordingOutcome): void => {},
  stop: vi.fn(),
  cancel: vi.fn(),
  setPaused: vi.fn(),
  start: vi.fn(),
  log: vi.fn(async (_row: { i18n_key: string; level: string }) => {}),
  notify: vi.fn(),
}));
vi.mock("./recorder", () => ({ startScreenRecording: mock.start }));
vi.mock("../ipc", () => ({ logEmit: mock.log }));
vi.mock("../commands/registry", () => ({ notifyCommandRegistry: mock.notify }));
vi.mock("../settings/appSettingsStore", () => ({
  useAppSettingsStore: { getState: () => ({ settings: { screen_recording: { fps: 60, size: "720p", quality: "low", minimize: false, float_control: true } } }) },
}));

import { recordedMs } from "../../shared/screenRecording";
import {
  toggleScreenRecordingPause,
  beginScreenRecording,
  closeScreenRecordingPrompt,
  discardScreenRecording,
  screenRecordingLabelKey,
  screenRecordingToggleEnabled,
  toggleScreenRecording,
  useScreenRecordingStore,
} from "./screenRecordingStore";

const phase = () => useScreenRecordingStore.getState().phase;
const recorded: ScreenRecordingOutcome = { kind: "recorded", path: "/home/u/p/Media/Screen Recording.mp4", mediaId: "m1", stats: null, endedEarly: null };
/** Lets the outcome's `.then` chain run. */
const settled = async (outcome: ScreenRecordingOutcome): Promise<void> => {
  mock.settle(outcome);
  await vi.waitFor(() => expect(phase()).toBe("idle"));
};

beforeEach(() => {
  discardScreenRecording();
  vi.clearAllMocks();
  mock.start.mockImplementation((_target: unknown, _settings: unknown, hooks: ScreenRecordingHooks) => {
    mock.hooks = hooks;
    return { stop: mock.stop, cancel: mock.cancel, setPaused: mock.setPaused, outcome: new Promise<ScreenRecordingOutcome>((resolve) => { mock.settle = resolve; }) };
  });
});

describe("the screen recording trigger", () => {
  it("asks for a source when idle, and the prompt can be closed again", () => {
    toggleScreenRecording();
    expect(phase()).toBe("choosing");
    expect(screenRecordingLabelKey()).toBe("actions.record_screen");
    closeScreenRecordingPrompt();
    expect(phase()).toBe("idle");
  });

  it("starts with the app's recording settings and closes the prompt at once", () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    expect(phase()).toBe("starting");
    expect(mock.start).toHaveBeenCalledWith(
      { sourceId: "screen:1:0", sourceName: null, name: null },
      { fps: 60, size: "720p", quality: "low", minimize: false, float_control: true },
      expect.anything(),
    );
  });

  it("passes on a typed name without its surrounding spaces, and a blank one as no name", () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "  Login flow  " });
    expect(mock.start.mock.calls[0]![0]).toEqual({ sourceId: "screen:1:0", sourceName: null, name: "Login flow" });
    discardScreenRecording();
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "   " });
    expect(mock.start.mock.calls[1]![0]).toEqual({ sourceId: "screen:1:0", sourceName: null, name: null });
  });

  it("stops the running recording when triggered again, and can do nothing while it starts or finishes", async () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    expect(screenRecordingToggleEnabled()).toBe(false);
    toggleScreenRecording();
    expect(mock.stop).not.toHaveBeenCalled();

    mock.hooks!.onArmed("CommandOrControl+Alt+R");
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    expect(phase()).toBe("recording");
    expect(screenRecordingLabelKey()).toBe("actions.stop_screen_recording");
    expect(screenRecordingToggleEnabled()).toBe(true);

    toggleScreenRecording();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(phase()).toBe("finishing");
    expect(screenRecordingToggleEnabled()).toBe(false);

    await settled(recorded);
    expect(mock.log.mock.calls[0]![0]).toMatchObject({ level: "info", i18n_key: "log.screen_recording_done" });
    expect(useScreenRecordingStore.getState().stopShortcut).toBeNull();
  });

  it("pauses and resumes a running recording, and the paused time is not recorded time", () => {
    vi.useFakeTimers();
    try {
      toggleScreenRecording();
      beginScreenRecording({ sourceId: "screen:1:0", sourceName: "Screen 1", name: "" });
      // Nothing to pause before the first picture.
      toggleScreenRecordingPause();
      expect(mock.setPaused).not.toHaveBeenCalled();

      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
      const recordedNow = () => recordedMs(useScreenRecordingStore.getState().clock!, Date.now());
      vi.advanceTimersByTime(4_000);
      toggleScreenRecordingPause();
      expect(mock.setPaused).toHaveBeenLastCalledWith(true);
      vi.advanceTimersByTime(60_000);
      expect(recordedNow()).toBe(4_000);

      // The floating control asks through the recorder; it toggles the same way.
      mock.hooks!.onPauseRequested();
      expect(mock.setPaused).toHaveBeenLastCalledWith(false);
      vi.advanceTimersByTime(3_000);
      expect(recordedNow()).toBe(7_000);
      expect(phase()).toBe("recording");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a paused recording like a running one", () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    toggleScreenRecordingPause();
    toggleScreenRecording();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(phase()).toBe("finishing");
    // Finishing can no longer be paused or resumed.
    toggleScreenRecordingPause();
    expect(mock.setPaused).toHaveBeenCalledTimes(1);
  });

  // One command id serves both: without its own text the row could not tell an opened prompt from a stop.
  it("logs which of its two jobs the trigger did", () => {
    expect(toggleScreenRecording()).toMatchObject({ message: "Shortcut: recordScreen: open the prompt" });
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    expect(toggleScreenRecording()).toMatchObject({ message: "Shortcut: recordScreen: stop the recording" });
    // Finishing: the trigger does nothing, so its row claims nothing either.
    expect(toggleScreenRecording()).toBeUndefined();
  });

  it("stops through the same path whatever asked, and its row names what did", async () => {
    for (const by of ["shortcut", "control"] as const) {
      mock.log.mockClear();
      toggleScreenRecording();
      beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
      mock.hooks!.onStopRequested(by);
      expect(phase()).toBe("finishing");
      await settled(recorded);
      expect(mock.log.mock.calls[0]![0]).toMatchObject({
        i18n_key: "log.screen_recording_done", message: `Screen recording added: Screen Recording.mp4 (stopped by ${by})`,
        details: { stopped_by: by },
      });
    }
    expect(mock.stop).toHaveBeenCalledTimes(2);
  });

  it("names no stop on a recording that ended on its own", async () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    await settled({ kind: "failed", reason: "no-picture", detail: "", kept: null });
    expect(mock.log.mock.calls[0]![0]).not.toHaveProperty("details.stopped_by");
  });

  it("tells the command registry whenever the phase changes", () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: null, sourceName: null, name: "" });
    expect(mock.notify).toHaveBeenCalledTimes(2);
  });
});

describe("a screen recording's outcome", () => {
  const run = async (outcome: ScreenRecordingOutcome) => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    await settled(outcome);
    return mock.log.mock.calls[0]?.[0];
  };

  it("is a warning when pictures were skipped", async () => {
    const stats = { width: 2, height: 2, fps: 30 as const, codec: "avc1", encoder: "software" as const, frames: 10, pictures: 6, repeated: 4, skipped: 3, merged: 0, fitted: 0 };
    expect(await run({ ...recorded, stats })).toMatchObject({ level: "warn", i18n_key: "log.screen_recording_done_skipped" });
  });

  it("names a failure the user can act on with its own sentence", async () => {
    expect(await run({ kind: "failed", reason: "no-encoder", detail: "", kept: null }))
      .toMatchObject({ level: "error", i18n_key: "log.screen_recording_failed_no_encoder" });
  });

  it("says where the recording is kept when it could not reach the project", async () => {
    expect(await run({ kind: "failed", reason: "file", detail: "", kept: "/home/u/tmp/staging.mp4" }))
      .toMatchObject({ level: "error", i18n_key: "log.screen_recording_failed_kept" });
  });

  it("is dropped without a log row when its project goes away", async () => {
    toggleScreenRecording();
    beginScreenRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    discardScreenRecording();
    expect(mock.cancel).toHaveBeenCalledOnce();
    expect(phase()).toBe("idle");
    mock.settle({ kind: "cancelled" });
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.log).not.toHaveBeenCalled();
  });
});
