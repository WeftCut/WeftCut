import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordingHooks, RecordingOutcome } from "./recorder";

const mock = vi.hoisted(() => ({
  hooks: null as RecordingHooks | null,
  settle: (_outcome: RecordingOutcome): void => {},
  stop: vi.fn(),
  cancel: vi.fn(),
  setPaused: vi.fn(),
  go: vi.fn(),
  showCountdown: vi.fn(),
  start: vi.fn(),
  settings: { fps: 60, size: "720p", quality: "low", minimize: false, float_control: true, countdown: 0 },
  log: vi.fn(async (_row: { i18n_key: string; level: string }) => {}),
  notify: vi.fn(),
  place: vi.fn(async (_args: { compositionId: string; mediaId: string; tStartUs: number }) => "layer-1"),
  summary: null as { project_id: string; compositions: Record<string, unknown> } | null,
}));
vi.mock("./recorder", () => ({ startRecording: mock.start }));
vi.mock("../ipc", () => ({ logEmit: mock.log }));
vi.mock("../commands/registry", () => ({ notifyCommandRegistry: mock.notify }));
vi.mock("../ipc/compositionScoped", () => ({ placeRecordingIn: mock.place }));
vi.mock("../state/projectStore", () => ({ useProjectStore: { getState: () => ({ summary: mock.summary }) } }));
vi.mock("../settings/appSettingsStore", () => ({
  useAppSettingsStore: { getState: () => ({ settings: { recording: mock.settings } }) },
}));

import { recordedMs } from "../../shared/recording";
import {
  toggleRecordingPause,
  beginRecording,
  cancelRecording,
  closeRecordingPrompt,
  discardRecording,
  recordingLabelKey,
  recordingToggleEnabled,
  stopRecording,
  toggleRecording,
  useRecordingStore,
} from "./recordingStore";

const phase = () => useRecordingStore.getState().phase;
const recorded: RecordingOutcome = { kind: "recorded", path: "/home/u/p/Media/Recording.mp4", mediaId: "m1", stats: null, endedEarly: null };
/** Lets the outcome's `.then` chain run. */
const settled = async (outcome: RecordingOutcome): Promise<void> => {
  mock.settle(outcome);
  await vi.waitFor(() => expect(phase()).toBe("idle"));
};

beforeEach(() => {
  discardRecording();
  vi.clearAllMocks();
  mock.settings.countdown = 0;
  mock.summary = { project_id: "p1", compositions: { root: {}, group: {} } };
  mock.start.mockImplementation((_target: unknown, _settings: unknown, hooks: RecordingHooks) => {
    mock.hooks = hooks;
    return {
      stop: mock.stop, cancel: mock.cancel, setPaused: mock.setPaused, go: mock.go, showCountdown: mock.showCountdown,
      outcome: new Promise<RecordingOutcome>((resolve) => { mock.settle = resolve; }),
    };
  });
});

