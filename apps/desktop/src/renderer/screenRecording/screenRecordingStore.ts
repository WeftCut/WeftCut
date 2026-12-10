// The one screen recording the editor runs, and the source prompt that starts
// it. The prompt closes at Start; the recording then runs beside the editor and
// is stopped from the status bar, the menu or the global shortcut.
import { create } from "zustand";
import { notifyCommandRegistry } from "../commands/registry";
import { logEmit } from "../ipc";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import type { ScreenRecordingStats } from "../../shared/screenRecording";
import {
  startScreenRecording,
  type ScreenRecordingFailure,
  type ScreenRecordingOutcome,
  type ScreenRecordingSession,
} from "./recorder";

export type ScreenRecordingPhase = "idle" | "choosing" | "starting" | "recording" | "finishing";

interface ScreenRecordingState {
  phase: ScreenRecordingPhase;
  /** `Date.now()` at the first recorded picture. */
  startedAt: number | null;
  /** The accelerator that stops from any application; null when the system refused it. */
  stopShortcut: string | null;
}

export const useScreenRecordingStore = create<ScreenRecordingState>(() => ({
  phase: "idle",
  startedAt: null,
  stopShortcut: null,
}));

let session: ScreenRecordingSession | null = null;
const set = useScreenRecordingStore.setState;
const phase = (): ScreenRecordingPhase => useScreenRecordingStore.getState().phase;

// The command's label and availability follow the phase.
useScreenRecordingStore.subscribe((next, previous) => {
  if (next.phase !== previous.phase) notifyCommandRegistry();
});

/** The one trigger: asks for a source when idle, stops a running recording. */
export function toggleScreenRecording(): void {
  if (phase() === "idle") set({ phase: "choosing" });
  else stopScreenRecording();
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

/** Starts recording `sourceId` with the app's recording settings and closes the prompt. */
export function beginScreenRecording(sourceId: string | null): void {
  if (phase() !== "choosing") return;
  set({ phase: "starting", startedAt: null, stopShortcut: null });
  const started = startScreenRecording(sourceId, useAppSettingsStore.getState().settings.screen_recording, {
    onArmed: (stopShortcut) => set({ stopShortcut }),
    onStarted: () => set({ phase: "recording", startedAt: Date.now() }),
  });
  session = started;
  void started.outcome
    .catch((error: unknown): ScreenRecordingOutcome => ({
      kind: "failed", reason: "capture", detail: String(error instanceof Error ? error.message : error), kept: null,
    }))
    .then((outcome) => {
      if (session !== started) return;
      session = null;
      set({ phase: "idle", startedAt: null, stopShortcut: null });
      report(outcome);
    });
}

/** Ends the recording and adds it to the media pool. */
export function stopScreenRecording(): void {
  if (phase() !== "recording") return;
  set({ phase: "finishing" });
  session?.stop();
}

/** Drops the prompt and any recording not yet finished: its project is going away. */
export function discardScreenRecording(): void {
  const running = session;
  session = null;
  running?.cancel();
  if (phase() !== "idle") set({ phase: "idle", startedAt: null, stopShortcut: null });
}

function report(outcome: ScreenRecordingOutcome): void {
  if (outcome.kind === "cancelled") return;
  if (outcome.kind === "failed") {
    emit("error", failureKey(outcome.reason, outcome.kept), `Screen recording failed: ${outcome.reason}`, {
      reason: outcome.reason, detail: outcome.detail, kept: outcome.kept,
    });
    return;
  }
  const name = outcome.path.split(/[\\/]/).pop() ?? outcome.path;
  const stats = outcome.stats;
  if (outcome.endedEarly) {
    emit("warn", "log.screen_recording_ended_early", `Screen recording stopped early (${outcome.endedEarly.reason}); ${name} holds what was recorded`, {
      name, reason: outcome.endedEarly.reason, detail: outcome.endedEarly.detail, media_id: outcome.mediaId, ...statsDetails(stats),
    });
  } else if (stats && stats.skipped > 0) {
    emit("warn", "log.screen_recording_done_skipped", `Screen recording added: ${name}; ${stats.skipped} pictures skipped, the encoder fell behind`, {
      name, skipped: stats.skipped, media_id: outcome.mediaId, ...statsDetails(stats),
    });
  } else {
    emit("info", "log.screen_recording_done", `Screen recording added: ${name}`, {
      name, media_id: outcome.mediaId, ...statsDetails(stats),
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
