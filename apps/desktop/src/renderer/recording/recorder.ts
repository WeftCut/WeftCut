// One recording, from the editor page's side: asks main to arm the
// capture, hands the pictures to the Worker, writes its slices through main,
// and imports the finished file. The Worker owns frame timing and encoding.
import i18n from "../i18n";
import { importMedia } from "../ipc";
import type {
  RecordingError,
  RecordingSettings,
  RecordingStats,
  RecordingStopRequest,
} from "../../shared/recording";
import type { RecorderEvent, RecorderFailure, RecorderRequest } from "./protocol";
import { captureConstraints } from "./recordingPlan";

// Chromium's reader of a track's pictures; absent from the DOM typings.
declare class MediaStreamTrackProcessor<T = VideoFrame> {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<T>;
}

export type RecordingFailure =
  | RecordingError
  | RecorderFailure
  /** The finished file could not be added to the media pool. */
  | "import";

export type RecordingOutcome =
  | {
      kind: "recorded";
      path: string;
      mediaId: string;
      /** Null when the Worker died before it could report. */
      stats: RecordingStats | null;
      /** Set when the recording stopped by itself and holds what was written before. */
      endedEarly: { reason: RecordingFailure; detail: string } | null;
    }
  | { kind: "failed"; reason: RecordingFailure; detail: string; kept: string | null }
  | { kind: "cancelled" };

export interface RecordingSession {
  /** Stops or restarts the recorded time; the capture stays open while paused. */
  setPaused(paused: boolean): void;
  /** Ends the recording and keeps it. */
  stop(): void;
  /** Ends the recording and drops it. */
  cancel(): void;
  /** Starts a held recording's clock: what is captured from now on is recorded. */
  go(): void;
  /** Shows `seconds` left on the floating control while a held recording counts down. */
  showCountdown(seconds: number): void;
  outcome: Promise<RecordingOutcome>;
}

export interface RecordingHooks {
  /** Main holds the capture grant; `stopShortcut` stops from any application, null when the system refused it. */
  onArmed(stopShortcut: string | null): void;
  /**
   * With a countdown in the settings: the capture, any system picker and the
   * encoder are past, and nothing is recorded until `go`.
   */
  onReady(): void;
  /** The first picture is in the file, or a recording without picture began; null stats: no picture. */
  onStarted(stats: Pick<RecordingStats, "width" | "height" | "fps" | "codec" | "encoder"> | null, timing: RecordingStartTiming): void;
  /** The recording's clock stopped, by Stop or on its own; the file is still being finished and imported. */
  onEnded(): void;
  /** The floating control asked to pause or resume. */
  onPauseRequested(): void;
  /** The stop shortcut or the floating control asked to stop. */
  onStopRequested(by: RecordingStopRequest): void;
}

/** When the recording's clock started, and how late its microphone hears. */
export interface RecordingStartTiming {
  /** Slot 0, in this page's `performance.now()` ms. */
  clockStartMs: number;
  /** The microphone track's own latency estimate; 0 without a microphone or where the track reports none. */
  inputLatencyMs: number;
}

type End =
  | Extract<RecorderEvent, { type: "done" | "refused" }>
  | { type: "crashed"; detail: string }
  | { type: "cancelled" };

