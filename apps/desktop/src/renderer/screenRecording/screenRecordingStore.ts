// The one screen recording the editor runs, and the source prompt that starts
// it. The prompt closes at Start; the recording then runs beside the editor and
// is paused and stopped from the status bar or the floating control, and
// stopped from the menu or the global shortcut.
import { create } from "zustand";
import { notifyCommandRegistry } from "../commands/registry";
import { logEmit } from "../ipc";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import {
  setRecordingClockPaused,
  startRecordingClock,
  type ScreenRecordingClock,
  type ScreenRecordingStats,
  type ScreenRecordingStopSource,
} from "../../shared/screenRecording";
import type { CommandOutcome } from "../shortcuts/useShortcuts";
import {
  startScreenRecording,
  type ScreenRecordingFailure,
  type ScreenRecordingOutcome,
  type ScreenRecordingSession,
} from "./recorder";

export type ScreenRecordingPhase = "idle" | "choosing" | "starting" | "recording" | "finishing";

interface ScreenRecordingState {
  phase: ScreenRecordingPhase;
  /** The recorded time, and whether it is paused; null before the first recorded picture. */
  clock: ScreenRecordingClock | null;
  /** The recorded display's or window's name as the prompt listed it; null when the system picked. */
  sourceName: string | null;
  /** The accelerator that stops from any application; null when the system refused it. */
  stopShortcut: string | null;
}

const IDLE: ScreenRecordingState = { phase: "idle", clock: null, sourceName: null, stopShortcut: null };

export const useScreenRecordingStore = create<ScreenRecordingState>(() => ({
  ...IDLE,
}));

let session: ScreenRecordingSession | null = null;
/** What stopped the running recording; null until something did. */
let stoppedBy: ScreenRecordingStopSource | null = null;
const set = useScreenRecordingStore.setState;
const phase = (): ScreenRecordingPhase => useScreenRecordingStore.getState().phase;

// The command's label and availability follow the phase.
useScreenRecordingStore.subscribe((next, previous) => {
  if (next.phase !== previous.phase) notifyCommandRegistry();
});

/**
 * The one trigger: asks for a source when idle, stops a running recording. Its
 * log row says which it did: the command id alone reads the same for both.
 */
export function toggleScreenRecording(): CommandOutcome | void {
  if (phase() === "idle") {
    set({ phase: "choosing" });
    return { message: "Shortcut: recordScreen: open the prompt", i18n_key: "log.shortcut_ok" };
  }
  if (phase() !== "recording") return;
  stopScreenRecording("command");
  return { message: "Shortcut: recordScreen: stop the recording", i18n_key: "log.shortcut_ok" };
}

/** False while a recording is starting or being finished: neither can be acted on. */
export function screenRecordingToggleEnabled(): boolean {
  return phase() !== "starting" && phase() !== "finishing";
}

export function screenRecordingLabelKey(): string {
  return phase() === "idle" || phase() === "choosing" ? "actions.record_screen" : "actions.stop_screen_recording";
}

export function closeScreenRecordingPrompt(): void {
  if (phase() === "choosing") set({ phase: "idle" });
}

/** What the prompt hands over at Start. */
export interface ScreenRecordingChoice {
  /** Null where the system's own dialog picks the source. */
  sourceId: string | null;
  /** The source's name in the prompt's list, shown while recording. */
  sourceName: string | null;
  /** What the user typed as the recording's name; blank names it by date and time. */
  name: string;
}

/** Starts the chosen recording with the app's recording settings and closes the prompt. */
export function beginScreenRecording({ sourceId, sourceName, name }: ScreenRecordingChoice): void {
  if (phase() !== "choosing") return;
  set({ ...IDLE, phase: "starting", sourceName });
  stoppedBy = null;
  const target = { sourceId, sourceName, name: name.trim() === "" ? null : name.trim() };
  const started = startScreenRecording(target, useAppSettingsStore.getState().settings.screen_recording, {
    onArmed: (stopShortcut) => set({ stopShortcut }),
    onStarted: () => set({ phase: "recording", clock: startRecordingClock(Date.now()) }),
    onPauseRequested: toggleScreenRecordingPause,
    onStopRequested: stopScreenRecording,
  });
  session = started;
  void started.outcome
    .catch((error: unknown): ScreenRecordingOutcome => ({
      kind: "failed", reason: "capture", detail: String(error instanceof Error ? error.message : error), kept: null,
    }))
    .then((outcome) => {
      if (session !== started) return;
      session = null;
      set(IDLE);
      report(outcome, stoppedBy);
    });
}

