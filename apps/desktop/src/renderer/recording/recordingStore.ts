// The one recording the editor runs, and the source prompt that starts it.
// The prompt closes at Start; with a countdown set, the armed capture counts
// down first, and anything that would stop it cancels it. The recording then
// runs beside the editor and is paused and stopped from the status bar or the
// floating control, and stopped from the menu or the global shortcut. A
// recording placed on the timeline lands there in one commit once its file is
// in the media pool; with Play timeline the take plays its composition while
// it records (docs/features.md § Recording).
import { create } from "zustand";
import { notifyCommandRegistry } from "../commands/registry";
import { getProjectSettings, logEmit } from "../ipc";
import { placeRecordingIn } from "../ipc/compositionScoped";
import { useProjectStore } from "../state/projectStore";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { alignTake } from "./takeAlignment";
import {
  destinationPlayheadUs,
  measureCrossing,
  pauseTimeline,
  playTimeline,
  previewDraws,
  seekDestination,
  subscribePlayback,
  subscribeUnderrun,
  timelinePlaying,
  underrunActive,
} from "./timelinePlayback";
import {
  setRecordingClockPaused,
  startRecordingClock,
  type RecordingCancelSource,
  type RecordingClock,
  type RecordingStats,
  type RecordingStopSource,
} from "../../shared/recording";
import type { CommandOutcome } from "../shortcuts/useShortcuts";
import {
  startRecording,
  type RecordingFailure,
  type RecordingOutcome,
  type RecordingSession,
  type RecordingStartTiming,
  type RecordingTarget,
} from "./recorder";

export type RecordingPhase = "idle" | "choosing" | "starting" | "counting" | "recording" | "finishing";

interface RecordingState {
  phase: RecordingPhase;
  /** Seconds left before the recording starts; set only while counting. */
  countdown: number | null;
  /** The recorded time, and whether it is paused; null before the first recorded picture. */
  clock: RecordingClock | null;
  /** The recorded display's, window's or camera's name as the prompt listed it; null when the system picked. */
  sourceName: string | null;
  /** The accelerator that stops from any application; null when the system refused it. */
  stopShortcut: string | null;
  /** Where the take will land and what it holds; null when it goes to the media pool alone. */
  placing: RecordingPlacing | null;
  /** Play timeline's guard stopped playback during this take. */
  playbackGuarded: boolean;
}

/** Where a placed recording lands: a fresh top track of the composition, the clip starting at `startUs`. */
export interface RecordingDestination {
  compositionId: string;
  /** The composition's name as the prompt showed it, for the status log. */
  compositionName: string;
  /** Composition time on its frame grid. */
  startUs: number;
  /** `startUs` as the prompt showed it, for the status log. */
  timecode: string;
  /** Play the composition while recording, from the destination when the recording's clock starts. */
  playTimeline: boolean;
}

/** A destination with what the take records, which is what the timeline shows of it while it runs. */
export interface RecordingPlacing extends RecordingDestination {
  /** The project it was chosen in: a take finished in another one is not placed. */
  projectId: string | null;
  video: boolean;
  /** The microphone is in the file: a voice that heard the timeline, which alignment moves to where it heard it. */
  recordsVoice: boolean;
  /** Sound lands on the timeline: a sound-only take, or a video's sound paired as the project's import setting says. */
  sound: boolean;
  /** The typed name; null names the take by date and time. */
  name: string | null;
}

const IDLE: RecordingState = {
  phase: "idle", countdown: null, clock: null, sourceName: null, stopShortcut: null, placing: null, playbackGuarded: false,
};

export const useRecordingStore = create<RecordingState>(() => ({
  ...IDLE,
}));