describe("the recording trigger", () => {
  it("asks for a source when idle, and the prompt can be closed again", () => {
    toggleRecording();
    expect(phase()).toBe("choosing");
    expect(recordingLabelKey()).toBe("actions.record");
    closeRecordingPrompt();
    expect(phase()).toBe("idle");
  });

  it("starts with the app's recording settings and closes the prompt at once", () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    expect(phase()).toBe("starting");
    expect(mock.start).toHaveBeenCalledWith(
      { sourceId: "screen:1:0", sourceName: null, name: null },
      { fps: 60, size: "720p", quality: "low", minimize: false, float_control: true, countdown: 0 },
      expect.anything(),
    );
  });

  it("passes on a typed name without its surrounding spaces, and a blank one as no name", () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "  Login flow  " });
    expect(mock.start.mock.calls[0]![0]).toEqual({ sourceId: "screen:1:0", sourceName: null, name: "Login flow" });
    discardRecording();
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "   " });
    expect(mock.start.mock.calls[1]![0]).toEqual({ sourceId: "screen:1:0", sourceName: null, name: null });
  });

  it("stops the running recording when triggered again, and can do nothing while it starts or finishes", async () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    expect(recordingToggleEnabled()).toBe(false);
    toggleRecording();
    expect(mock.stop).not.toHaveBeenCalled();

    mock.hooks!.onArmed("CommandOrControl+Alt+R");
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    expect(phase()).toBe("recording");
    expect(recordingLabelKey()).toBe("actions.stop_recording");
    expect(recordingToggleEnabled()).toBe(true);

    toggleRecording();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(phase()).toBe("finishing");
    expect(recordingToggleEnabled()).toBe(false);

    await settled(recorded);
    expect(mock.log.mock.calls[0]![0]).toMatchObject({ level: "info", i18n_key: "log.recording_done" });
    expect(useRecordingStore.getState().stopShortcut).toBeNull();
  });

  it("pauses and resumes a running recording, and the paused time is not recorded time", () => {
    vi.useFakeTimers();
    try {
      toggleRecording();
      beginRecording({ sourceId: "screen:1:0", sourceName: "Screen 1", name: "" });
      // Nothing to pause before the first picture.
      toggleRecordingPause();
      expect(mock.setPaused).not.toHaveBeenCalled();

      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
      const recordedNow = () => recordedMs(useRecordingStore.getState().clock!, Date.now());
      vi.advanceTimersByTime(4_000);
      toggleRecordingPause();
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
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    toggleRecordingPause();
    toggleRecording();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(phase()).toBe("finishing");
    // Finishing can no longer be paused or resumed.
    toggleRecordingPause();
    expect(mock.setPaused).toHaveBeenCalledTimes(1);
  });

  // One command id serves both: without its own text the row could not tell an opened prompt from a stop.
  it("logs which of its two jobs the trigger did", () => {
    expect(toggleRecording()).toMatchObject({ message: "Shortcut: record: open the prompt" });
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    expect(toggleRecording()).toMatchObject({ message: "Shortcut: record: stop the recording" });
    // Finishing: the trigger does nothing, so its row claims nothing either.
    expect(toggleRecording()).toBeUndefined();
  });

  it("stops through the same path whatever asked, and its row names what did", async () => {
    for (const by of ["shortcut", "control"] as const) {
      mock.log.mockClear();
      toggleRecording();
      beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
      mock.hooks!.onStopRequested(by);
      expect(phase()).toBe("finishing");
      await settled(recorded);
      expect(mock.log.mock.calls[0]![0]).toMatchObject({
        i18n_key: "log.recording_done", message: `Recording added: Recording.mp4 (stopped by ${by})`,
        details: { stopped_by: by },
      });
    }
    expect(mock.stop).toHaveBeenCalledTimes(2);
  });

  it("names no stop on a recording that ended on its own", async () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    await settled({ kind: "failed", reason: "no-picture", detail: "", kept: null });
    expect(mock.log.mock.calls[0]![0]).not.toHaveProperty("details.stopped_by");
  });

  it("tells the command registry whenever the phase changes", () => {
    toggleRecording();
    beginRecording({ sourceId: null, sourceName: null, name: "" });
    expect(mock.notify).toHaveBeenCalledTimes(2);
  });
});

describe("a recording's outcome", () => {
  const run = async (outcome: RecordingOutcome) => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    await settled(outcome);
    return mock.log.mock.calls[0]?.[0];
  };

  it("is a warning when pictures were skipped", async () => {
    const stats = { width: 2, height: 2, fps: 30 as const, codec: "avc1", encoder: "software" as const, frames: 10, pictures: 6, repeated: 4, skipped: 3, merged: 0, fitted: 0 };
    expect(await run({ ...recorded, stats })).toMatchObject({ level: "warn", i18n_key: "log.recording_done_skipped" });
  });

  it("names a failure the user can act on with its own sentence", async () => {
    expect(await run({ kind: "failed", reason: "no-encoder", detail: "", kept: null }))
      .toMatchObject({ level: "error", i18n_key: "log.recording_failed_no_encoder" });
  });

  it("says where the recording is kept when it could not reach the project", async () => {
    expect(await run({ kind: "failed", reason: "file", detail: "", kept: "/home/u/tmp/staging.mp4" }))
      .toMatchObject({ level: "error", i18n_key: "log.recording_failed_kept" });
  });

  it("is dropped without a log row when its project goes away", async () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" });
    discardRecording();
    expect(mock.cancel).toHaveBeenCalledOnce();
    expect(phase()).toBe("idle");
    mock.settle({ kind: "cancelled" });
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.log).not.toHaveBeenCalled();
  });
});

