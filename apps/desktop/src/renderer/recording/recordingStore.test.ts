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
  place: vi.fn(async (_args: { compositionId: string; mediaId: string; tStartUs: number; srcInUs: number }) =>
    ({ layerId: "layer-1", trackId: "track-1" })),
  summary: null as { project_id: string; compositions: Record<string, unknown> } | null,
  projectSettings: vi.fn(async () => ({ auto_pair_audio_on_import: true })),
}));
/** The editor's transport as Play timeline sees it: a record of what the take asked of it. */
const transport = vi.hoisted(() => {
  const t = {
    calls: [] as string[],
    playhead: 1_000_000,
    requested: false,
    playing: false,
    underrun: false,
    previewDraws: true,
    crossing: null as { crossingMs: number; outputLatencyMs: number } | null,
    playbackListeners: new Set<(change: { requested: boolean; playing: boolean }) => void>(),
    underrunListeners: new Set<() => void>(),
    /** Playback's state changed, by the take or by anything else. */
    set(requested: boolean, playing: boolean) {
      if (requested === t.requested && playing === t.playing) return;
      t.requested = requested;
      t.playing = playing;
      for (const listener of [...t.playbackListeners]) listener({ requested, playing });
    },
    light() {
      t.underrun = true;
      for (const listener of [...t.underrunListeners]) listener();
    },
  };
  return t;
});
vi.mock("./timelinePlayback", () => ({
  destinationPlayheadUs: () => transport.playhead,
  seekDestination: (_compositionId: string, us: number) => {
    transport.calls.push(`seek ${us}`);
    transport.playhead = us;
  },
  previewDraws: () => transport.previewDraws,
  playTimeline: () => {
    transport.calls.push("play");
    transport.set(true, false);
  },
  pauseTimeline: () => {
    transport.calls.push("pause");
    transport.set(false, false);
  },
  subscribePlayback: (listener: (change: { requested: boolean; playing: boolean }) => void) => {
    transport.playbackListeners.add(listener);
    return () => transport.playbackListeners.delete(listener);
  },
  timelinePlaying: () => transport.playing,
  subscribeUnderrun: (listener: () => void) => {
    transport.underrunListeners.add(listener);
    return () => transport.underrunListeners.delete(listener);
  },
  underrunActive: () => transport.underrun,
  measureCrossing: () => transport.crossing,
}));
vi.mock("./recorder", () => ({ startRecording: mock.start }));
vi.mock("../ipc", () => ({ logEmit: mock.log, getProjectSettings: mock.projectSettings }));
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
  onRecordingPlaced,
  recordingLabelKey,
  recordingToggleEnabled,
  stopRecording,
  toggleRecording,
  useRecordingStore,
} from "./recordingStore";