let session: RecordingSession | null = null;
/** What stopped the running recording; null until something did. */
let stoppedBy: RecordingStopSource | null = null;
/** The next step of the countdown; null while none runs. */
let countdownTimer: ReturnType<typeof setTimeout> | null = null;
/** When the running take's clock started; null until it did. */
let startTiming: RecordingStartTiming | null = null;
/** Play timeline's hold on playback for the running take; null without Play timeline. */
let drive: Drive | null = null;
/** Who hears that a take landed, by its destination and the track it spawned. */
const placedListeners = new Set<(compositionId: string, trackId: string) => void>();
const set = useRecordingStore.setState;
const phase = (): RecordingPhase => useRecordingStore.getState().phase;

// The command's label and availability follow the phase.
useRecordingStore.subscribe((next, previous) => {
  if (next.phase !== previous.phase) notifyCommandRegistry();
});

/**
 * The one trigger: asks for a source when idle, stops a running recording,
 * cancels a countdown. Its log row says which it did: the command id alone
 * reads the same for all three.
 */
export function toggleRecording(): CommandOutcome | void {
  if (phase() === "idle") {
    set({ phase: "choosing" });
    return { message: "Shortcut: record: open the prompt", i18n_key: "log.shortcut_ok" };
  }
  if (phase() === "counting") {
    cancelRecording("command");
    return { message: "Shortcut: record: cancel the countdown", i18n_key: "log.shortcut_ok" };
  }
  if (phase() !== "recording") return;
  stopRecording("command");
  return { message: "Shortcut: record: stop the recording", i18n_key: "log.shortcut_ok" };
}

/** False while a recording is starting or being finished: neither can be acted on. */
export function recordingToggleEnabled(): boolean {
  return phase() !== "starting" && phase() !== "finishing";
}

export function recordingLabelKey(): string {
  return phase() === "idle" || phase() === "choosing" ? "actions.record" : "actions.stop_recording";
}

export function closeRecordingPrompt(): void {
  if (phase() === "choosing") set({ phase: "idle" });
}

/** What the prompt hands over at Start. */
export interface RecordingChoice extends RecordingTarget {
  /** What the user typed as the recording's name; blank names it by date and time. */
  name: string;
  /** Set when Place on timeline is on. */
  destination?: RecordingDestination;
}

/** Starts the chosen recording with the app's recording settings and closes the prompt. */
export function beginRecording({ name, destination, ...choice }: RecordingChoice): void {
  if (phase() !== "choosing") return;
  const target = { ...choice, name: name.trim() === "" ? null : name.trim() };
  const recordsSound = !!choice.microphoneId || !!choice.systemAudio;
  // Fixed here: switching tabs or moving the playhead during the take does not move where it lands.
  const placing: RecordingPlacing | null = destination ? {
    ...destination,
    // Playback plays what the preview draws; the dialog holds Play timeline off otherwise.
    playTimeline: destination.playTimeline && previewDraws(destination.compositionId),
    projectId: useProjectStore.getState().summary?.project_id ?? null,
    video: !choice.audioOnly,
    recordsVoice: !!choice.microphoneId,
    sound: recordsSound,
    name: target.name,
  } : null;
  set({ ...IDLE, phase: "starting", sourceName: choice.sourceName, placing });
  stoppedBy = null;
  startTiming = null;
  if (placing?.video && placing.sound) void showPairedSound(placing);
  const settings = useAppSettingsStore.getState().settings.recording;
  drive = placing?.playTimeline ? startDrive(placing, settings.countdown) : null;
  // A minimized editor is throttled and shows nothing: playing the timeline needs it on screen.
  const recordWith = drive ? { ...settings, minimize: false } : settings;
  const started = startRecording(target, recordWith, {
    onArmed: (stopShortcut) => set({ stopShortcut }),
    onReady: () => {
      if (session !== started || phase() !== "starting") return;
      // A destination nearer 0 than the count is long starts playing within the count.
      if (drive) drivePlayIn(drive, Math.max(0, settings.countdown * 1_000_000 - drive.startUs) / 1000);
      countDown(started, settings.countdown);
    },
    onStarted: (_stats, timing) => {
      if (session !== started) return;
      startTiming = timing;
      set({ phase: "recording", clock: startRecordingClock(Date.now()) });
      if (!drive) return;
      if (settings.countdown === 0) drivePlay(drive);
      // Playing since the count began: an underrun lit meanwhile belongs to this playback.
      else if (underrunActive()) guardRecording(drive);
    },
    onEnded: () => {
      // Ended on its own (a closed window, a lost input): the take is finishing, and its row stops growing.
      if (session !== started || phase() !== "recording") return;
      set({ phase: "finishing" });
      endDrive();
    },
    onPauseRequested: toggleRecordingPause,
    onStopRequested: stopRecording,
  });
  session = started;
  void started.outcome
    .catch((error: unknown): RecordingOutcome => ({
      kind: "failed", reason: "capture", detail: String(error instanceof Error ? error.message : error), kept: null,
    }))
    .then(async (outcome) => {
      if (session !== started) return;
      clearCountdown();
      const driven = drive;
      endDrive();
      // Nothing was recorded: the playhead goes back to where Start found it.
      if (driven && startTiming === null) seekDestination(driven.compositionId, driven.restoreUs);
      // The placeholder stays until the clip is committed.
      const placement = outcome.kind === "recorded" ? await place(outcome.mediaId, placing, driven) : null;
      // Discarded meanwhile: its project went away.
      if (session !== started) return;
      session = null;
      drive = null;
      set(IDLE);
      report(outcome, stoppedBy, placement);
    });
}