describe("the countdown", () => {
  const picture = { width: 2, height: 2, fps: 60 as const, codec: "avc1", encoder: "software" as const };
  /** Starts a recording with a `seconds` countdown and arms it: the recorder reports it ready. */
  const armed = (seconds: 3 | 5) => {
    mock.settings.countdown = seconds;
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: "Monitor 1", name: "" });
    mock.hooks!.onArmed("CommandOrControl+Alt+R");
    mock.hooks!.onReady();
  };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("counts each second after the capture is armed, then starts the recording's clock", () => {
    armed(3);
    const seen = [useRecordingStore.getState().countdown];
    expect(phase()).toBe("counting");
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(1000);
      seen.push(useRecordingStore.getState().countdown);
    }
    expect(seen).toEqual([3, 2, 1]);
    expect(mock.showCountdown.mock.calls.map(([left]) => left)).toEqual([3, 2, 1]);
    expect(mock.go).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(mock.go).toHaveBeenCalledOnce();
    expect(phase()).toBe("starting");
    expect(useRecordingStore.getState().countdown).toBeNull();
    mock.hooks!.onStarted(picture);
    expect(phase()).toBe("recording");
  });

  it("never counts while the capture is still being armed", () => {
    mock.settings.countdown = 5;
    toggleRecording();
    beginRecording({ sourceId: null, sourceName: null, name: "" });
    vi.advanceTimersByTime(10_000);
    expect(phase()).toBe("starting");
    expect(mock.go).not.toHaveBeenCalled();
  });

  it("is skipped when off: the recording starts without waiting for anything", () => {
    toggleRecording();
    beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
    mock.hooks!.onStarted(picture);
    expect(phase()).toBe("recording");
    expect(mock.showCountdown).not.toHaveBeenCalled();
  });

  it.each([
    ["the work pill's Cancel", () => cancelRecording("work-pill"), "work-pill"],
    ["Esc", () => cancelRecording("escape"), "escape"],
    ["the stop shortcut", () => mock.hooks!.onStopRequested("shortcut"), "shortcut"],
    ["the floating control", () => mock.hooks!.onStopRequested("control"), "control"],
    ["the Stop Recording command", () => toggleRecording(), "command"],
  ])("is cancelled by %s: the capture closes, nothing is kept or imported, and no error is logged", async (_name, cancel, by) => {
    armed(5);
    vi.advanceTimersByTime(2000);
    cancel();
    expect(mock.cancel).toHaveBeenCalledOnce();
    expect(mock.stop).not.toHaveBeenCalled();
    expect(phase()).toBe("idle");
    // The count does not carry on into a recording.
    vi.advanceTimersByTime(10_000);
    expect(mock.go).not.toHaveBeenCalled();
    mock.settle({ kind: "cancelled" });
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.log.mock.calls.map(([row]) => [row.level, row.i18n_key])).toEqual([["info", "log.recording_cancelled"]]);
    expect(mock.log.mock.calls[0]![0]).toMatchObject({ details: { cancelled_by: by } });
  });

  it("stops counting when the capture fails during the count, and reports the failure", async () => {
    armed(3);
    mock.settle({ kind: "failed", reason: "no-picture", detail: "", kept: null });
    await vi.waitFor(() => expect(phase()).toBe("idle"));
    vi.advanceTimersByTime(10_000);
    expect(mock.go).not.toHaveBeenCalled();
    expect(mock.log.mock.calls[0]![0]).toMatchObject({ level: "error", i18n_key: "log.recording_failed_no_picture" });
  });

  it("is dropped without a log row when its project goes away", () => {
    armed(3);
    discardRecording();
    vi.advanceTimersByTime(10_000);
    expect(mock.go).not.toHaveBeenCalled();
    expect(mock.log).not.toHaveBeenCalled();
  });
});