const phase = () => useRecordingStore.getState().phase;
const timing = { clockStartMs: 0, inputLatencyMs: 0 };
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
  mock.summary = { project_id: "p1", compositions: { root: {}, group: { fps_num: 25, fps_den: 1 } } };
  mock.settings.minimize = false;
  Object.assign(transport, { calls: [], playhead: 1_000_000, requested: false, playing: false, underrun: false, previewDraws: true, crossing: null });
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
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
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

      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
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
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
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
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
    expect(toggleRecording()).toMatchObject({ message: "Shortcut: record: stop the recording" });
    // Finishing: the trigger does nothing, so its row claims nothing either.
    expect(toggleRecording()).toBeUndefined();
  });

  it("stops through the same path whatever asked, and its row names what did", async () => {
    for (const by of ["shortcut", "control"] as const) {
      mock.log.mockClear();
      toggleRecording();
      beginRecording({ sourceId: "screen:1:0", sourceName: null, name: "" });
      mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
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
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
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
    mock.hooks!.onStarted(picture, timing);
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
    mock.hooks!.onStarted(picture, timing);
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
    mock.hooks!.onStarted(picture, timing);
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
    expect(mock.place.mock.calls).toEqual([[{ compositionId: "group", mediaId: "m1", tStartUs: 4_000_000, srcInUs: 0 }]]);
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

describe("a take that ends on its own", () => {
  it("stops growing when its clock stops: it is finishing, with no stop named, while the file is finished and imported", async () => {
    toggleRecording();
    beginRecording({ sourceId: "window:7", sourceName: "Notes", name: "" });
    mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, timing);
    mock.hooks!.onEnded();
    expect(phase()).toBe("finishing");
    expect(mock.stop).not.toHaveBeenCalled();
    await settled(recorded);
    expect(mock.log.mock.calls[0]![0]).not.toHaveProperty("details.stopped_by");
  });
});

describe("a placed video's sound", () => {
  const begin = () => {
    toggleRecording();
    beginRecording({
      sourceId: "screen:1:0", sourceName: "Monitor 1", name: "", microphoneId: "mic-1",
      destination: { compositionId: "group", compositionName: "Intro", startUs: 0, timecode: "00:00:00:00", playTimeline: false },
    });
  };

  it("shows on the timeline only when the project pairs a video's sound, as the commit will", async () => {
    mock.projectSettings.mockResolvedValueOnce({ auto_pair_audio_on_import: false });
    begin();
    await vi.waitFor(() => expect(useRecordingStore.getState().placing).toMatchObject({ sound: false, recordsVoice: true }));
  });

  it("shows when the project pairs it", async () => {
    begin();
    await Promise.resolve();
    await Promise.resolve();
    expect(useRecordingStore.getState().placing).toMatchObject({ sound: true, recordsVoice: true });
  });
});

describe("a placed take's track", () => {
  it("is named to whoever listens for placed takes, with its destination", async () => {
    const heard: [string, string][] = [];
    const stopListening = onRecordingPlaced((compositionId, trackId) => heard.push([compositionId, trackId]));
    try {
      toggleRecording();
      beginRecording({
        sourceId: null, sourceName: "Mic", name: "", audioOnly: true, microphoneId: "mic-1",
        destination: { compositionId: "group", compositionName: "Intro", startUs: 0, timecode: "00:00:00:00", playTimeline: false },
      });
      mock.hooks!.onStarted(null, timing);
      stopRecording("work-pill");
      await settled(recorded);
      expect(heard).toEqual([["group", "track-1"]]);
    } finally {
      stopListening();
    }
  });
});

describe("Play timeline", () => {
  const destination = {
    compositionId: "group", compositionName: "Intro", startUs: 4_000_000, timecode: "00:00:04:00", playTimeline: true,
  };
  /** Starts a take placed at `startUs` with Play timeline; `sound` records the microphone. */
  const begin = ({ startUs = 4_000_000, sound = true, playTimeline = true } = {}) => {
    toggleRecording();
    beginRecording({
      sourceId: "screen:1:0", sourceName: "Monitor 1", name: "",
      ...(sound ? { microphoneId: "mic-1" } : {}),
      destination: { ...destination, startUs, playTimeline },
    });
  };
  const started = (at = timing) => mock.hooks!.onStarted({ width: 2, height: 2, fps: 60, codec: "avc1", encoder: "software" }, at);
  const rows = () => mock.log.mock.calls.map(([row]) => [row.level, row.i18n_key]);

  afterEach(() => { vi.useRealTimers(); });

  it("without a countdown: Start stops playback at the destination, and it plays when the recording's clock starts", () => {
    transport.set(true, true);
    begin();
    expect(transport.calls).toEqual(["pause", "seek 4000000"]);
    started();
    expect(transport.calls).toEqual(["pause", "seek 4000000", "play"]);
  });

  it("with a countdown: the playhead waits one count before the destination and plays from the count's start", () => {
    vi.useFakeTimers();
    mock.settings.countdown = 3;
    begin();
    expect(transport.calls).toEqual(["pause", "seek 1000000"]);
    mock.hooks!.onReady();
    expect(transport.calls.at(-1)).toBe("play");
    vi.advanceTimersByTime(3000);
    started();
    expect(transport.calls.filter((call) => call === "play"), "it is not started again with the clock").toHaveLength(1);
  });

  it("with a destination nearer 0 than the count, plays from 0 late enough to reach the destination as the count ends", () => {
    vi.useFakeTimers();
    mock.settings.countdown = 3;
    begin({ startUs: 1_000_000 });
    expect(transport.calls).toEqual(["pause", "seek 0"]);
    mock.hooks!.onReady();
    vi.advanceTimersByTime(1999);
    expect(transport.calls).not.toContain("play");
    vi.advanceTimersByTime(1);
    expect(transport.calls.at(-1)).toBe("play");
  });

  it("pauses and resumes playback with the recording, and stops it with Stop", () => {
    begin();
    started();
    transport.set(true, true);
    transport.calls = [];
    toggleRecordingPause();
    toggleRecordingPause();
    stopRecording("work-pill");
    expect(transport.calls).toEqual(["pause", "play", "pause"]);
  });

  it("stops playback when the take ends on its own", () => {
    begin();
    started();
    transport.set(true, true);
    transport.calls = [];
    mock.hooks!.onEnded();
    expect(transport.calls).toEqual(["pause"]);
  });

  it("cancelled during the count, stops playback and puts the playhead back where Start found it", () => {
    vi.useFakeTimers();
    mock.settings.countdown = 3;
    transport.playhead = 7_500_000;
    begin();
    mock.hooks!.onReady();
    transport.set(true, true);
    cancelRecording("escape");
    expect(transport.calls).toEqual(["pause", "seek 1000000", "play", "pause", "seek 7500000"]);
    expect(transport.playhead).toBe(7_500_000);
  });

  it("puts the playhead back when the take fails before its clock starts", async () => {
    transport.playhead = 7_500_000;
    begin();
    await settled({ kind: "failed", reason: "capture", detail: "", kept: null });
    expect(transport.calls.at(-1)).toBe("seek 7500000");
  });

  it("leaves playback the user stopped alone: the recording carries on, and pausing it starts nothing", () => {
    begin();
    started();
    transport.set(true, true);
    transport.set(false, false);
    transport.calls = [];
    toggleRecordingPause();
    toggleRecordingPause();
    stopRecording("work-pill");
    expect(transport.calls).toEqual([]);
    expect(mock.stop).toHaveBeenCalledOnce();
  });

  it("guards the recording: a stall stops playback, never the recording, and is said once in the work pill and the status log", () => {
    begin();
    started();
    transport.set(true, true);
    transport.calls = [];
    transport.light();
    expect(transport.calls).toEqual(["pause"]);
    expect(phase()).toBe("recording");
    expect(mock.stop).not.toHaveBeenCalled();
    expect(mock.setPaused).not.toHaveBeenCalled();
    expect(useRecordingStore.getState().playbackGuarded).toBe(true);
    // The user plays it again: theirs now, and the guard stays out of it.
    transport.set(true, true);
    transport.light();
    expect(transport.calls).toEqual(["pause"]);
    expect(rows()).toEqual([["warn", "log.recording_playback_guarded"]]);
  });

  it("acts on a stall that began during the count once the recording's clock starts", () => {
    vi.useFakeTimers();
    mock.settings.countdown = 3;
    begin();
    mock.hooks!.onReady();
    transport.set(true, true);
    transport.light();
    expect(transport.calls.at(-1), "nothing is recorded during the count").toBe("play");
    vi.advanceTimersByTime(3000);
    started();
    expect(transport.calls.at(-1)).toBe("pause");
    expect(useRecordingStore.getState().playbackGuarded).toBe(true);
  });

  it("does not take an underrun lit before its playback plays for one of its playback", () => {
    transport.underrun = true;
    begin();
    started();
    transport.set(true, true);
    expect(transport.calls.at(-1)).toBe("play");
    expect(useRecordingStore.getState().playbackGuarded).toBe(false);
  });

  it("keeps the editor on screen whatever Minimize says, which applies again without it", () => {
    mock.settings.minimize = true;
    begin();
    expect(mock.start.mock.calls[0]![1]).toMatchObject({ minimize: false });
    discardRecording();
    begin({ playTimeline: false });
    expect(mock.start.mock.calls[1]![1]).toMatchObject({ minimize: true });
  });

  it("is held off when the preview draws another composition: playback is left alone", () => {
    transport.previewDraws = false;
    begin();
    started();
    expect(useRecordingStore.getState().placing).toMatchObject({ playTimeline: false });
    expect(transport.calls).toEqual([]);
  });

  describe("placing a take recorded against it", () => {
    beforeEach(() => { vi.spyOn(performance, "now").mockReturnValue(10_000); });

    it("puts its sound where it was heard: the clock's lead on the crossing, less both latencies, on the next frame with the rest trimmed", async () => {
      transport.crossing = { crossingMs: 9_205, outputLatencyMs: 30 };
      begin();
      started({ clockStartMs: 9_000, inputLatencyMs: 10 });
      transport.set(true, true);
      stopRecording("work-pill");
      await settled(recorded);
      // 4 s + (9000 − 9205 − 30 − 10) ms = 3.755 s; the 25 fps grid's next frame is 3.76 s.
      expect(mock.place.mock.calls).toEqual([[{ compositionId: "group", mediaId: "m1", tStartUs: 3_760_000, srcInUs: 5_000 }]]);
      // Its row names each term, so a misplaced voice can be traced to the one that was off.
      expect(mock.log.mock.calls[0]![0]).toMatchObject({
        details: { t_start_us: 3_760_000, src_in_us: 5_000, lead_ms: -205, output_latency_ms: 30, input_latency_ms: 10 },
      });
    });

    it("places it at the destination when playback stopped before reaching it", async () => {
      transport.crossing = { crossingMs: 20_000, outputLatencyMs: 30 };
      begin();
      started({ clockStartMs: 9_000, inputLatencyMs: 10 });
      transport.set(true, true);
      stopRecording("work-pill");
      await settled(recorded);
      expect(mock.place.mock.calls[0]![0]).toMatchObject({ tStartUs: 4_000_000, srcInUs: 0 });
    });

    it("places a take of system sound alone at the destination: no voice heard the timeline", async () => {
      transport.crossing = { crossingMs: 9_205, outputLatencyMs: 30 };
      toggleRecording();
      beginRecording({ sourceId: "screen:1:0", sourceName: "Monitor 1", name: "", systemAudio: true, destination });
      started({ clockStartMs: 9_000, inputLatencyMs: 0 });
      transport.set(true, true);
      stopRecording("work-pill");
      await settled(recorded);
      expect(mock.place.mock.calls[0]![0]).toMatchObject({ tStartUs: 4_000_000, srcInUs: 0 });
    });

    it("places a take without sound at the destination", async () => {
      transport.crossing = { crossingMs: 9_205, outputLatencyMs: 30 };
      begin({ sound: false });
      started({ clockStartMs: 9_000, inputLatencyMs: 0 });
      transport.set(true, true);
      stopRecording("work-pill");
      await settled(recorded);
      expect(mock.place.mock.calls[0]![0]).toMatchObject({ tStartUs: 4_000_000, srcInUs: 0 });
    });
  });
});