/**
 * A video's sound lands only when the project pairs a video's sound on import
 * (`auto_pair_audio_on_import`); the placeholder draws what will land. Read
 * once at Start, as the commit reads it at the end.
 */
async function showPairedSound(placing: RecordingPlacing): Promise<void> {
  const pairs = await getProjectSettings().then((settings) => settings.auto_pair_audio_on_import, () => true);
  const current = useRecordingStore.getState().placing;
  if (!pairs && current === placing) set({ placing: { ...placing, sound: false } });
}

/** Hears each placed take's destination and the track it spawned, until the returned function is called. */
export function onRecordingPlaced(listener: (compositionId: string, trackId: string) => void): () => void {
  placedListeners.add(listener);
  return () => {
    placedListeners.delete(listener);
  };
}

/**
 * Play timeline's hold on playback for one take. It plays and pauses
 * playback with the recording and stops it with the take; it lets go for
 * good once anything else stops playback, and never starts it again.
 */
interface Drive {
  compositionId: string;
  startUs: number;
  /** The destination's playhead before Start, where it goes back when nothing was recorded. */
  restoreUs: number;
  /** Playback is the take's to pause, resume and stop: false once the user, the guard or the material's end stopped it. */
  owned: boolean;
  /** The take asked playback to play and has not paused it since. */
  asked: boolean;
  /** Playback reaching the destination is measured until the take or the playback pauses before it does. */
  measuring: boolean;
  /** When playback's rendering reaches the destination, and the output latency then; null until measured. */
  crossing: { crossingMs: number; outputLatencyMs: number } | null;
  /** Playback waiting to start within the count. */
  timer: ReturnType<typeof setTimeout> | null;
  release(): void;
}

/**
 * Takes playback for a take with Play timeline: stops it and moves the
 * playhead one count before the destination (0 at the earliest), so that
 * played through the count, or from the clock's start without one, it crosses
 * the destination when the clock starts.
 */
