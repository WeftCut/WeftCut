// The Record Screen dialog's state and the one recording it runs. Rendered by
// App like the other prompts; a recording outlives the dialog being hidden by
// a minimized window, never the window itself.
import { create } from "zustand";
import { logEmit } from "../ipc";
import {
  DEFAULT_SCREEN_RECORDING_SETTINGS,
  type ScreenRecordingSettings,
  type ScreenRecordingStats,
} from "../../shared/screenRecording";
import {
  startScreenRecording,
  type ScreenRecordingFailure,
  type ScreenRecordingOutcome,
  type ScreenRecordingSession,
} from "./recorder";

export type ScreenRecordingPhase = "closed" | "choosing" | "starting" | "recording" | "finishing";

export interface ScreenRecordingFault {
  reason: ScreenRecordingFailure;
  detail: string;
  /** A file that still holds the recording, when one was kept. */
  kept: string | null;
}

interface ScreenRecordingState {
  phase: ScreenRecordingPhase;
  settings: ScreenRecordingSettings;
  /** `performance.now()` at the first recorded picture. */
  startedAtMs: number | null;
  stopShortcut: string | null;
  fault: ScreenRecordingFault | null;
}

export const useScreenRecordingStore = create<ScreenRecordingState>(() => ({
  phase: "closed",
  settings: DEFAULT_SCREEN_RECORDING_SETTINGS,
  startedAtMs: null,
  stopShortcut: null,
  fault: null,
}));

let session: ScreenRecordingSession | null = null;
const set = useScreenRecordingStore.setState;

export function openScreenRecordingPrompt(): void {
  if (useScreenRecordingStore.getState().phase === "closed") set({ phase: "choosing", fault: null });
}

export function closeScreenRecordingPrompt(): void {
  if (useScreenRecordingStore.getState().phase === "choosing") set({ phase: "closed", fault: null });
}

export function setScreenRecordingSettings(patch: Partial<ScreenRecordingSettings>): void {
  set((s) => ({ settings: { ...s.settings, ...patch } }));
}

export function beginScreenRecording(sourceId: string | null): void {
  const state = useScreenRecordingStore.getState();
  if (state.phase !== "choosing") return;
  set({ phase: "starting", fault: null, startedAtMs: null, stopShortcut: null });
  const started = startScreenRecording(sourceId, state.settings, {
    onArmed: (stopShortcut) => set({ stopShortcut }),
    onStarted: () => set({ phase: "recording", startedAtMs: performance.now() }),
  });
  session = started;
  void started.outcome
    .catch((error: unknown): ScreenRecordingOutcome => ({
      kind: "failed", reason: "capture", detail: String(error instanceof Error ? error.message : error), kept: null,
    }))
    .then((outcome) => {
      if (session === started) session = null;
      settle(outcome);
    });
}

/** Ends the recording and adds it to the media pool. */
export function stopScreenRecording(): void {
  if (useScreenRecordingStore.getState().phase !== "recording") return;
  set({ phase: "finishing" });
  session?.stop();
}

/** Ends the recording and drops it. */
export function discardScreenRecording(): void {
  const phase = useScreenRecordingStore.getState().phase;
  if (phase === "starting" || phase === "recording") session?.cancel();
}

function settle(outcome: ScreenRecordingOutcome): void {
  if (outcome.kind === "cancelled") {
    set({ phase: "closed", startedAtMs: null });
    return;
  }
  if (outcome.kind === "failed") {
    // Back to the source list with the reason on it; the log keeps the record.
    set({ phase: "choosing", startedAtMs: null, fault: { reason: outcome.reason, detail: outcome.detail, kept: outcome.kept } });
    report("error", "log.screen_recording_failed", `Screen recording failed: ${outcome.reason}`, {
      reason: outcome.reason, detail: outcome.detail, kept: outcome.kept,
    });
    return;
  }
  set({ phase: "closed", startedAtMs: null });
  const name = outcome.path.split(/[\\/]/).pop() ?? outcome.path;
  const stats = outcome.stats;
  if (outcome.endedEarly) {
    report("warn", "log.screen_recording_ended_early", `Screen recording stopped early (${outcome.endedEarly.reason}); ${name} holds what was recorded`, {
      name, reason: outcome.endedEarly.reason, detail: outcome.endedEarly.detail, media_id: outcome.mediaId, ...statsDetails(stats),
    });
  } else if (stats && stats.skipped > 0) {
    report("warn", "log.screen_recording_done_skipped", `Screen recording added: ${name}; ${stats.skipped} pictures skipped, the encoder fell behind`, {
      name, skipped: stats.skipped, media_id: outcome.mediaId, ...statsDetails(stats),
    });
  } else {
    report("info", "log.screen_recording_done", `Screen recording added: ${name}`, {
      name, media_id: outcome.mediaId, ...statsDetails(stats),
    });
  }
}

function statsDetails(stats: ScreenRecordingStats | null): Record<string, unknown> {
  return stats ? { ...stats } : {};
}

function report(level: "info" | "warn" | "error", key: string, message: string, details: Record<string, unknown>): void {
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