/** A track's `latency` setting in ms; 0 where the platform does not report it. */
function trackLatencyMs(track: MediaStreamTrack | undefined): number {
  // Absent from the DOM typings, and not reported by every platform's capture.
  const seconds = (track?.getSettings() as { latency?: unknown } | undefined)?.latency;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

const text = (error: unknown): string => String(error instanceof Error ? error.message : error).slice(0, 500);

/** What to record, and what to call it. */
export interface RecordingTarget {
  cameraId?: string;
  /** No picture: the microphone alone, finished as MP3. Needs `microphoneId`. */
  audioOnly?: boolean;
  microphoneId?: string;
  systemAudio?: boolean;
  /** Null where the system's own dialog picks the source. */
  sourceId: string | null;
  /** The source as the prompt named it, for the floating control; null leaves the capturer's name. */
  sourceName: string | null;
  /** Null names the file by date and time. */
  name: string | null;
}

export function startRecording(
  { sourceId, sourceName, name, cameraId, microphoneId, systemAudio = false, audioOnly = false }: RecordingTarget,
  settings: RecordingSettings,
  hooks: RecordingHooks,
): RecordingSession {
  const api = window.api.recording;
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
  const failed = (reason: RecordingFailure, detail: string, kept: string | null = null): RecordingOutcome =>
    ({ kind: "failed", reason, detail, kept });

  const outcome = (async (): Promise<RecordingOutcome> => {
    const channels = systemAudio ? 2 : 1;
    const armed = await api.begin({
      id, sourceId, name, minimize: settings.minimize,
      camera: !!cameraId, systemAudio, ...(audioOnly ? { audioOnly } : {}),
      ...(microphoneId || systemAudio ? { audioChannels: channels } : {}),
      control: settings.float_control
        ? {
            stop: i18n.t("recording.stop"), pause: i18n.t("recording.pause"), resume: i18n.t("recording.resume"),
            cancel: i18n.t("recording.cancel"), starting: i18n.t("recording.control_starting"),
            source: sourceName?.slice(0, 100) ?? null,
          }
        : null,
    });
    if (armed.kind === "error") return failed(armed.reason, "");
    if (cancelled) {
      await api.cancel(id);
      return { kind: "cancelled" };
    }
    hooks.onArmed(armed.stopShortcut);

    const tracks: MediaStreamTrack[] = [];
    const keep = (stream: MediaStream): MediaStream => {
      tracks.push(...stream.getTracks());
      if (cancelled) throw new Error("Recording cancelled");
      return stream;
    };
    const release = (): void => {
      for (const t of tracks) t.stop();
      worker?.terminate();
      worker = null;
    };
    let pictures: ReadableStream<VideoFrame> | null = null;
    const audio: ReadableStream<AudioData>[] = [];
    let lostAudio = false;
    let openingSound = false;
    let inputLatencyMs = 0;
    try {
      const video = captureConstraints(settings);
      const stream = audioOnly ? null : keep(cameraId
        ? await navigator.mediaDevices.getUserMedia({ video: { ...video, deviceId: { exact: cameraId } } })
        : await navigator.mediaDevices.getDisplayMedia({
            video,
            // LANDMINE — Chromium's speech processing lowers the Linux monitor gain and downmixes stereo.
            audio: systemAudio && { autoGainControl: false, echoCancellation: false, noiseSuppression: false },
          }));
      const track = stream?.getVideoTracks()[0] ?? null;
      if (stream && !track) throw new Error("The capture has no video track");
      if (track) track.contentHint = cameraId ? "motion" : "detail";
      if (audioOnly && !microphoneId) throw new Error("A recording without picture needs a microphone");
      if (microphoneId || systemAudio) {
        openingSound = true;
        const inputs = systemAudio && stream ? [stream] : [];
        if (microphoneId) {
          const mic = keep(await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: microphoneId } } }));
          inputLatencyMs = trackLatencyMs(mic.getAudioTracks()[0]);
          inputs.push(mic);
        }
        for (const input of inputs) {
          const sound = input.getAudioTracks()[0];
          if (!sound || sound.readyState === "ended") throw new Error("No audio track from the selected source");
          sound.onended = () => { lostAudio = true; stop(); };
          // Each track is read as captured and summed in the Worker. LANDMINE — a
          // Web Audio mix stamps its packets by arrival time, and that jitter
          // drops sound under load.
          audio.push(new MediaStreamTrackProcessor<AudioData>({ track: sound }).readable);
        }
        openingSound = false;
      }
      if (cancelled || track?.readyState === "ended" || lostAudio) throw new Error("Capture ended");
      if (track) pictures = new MediaStreamTrackProcessor({ track }).readable;
      worker = new Worker(new URL("./recorder.worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      release();
      await api.cancel(id);
      return cancelled ? { kind: "cancelled" } : failed(openingSound || lostAudio ? "audio" : "capture", text(error));
    }
    const unsubscribeStop = api.onStopRequested((requested, by) => { if (requested === id) hooks.onStopRequested(by); });
    const unsubscribePause = api.onPauseRequested((requested) => { if (requested === id) hooks.onPauseRequested(); });
    let writeError: unknown = null;
    worker.onmessage = (e: MessageEvent<RecorderEvent>) => {
      const event = e.data;
      if (event.type === "ready") {
        hooks.onReady();
      } else if (event.type === "started") {
        void api.started(id);
        hooks.onStarted(event.stats, { clockStartMs: event.clockStartEpochMs - performance.timeOrigin, inputLatencyMs });
      } else if (event.type === "ended") {
        hooks.onEnded();
      } else if (event.type === "chunk") {
        // Acknowledged even after a failed write, so the Worker can finish and report.
        const written = writeError === null ? api.append(id, new Uint8Array(event.data), event.audio) : Promise.resolve();
        void written
          .catch((error: unknown) => { writeError ??= error; stop(); })
          .then(() => send({ type: "chunk-ack", audio: event.audio }));
      } else {
        end(event);
      }
    };
    worker.onerror = (e) => end({ type: "crashed", detail: e.message });
    let result: End;
    try {
      send({ type: "start", pictures, audio, channels, settings: { fps: settings.fps, quality: settings.quality }, hold: settings.countdown > 0 },
        pictures ? [pictures, ...audio] : audio);
      result = await ended;
    } catch (error) {
      await api.cancel(id);
      return failed("capture", text(error));
    } finally {
      unsubscribeStop();
      unsubscribePause();
      release();
    }

    if (result.type === "cancelled") {
      await api.cancel(id);
      return { kind: "cancelled" };
    }
    if (result.type === "refused") {
      await api.cancel(id);
      return failed(lostAudio ? "audio" : result.reason, result.detail);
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
    const endedEarly: { reason: RecordingFailure; detail: string } | null =
      writeError !== null ? { reason: "file", detail: text(writeError) }
        : result.type === "crashed" ? { reason: "encoder", detail: result.detail }
          : lostAudio ? { reason: "audio", detail: "Audio input disconnected" } : result.failure;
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
    go: () => send({ type: "go" }),
    showCountdown: (seconds) => {
      if (worker) void api.counting(id, seconds);
    },
    cancel: () => {
      cancelled = true;
      end({ type: "cancelled" });
    },
    outcome,
  };
}