function startDrive(placing: RecordingPlacing, countdownSeconds: number): Drive {
  const d: Drive = {
    compositionId: placing.compositionId, startUs: placing.startUs, restoreUs: destinationPlayheadUs(placing.compositionId),
    owned: true, asked: false, measuring: true, crossing: null, timer: null, release: () => {},
  };
  pauseTimeline();
  seekDestination(d.compositionId, Math.max(0, d.startUs - countdownSeconds * 1_000_000));
  const unsubscribePlayback = subscribePlayback(({ requested, playing }) => {
    if (drive !== d || !d.asked) return;
    if (!requested) {
      // The user, the material's end or a failure stopped it: the recording carries on without it.
      letGo(d, false);
      return;
    }
    // Each start of playing anchors the clock afresh; once past the destination the crossing stands.
    if (playing && d.measuring && (d.crossing === null || performance.now() < d.crossing.crossingMs)) {
      // A tab switched before the crossing plays another composition's clock.
      d.measuring = previewDraws(d.compositionId);
      d.crossing = d.measuring ? measureCrossing(d.startUs) : null;
    }
  });
  const unsubscribeUnderrun = subscribeUnderrun(() => {
    if (drive === d) guardRecording(d);
  });
  d.release = () => {
    unsubscribePlayback();
    unsubscribeUnderrun();
    if (d.timer !== null) clearTimeout(d.timer);
    d.timer = null;
  };
  return d;
}

function drivePlay(d: Drive): void {
  if (!d.owned) return;
  d.asked = true;
  playTimeline();
}

function drivePlayIn(d: Drive, delayMs: number): void {
  if (delayMs <= 0) return drivePlay(d);
  d.timer = setTimeout(() => {
    d.timer = null;
    if (drive === d) drivePlay(d);
  }, delayMs);
}

/**
 * The take stops asking for playback: paused with the recording (`keep`), or
 * for good. Stopped before it reached the destination, playback measured no
 * crossing the take can be aligned to.
 */
function letGo(d: Drive, keep: boolean): void {
  if (d.crossing === null || performance.now() < d.crossing.crossingMs) {
    d.crossing = null;
    d.measuring = false;
  }
  d.asked = false;
  d.owned = keep;
}

/** Stops the playback the take drives, for good; the drive is kept for the take's placement. */
function endDrive(): void {
  const d = drive;
  if (!d) return;
  const playing = d.asked;
  letGo(d, false);
  d.release();
  if (playing) pauseTimeline();
}

/**
 * The guard: playback that stalls while a take records against it starves
 * the display capture, and stopping playback gives the capture back within a
 * second (ADR 0202). It stops playback, never the recording, and says so once.
 */
function guardRecording(d: Drive): void {
  if (!d.asked || phase() !== "recording" || !timelinePlaying()) return;
  letGo(d, false);
  pauseTimeline();
  set({ playbackGuarded: true });
  const composition = useRecordingStore.getState().placing?.compositionName ?? "";
  emit("warn", "log.recording_playback_guarded", `Playback stopped to protect the recording of ${composition}; recording continues`, {
    composition,
  });
}

/** The measured terms a voice's placement was moved by (`alignTake`). */
interface Alignment {
  /** How far the recording's clock started after playback reached the start time. */
  leadMs: number;
  outputLatencyMs: number;
  inputLatencyMs: number;
}

type Placement =
  | { kind: "placed"; composition: string; timecode: string; tStartUs: number; srcInUs: number; aligned: Alignment | null }
  | { kind: "not-placed"; reason: "composition-gone" | "project-closed" | "refused"; composition: string; detail: string };

/**
 * Puts the imported take on a fresh top track of its destination, in one
 * commit (`place_recording`); null when it was not to be placed. A destination
 * that is gone leaves the take in the media pool. A take with the microphone
 * recorded against the playing timeline is moved so the voice lines up with
 * what it heard (`alignTake`).
 */
