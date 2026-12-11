// One screen recording, from the editor page's side: asks main to arm the
// capture, hands the pictures to the Worker, writes its slices through main,
// and imports the finished file. The Worker owns frame timing and encoding.
import i18n from "../i18n";
import { importMedia } from "../ipc";
import type {
  ScreenRecordingError,
  ScreenRecordingSettings,
  ScreenRecordingStats,
  ScreenRecordingStopRequest,
} from "../../shared/screenRecording";
import type { RecorderEvent, RecorderFailure, RecorderRequest } from "./protocol";
import { captureConstraints } from "./recordingPlan";

// Chromium's reader of a track's pictures; absent from the DOM typings.
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}

export type ScreenRecordingFailure =
  | ScreenRecordingError
  | RecorderFailure
  /** The finished file could not be added to the media pool. */
  | "import";

export type ScreenRecordingOutcome =
  | {
      kind: "recorded";
      path: string;
      mediaId: string;
      /** Null when the Worker died before it could report. */
      stats: ScreenRecordingStats | null;
      /** Set when the recording stopped by itself and holds what was written before. */
      endedEarly: { reason: ScreenRecordingFailure; detail: string } | null;
    }
  | { kind: "failed"; reason: ScreenRecordingFailure; detail: string; kept: string | null }
  | { kind: "cancelled" };

export interface ScreenRecordingSession {
  /** Stops or restarts the recorded time; the capture stays open while paused. */
  setPaused(paused: boolean): void;
  /** Ends the recording and keeps it. */
  stop(): void;
  /** Ends the recording and drops it. */
  cancel(): void;
  outcome: Promise<ScreenRecordingOutcome>;
}

export interface ScreenRecordingHooks {
  /** Main holds the capture grant; `stopShortcut` stops from any application, null when the system refused it. */
  onArmed(stopShortcut: string | null): void;
  /** The first picture is in the file. */
  onStarted(stats: Pick<ScreenRecordingStats, "width" | "height" | "fps" | "codec" | "encoder">): void;
  /** The floating control asked to pause or resume. */
  onPauseRequested(): void;
  /** The stop shortcut or the floating control asked to stop. */
  onStopRequested(by: ScreenRecordingStopRequest): void;
}

type End =
  | Extract<RecorderEvent, { type: "done" | "refused" }>
  | { type: "crashed"; detail: string }
  | { type: "cancelled" };

const text = (error: unknown): string => String(error instanceof Error ? error.message : error).slice(0, 500);

/** What to record, and what to call it. */
export interface ScreenRecordingTarget {
  /** Null where the system's own dialog picks the source. */
  sourceId: string | null;
  /** The source as the prompt named it, for the floating control; null leaves the capturer's name. */
  sourceName: string | null;
  /** Null names the file by date and time. */
  name: string | null;
}

export function startScreenRecording(
  { sourceId, sourceName, name }: ScreenRecordingTarget,
  settings: ScreenRecordingSettings,
  hooks: ScreenRecordingHooks,
): ScreenRecordingSession {
  const api = window.api.screenRecording;
  const id = crypto.randomUUID();
  let worker: Worker | null = null;
  let cancelled = false;
  let stopSent = false;
  let end: (value: End) => void = () => {};
  const ended = new Promise<End>((resolve) => { end = resolve; });

  const send = (request: RecorderRequest, transfer: Transferable[] = []): void => worker?.postMessage(request, transfer);
  const stop = (): void => {
    if (!worker || stopSent) return;
    stopSent = true;
    send({ type: "stop" });
  };
  const failed = (reason: ScreenRecordingFailure, detail: string, kept: string | null = null): ScreenRecordingOutcome =>
    ({ kind: "failed", reason, detail, kept });

  const outcome = (async (): Promise<ScreenRecordingOutcome> => {
    const armed = await api.begin({
      id, sourceId, name, minimize: settings.minimize,
      control: settings.float_control
        ? {
            stop: i18n.t("screen_recording.stop"), pause: i18n.t("screen_recording.pause"), resume: i18n.t("screen_recording.resume"),
            source: sourceName,
          }
        : null,
    });
    if (armed.kind === "error") return failed(armed.reason, "");
    hooks.onArmed(armed.stopShortcut);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: captureConstraints(settings), audio: false });
    } catch (error) {
      await api.cancel(id);
      return cancelled ? { kind: "cancelled" } : failed("capture", text(error));
    }
    const track = stream.getVideoTracks()[0];
    if (!track || cancelled) {
      for (const t of stream.getTracks()) t.stop();
      await api.cancel(id);
      return cancelled ? { kind: "cancelled" } : failed("capture", "The capture has no video track");
    }
    // Screen content is text and edges: spend bits on detail before motion.
    track.contentHint = "detail";

    const processor = new MediaStreamTrackProcessor({ track });
    worker = new Worker(new URL("./recorder.worker.ts", import.meta.url), { type: "module" });
    const unsubscribeStop = api.onStopRequested((requested, by) => { if (requested === id) hooks.onStopRequested(by); });
    const unsubscribePause = api.onPauseRequested((requested) => { if (requested === id) hooks.onPauseRequested(); });
    let writeError: unknown = null;
    worker.onmessage = (e: MessageEvent<RecorderEvent>) => {
      const event = e.data;
      if (event.type === "started") {
        void api.started(id);
        hooks.onStarted(event.stats);
      } else if (event.type === "chunk") {
        // Acknowledged even after a failed write, so the Worker can finish and report.
        const written = writeError === null ? api.append(id, new Uint8Array(event.data)) : Promise.resolve();
        void written
          .catch((error: unknown) => { writeError ??= error; stop(); })
          .then(() => send({ type: "chunk-ack" }));
      } else {
        end(event);
      }
    };
    worker.onerror = (e) => end({ type: "crashed", detail: e.message });
    send({ type: "start", pictures: processor.readable, settings: { fps: settings.fps, quality: settings.quality } }, [
      processor.readable as unknown as Transferable,
    ]);

    const result = await ended;
    unsubscribeStop();
    unsubscribePause();
    track.stop();
    worker.terminate();
    worker = null;

    if (result.type === "cancelled") {
      await api.cancel(id);
      return { kind: "cancelled" };
    }
    if (result.type === "refused") {
      await api.cancel(id);
      return failed(result.reason, result.detail);
    }
    // Whatever reached the disk is kept, including after a failure part-way.
    const finished = await api.finish(id);
    if (finished.kind === "error") return failed(finished.reason, finished.detail, finished.kept);
    let mediaId: string;
    try {
      mediaId = await importMedia(finished.path);
    } catch (error) {
      return failed("import", text(error), finished.path);
    }
    const endedEarly: { reason: ScreenRecordingFailure; detail: string } | null =
      writeError !== null ? { reason: "file", detail: text(writeError) }
        : result.type === "crashed" ? { reason: "encoder", detail: result.detail }
          : result.failure;
    return {
      kind: "recorded", path: finished.path, mediaId,
      stats: result.type === "done" ? result.stats : null,
      endedEarly,
    };
  })();

  return {
    setPaused: (paused) => {
      if (stopSent || !worker) return;
      send({ type: "pause", paused });
      void api.paused(id, paused);
    },
    stop,
    cancel: () => {
      cancelled = true;
      end({ type: "cancelled" });
    },
    outcome,
  };
}
