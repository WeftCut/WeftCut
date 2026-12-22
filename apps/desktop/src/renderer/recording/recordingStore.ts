// The one recording the editor runs, and the source prompt that starts it.
// The prompt closes at Start; with a countdown set, the armed capture counts
// down first, and anything that would stop it cancels it. The recording then
// runs beside the editor and is paused and stopped from the status bar or the
// floating control, and stopped from the menu or the global shortcut. A
// recording placed on the timeline lands there in one commit once its file is
// in the media pool (docs/features.md § Recording).
import { create } from "zustand";
import { notifyCommandRegistry } from "../commands/registry";
import { logEmit } from "../ipc";
import { placeRecordingIn } from "../ipc/compositionScoped";
import { useProjectStore } from "../state/projectStore";
import { useAppSettingsStore } from "../settings/appSettingsStore";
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
  /** Play the timeline while recording; carried with the destination, which nothing reads yet. */
  playTimeline: boolean;
}

/** A destination with what the take records, which is what the timeline shows of it while it runs. */
export interface RecordingPlacing extends RecordingDestination {
  /** The project it was chosen in: a take finished in another one is not placed. */
  projectId: string | null;
  video: boolean;
  /** Any sound: the microphone or the system's. */
  sound: boolean;
  /** The typed name; null names the take by date and time. */
  name: string | null;
}

const IDLE: RecordingState = { phase: "idle", countdown: null, clock: null, sourceName: null, stopShortcut: null, placing: null };

export const useRecordingStore = create<RecordingState>(() => ({
  ...IDLE,
}));

let session: RecordingSession | null = null;
/** What stopped the running recording; null until something did. */
let stoppedBy: RecordingStopSource | null = null;
/** The next step of the countdown; null while none runs. */
let countdownTimer: ReturnType<typeof setTimeout> | null = null;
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
  // Fixed here: switching tabs or moving the playhead during the take does not move where it lands.
  const placing: RecordingPlacing | null = destination ? {
    ...destination,
    projectId: useProjectStore.getState().summary?.project_id ?? null,
    video: !choice.audioOnly,
    sound: !!choice.microphoneId || !!choice.systemAudio,
    name: target.name,
  } : null;
  set({ ...IDLE, phase: "starting", sourceName: choice.sourceName, placing });
  stoppedBy = null;
  const settings = useAppSettingsStore.getState().settings.recording;
  const started = startRecording(target, settings, {
    onArmed: (stopShortcut) => set({ stopShortcut }),
    onReady: () => {
      if (session === started && phase() === "starting") countDown(started, settings.countdown);
    },
    onStarted: () => set({ phase: "recording", clock: startRecordingClock(Date.now()) }),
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
      // The placeholder stays until the clip is committed.
      const placement = outcome.kind === "recorded" ? await place(outcome.mediaId, placing) : null;
      // Discarded meanwhile: its project went away.
      if (session !== started) return;
      session = null;
      set(IDLE);
      report(outcome, stoppedBy, placement);
    });
}

type Placement =
  | { kind: "placed"; composition: string; timecode: string }
  | { kind: "not-placed"; reason: "composition-gone" | "project-closed" | "refused"; composition: string; detail: string };

/**
 * Puts the imported take on a fresh top track of its destination, in one
 * commit (`place_recording`); null when it was not to be placed. A destination
 * that is gone leaves the take in the media pool.
 */
async function place(mediaId: string, placing: RecordingPlacing | null): Promise<Placement | null> {
  if (!placing) return null;
  const composition = placing.compositionName;
  const summary = useProjectStore.getState().summary;
  if (!summary || summary.project_id !== placing.projectId) {
    return { kind: "not-placed", reason: "project-closed", composition, detail: "" };
  }
  if (!summary.compositions[placing.compositionId]) {
    return { kind: "not-placed", reason: "composition-gone", composition, detail: "" };
  }
  try {
    await placeRecordingIn({ compositionId: placing.compositionId, mediaId, tStartUs: placing.startUs });
    return { kind: "placed", composition, timecode: placing.timecode };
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
  discardRecording();
  emit("info", "log.recording_cancelled", `Recording cancelled before it started (by ${by})`, { cancelled_by: by });
}

/** Pauses a running recording, resumes a paused one. Paused time is not in the file. */
export function toggleRecordingPause(): void {
  const { clock } = useRecordingStore.getState();
  if (phase() !== "recording" || !clock) return;
  const paused = clock.pausedAt === null;
  session?.setPaused(paused);
  set({ clock: setRecordingClockPaused(clock, paused, Date.now()) });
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
  session?.stop();
}

/** Drops the prompt and any recording not yet finished: its project is going away. */
export function discardRecording(): void {
  const running = session;
  session = null;
  clearCountdown();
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
  const where = placed ? { composition: placed.composition, timecode: placed.timecode } : {};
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