/** Pauses a running recording, resumes a paused one. Paused time is not in the file. */
export function toggleScreenRecordingPause(): void {
  const { clock } = useScreenRecordingStore.getState();
  if (phase() !== "recording" || !clock) return;
  const paused = clock.pausedAt === null;
  session?.setPaused(paused);
  set({ clock: setRecordingClockPaused(clock, paused, Date.now()) });
}

/** Ends the recording and adds it to the media pool; `by` goes into the finished recording's log row. */
export function stopScreenRecording(by: ScreenRecordingStopSource): void {
  if (phase() !== "recording") return;
  stoppedBy = by;
  set({ phase: "finishing" });
  session?.stop();
}

/** Drops the prompt and any recording not yet finished: its project is going away. */
export function discardScreenRecording(): void {
  const running = session;
  session = null;
  running?.cancel();
  if (phase() !== "idle") set(IDLE);
}

function report(outcome: ScreenRecordingOutcome, by: ScreenRecordingStopSource | null): void {
  if (outcome.kind === "cancelled") return;
  // Which control ended it, for every row a stop leads to; a recording that ended on its own has none.
  const stop = by ? { stopped_by: by } : {};
  const stopNote = by ? ` (stopped by ${by})` : "";
  if (outcome.kind === "failed") {
    emit("error", failureKey(outcome.reason, outcome.kept), `Screen recording failed: ${outcome.reason}${stopNote}`, {
      reason: outcome.reason, detail: outcome.detail, kept: outcome.kept, ...stop,
    });
    return;
  }
  const name = outcome.path.split(/[\\/]/).pop() ?? outcome.path;
  const stats = outcome.stats;
  if (outcome.endedEarly) {
    emit("warn", "log.screen_recording_ended_early", `Screen recording stopped early (${outcome.endedEarly.reason}); ${name} holds what was recorded${stopNote}`, {
      name, reason: outcome.endedEarly.reason, detail: outcome.endedEarly.detail, media_id: outcome.mediaId, ...statsDetails(stats), ...stop,
    });
  } else if (stats && stats.skipped > 0) {
    emit("warn", "log.screen_recording_done_skipped", `Screen recording added: ${name}; ${stats.skipped} pictures skipped, the encoder fell behind${stopNote}`, {
      name, skipped: stats.skipped, media_id: outcome.mediaId, ...statsDetails(stats), ...stop,
    });
  } else {
    emit("info", "log.screen_recording_done", `Screen recording added: ${name}${stopNote}`, {
      name, media_id: outcome.mediaId, ...statsDetails(stats), ...stop,
    });
  }
}

/** Reasons with a sentence of their own; any other names its code. */
const FAILURE_KEYS: Partial<Record<ScreenRecordingFailure, string>> = {
  capture: "log.screen_recording_failed_capture",
  "too-large": "log.screen_recording_failed_too_large",
  "no-encoder": "log.screen_recording_failed_no_encoder",
  "no-picture": "log.screen_recording_failed_no_picture",
  file: "log.screen_recording_failed_file",
};

function failureKey(reason: ScreenRecordingFailure, kept: string | null): string {
  if (reason === "import" && kept) return "log.screen_recording_failed_import";
  // A kept file matters more than why the save failed.
  if (kept) return "log.screen_recording_failed_kept";
  return FAILURE_KEYS[reason] ?? "log.screen_recording_failed";
}

function statsDetails(stats: ScreenRecordingStats | null): Record<string, unknown> {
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
    details: { context: "screen_recording", ...details },
  }).catch(() => {});
}