async function place(mediaId: string, placing: RecordingPlacing | null, driven: Drive | null): Promise<Placement | null> {
  if (!placing) return null;
  const composition = placing.compositionName;
  const summary = useProjectStore.getState().summary;
  if (!summary || summary.project_id !== placing.projectId) {
    return { kind: "not-placed", reason: "project-closed", composition, detail: "" };
  }
  const target = summary.compositions[placing.compositionId];
  if (!target) {
    return { kind: "not-placed", reason: "composition-gone", composition, detail: "" };
  }
  // System sound alone is not aligned: it is no voice answering the timeline,
  // and on Windows it never holds the timeline's own sound.
  const aligned: Alignment | null = placing.recordsVoice && driven?.crossing && startTiming
    ? {
        leadMs: startTiming.clockStartMs - driven.crossing.crossingMs,
        outputLatencyMs: driven.crossing.outputLatencyMs, inputLatencyMs: startTiming.inputLatencyMs,
      }
    : null;
  const { tStartUs, srcInUs } = aligned && driven?.crossing && startTiming
    ? alignTake({
        destinationUs: placing.startUs, clockStartMs: startTiming.clockStartMs, crossingMs: driven.crossing.crossingMs,
        outputLatencyMs: aligned.outputLatencyMs, inputLatencyMs: aligned.inputLatencyMs,
        fpsNum: target.fps_num, fpsDen: target.fps_den,
      })
    : { tStartUs: placing.startUs, srcInUs: 0 };
  try {
    const { trackId } = await placeRecordingIn({ compositionId: placing.compositionId, mediaId, tStartUs, srcInUs });
    for (const listener of placedListeners) listener(placing.compositionId, trackId);
    return { kind: "placed", composition, timecode: placing.timecode, tStartUs, srcInUs, aligned };
  } catch (error) {
    return { kind: "not-placed", reason: "refused", composition, detail: String(error instanceof Error ? error.message : error).slice(0, 500) };
  }
}

/** Shows `left` seconds, one step a second, then starts the held recording's clock. */
function countDown(running: RecordingSession, left: number): void {
  set({ phase: "counting", countdown: left });
  running.showCountdown(left);
  countdownTimer = setTimeout(() => {
    countdownTimer = null;
    if (left > 1) return countDown(running, left - 1);
    // Starting until the Worker reports the first recorded moment, as without a countdown.
    set({ phase: "starting", countdown: null });
    running.go();
  }, 1000);
}

function clearCountdown(): void {
  if (countdownTimer !== null) clearTimeout(countdownTimer);
  countdownTimer = null;
}

/**
 * Ends a countdown before anything is recorded: the capture closes, no file
 * is kept and nothing is imported. `by` goes into its log row.
 */
export function cancelRecording(by: RecordingCancelSource): void {
  if (phase() !== "counting") return;
  const driven = drive;
  discardRecording();
  if (driven) seekDestination(driven.compositionId, driven.restoreUs);
  emit("info", "log.recording_cancelled", `Recording cancelled before it started (by ${by})`, { cancelled_by: by });
}

/** Pauses a running recording, resumes a paused one. Paused time is not in the file. */
export function toggleRecordingPause(): void {
  const { clock } = useRecordingStore.getState();
  if (phase() !== "recording" || !clock) return;
  const paused = clock.pausedAt === null;
  session?.setPaused(paused);
  set({ clock: setRecordingClockPaused(clock, paused, Date.now()) });
  if (!drive?.owned) return;
  if (!paused) return drivePlay(drive);
  const playing = drive.asked;
  letGo(drive, true);
  if (playing) pauseTimeline();
}

/**
 * Ends the recording and adds it to the media pool; `by` goes into the
 * finished recording's log row. During the countdown it cancels instead.
 */
export function stopRecording(by: RecordingStopSource): void {
  if (phase() === "counting") return cancelRecording(by);
  if (phase() !== "recording") return;
  stoppedBy = by;
  set({ phase: "finishing" });
  endDrive();
  session?.stop();
}

/** Drops the prompt and any recording not yet finished: its project is going away. */
export function discardRecording(): void {
  const running = session;
  session = null;
  clearCountdown();
  endDrive();
  drive = null;
  running?.cancel();
  if (phase() !== "idle") set(IDLE);
}