describe("a take placed on the timeline", () => {
  const destination = {
    compositionId: "group", compositionName: "Intro", startUs: 4_000_000, timecode: "00:00:04:00", playTimeline: false,
  };
  const picture = { width: 2, height: 2, fps: 60 as const, codec: "avc1", encoder: "software" as const };
  const take = (withDestination: boolean) => {
    toggleRecording();
    beginRecording({
      sourceId: null, sourceName: "Studio Mic", name: "voice", audioOnly: true, microphoneId: "mic-1",
      ...(withDestination ? { destination } : {}),
    });
    mock.hooks!.onStarted(picture);
  };
  const rows = () => mock.log.mock.calls.map(([row]) => [row.level, row.i18n_key]);

  it("keeps where it lands and what it records for the timeline while it runs, not for the recorder", () => {
    take(true);
    expect(mock.start.mock.calls[0]![0]).not.toHaveProperty("destination");
    expect(useRecordingStore.getState().placing).toMatchObject({
      compositionId: "group", startUs: 4_000_000, projectId: "p1", video: false, sound: true, name: "voice",
    });
  });

  it("is placed once its file is in the media pool, in one call naming the destination", async () => {
    take(true);
    stopRecording("work-pill");
    await settled(recorded);
    expect(mock.place.mock.calls).toEqual([[{ compositionId: "group", mediaId: "m1", tStartUs: 4_000_000 }]]);
    expect(rows()).toEqual([["info", "log.recording_done_placed"]]);
    expect(mock.log.mock.calls[0]![0]).toMatchObject({ i18n_args: { composition: "Intro", timecode: "00:00:04:00" } });
    expect(useRecordingStore.getState().placing).toBeNull();
  });

  it("is not placed when Place on timeline is off", async () => {
    take(false);
    expect(useRecordingStore.getState().placing).toBeNull();
    stopRecording("work-pill");
    await settled(recorded);
    expect(mock.place).not.toHaveBeenCalled();
    expect(rows()).toEqual([["info", "log.recording_done"]]);
  });

  it("stays in the media pool, with a warning saying why, when its composition was deleted during the take", async () => {
    take(true);
    mock.summary = { project_id: "p1", compositions: { root: {} } };
    stopRecording("work-pill");
    await settled(recorded);
    expect(mock.place).not.toHaveBeenCalled();
    expect(rows()).toEqual([["info", "log.recording_done"], ["warn", "log.recording_not_placed_gone"]]);
  });

  it("is not placed in another project than the one it was started in", async () => {
    take(true);
    mock.summary = { project_id: "p2", compositions: { group: {} } };
    stopRecording("work-pill");
    await settled(recorded);
    expect(mock.place).not.toHaveBeenCalled();
    expect(rows()).toEqual([["info", "log.recording_done"], ["warn", "log.recording_not_placed_closed"]]);
  });

  it("warns when the placement is refused, and the file stays in the media pool", async () => {
    mock.place.mockRejectedValueOnce(new Error("TrackLocked"));
    take(true);
    stopRecording("work-pill");
    await settled(recorded);
    expect(rows()).toEqual([["info", "log.recording_done"], ["warn", "log.recording_not_placed"]]);
    expect(mock.log.mock.calls[1]![0]).toMatchObject({ details: { detail: "TrackLocked" } });
  });

  it("places nothing when the recording failed", async () => {
    take(true);
    await settled({ kind: "failed", reason: "file", detail: "", kept: null });
    expect(mock.place).not.toHaveBeenCalled();
    expect(rows()).toEqual([["error", "log.recording_failed_file"]]);
  });
});