function report(outcome: RecordingOutcome, by: RecordingStopSource | null, placement: Placement | null): void {
  if (outcome.kind === "cancelled") return;
  // Which control ended it, for every row a stop leads to; a recording that ended on its own has none.
  const stop = by ? { stopped_by: by } : {};
  const stopNote = by ? ` (stopped by ${by})` : "";
  if (outcome.kind === "failed") {
    emit("error", failureKey(outcome.reason, outcome.kept), `Recording failed: ${outcome.reason}${stopNote}`, {
      reason: outcome.reason, detail: outcome.detail, kept: outcome.kept, ...stop,
    });
    return;
  }
  const name = outcome.path.split(/[\\/]/).pop() ?? outcome.path;
  const stats = outcome.stats;
  // A placed take's row also says where it went: each success row has a `_placed` twin.
  const placed = placement?.kind === "placed" ? placement : null;
  const key = (base: string): string => placed ? `${base}_placed` : base;
  const where = placed
    ? {
        composition: placed.composition, timecode: placed.timecode, t_start_us: placed.tStartUs, src_in_us: placed.srcInUs,
        // What moved a voice from the typed start, so a misplaced take can be traced to its cause.
        ...(placed.aligned ? {
          lead_ms: Math.round(placed.aligned.leadMs * 10) / 10,
          output_latency_ms: Math.round(placed.aligned.outputLatencyMs * 10) / 10,
          input_latency_ms: Math.round(placed.aligned.inputLatencyMs * 10) / 10,
        } : {}),
      }
    : {};
  const whereNote = placed ? `; placed on ${placed.composition} at ${placed.timecode}` : "";
  if (outcome.endedEarly) {
    emit("warn", key("log.recording_ended_early"), `Recording stopped early (${outcome.endedEarly.reason}); ${name} holds what was recorded${whereNote}${stopNote}`, {
      name, reason: outcome.endedEarly.reason, detail: outcome.endedEarly.detail, media_id: outcome.mediaId, ...where, ...statsDetails(stats), ...stop,
    });
  } else if (stats && stats.skipped > 0) {
    emit("warn", key("log.recording_done_skipped"), `Recording added: ${name}; ${stats.skipped} pictures skipped, the encoder fell behind${whereNote}${stopNote}`, {
      name, skipped: stats.skipped, media_id: outcome.mediaId, ...where, ...statsDetails(stats), ...stop,
    });
  } else {
    emit("info", key("log.recording_done"), `Recording added: ${name}${whereNote}${stopNote}`, {
      name, media_id: outcome.mediaId, ...where, ...statsDetails(stats), ...stop,
    });
  }
  if (placement?.kind === "not-placed") {
    emit("warn", NOT_PLACED_KEYS[placement.reason], `Recording not placed on ${placement.composition} (${placement.reason}); ${name} is in the media pool`, {
      name, composition: placement.composition, reason: placement.reason, detail: placement.detail, media_id: outcome.mediaId,
    });
  }
}

const NOT_PLACED_KEYS: Record<Extract<Placement, { kind: "not-placed" }>["reason"], string> = {
  "composition-gone": "log.recording_not_placed_gone",
  "project-closed": "log.recording_not_placed_closed",
  refused: "log.recording_not_placed",
};

/** Reasons with a sentence of their own; any other names its code. */
const FAILURE_KEYS: Partial<Record<RecordingFailure, string>> = {
  audio: "log.recording_failed_audio",
  capture: "log.recording_failed_capture",
  "too-large": "log.recording_failed_too_large",
  "no-encoder": "log.recording_failed_no_encoder",
  "no-picture": "log.recording_failed_no_picture",
  file: "log.recording_failed_file",
};

function failureKey(reason: RecordingFailure, kept: string | null): string {
  if (reason === "import" && kept) return "log.recording_failed_import";
  // A kept file matters more than why the save failed.
  if (kept) return "log.recording_failed_kept";
  return FAILURE_KEYS[reason] ?? "log.recording_failed";
}

function statsDetails(stats: RecordingStats | null): Record<string, unknown> {
  return stats ? { ...stats } : {};
}

function emit(level: "info" | "warn" | "error", key: string, message: string, details: Record<string, unknown>): void {
  void logEmit({
    level,
    category: { kind: "Import" },
    source: { kind: "User" },
    message,
    i18n_key: key,
    i18n_args: details,
    details: { context: "recording", ...details },
  }).catch(() => {});
}
