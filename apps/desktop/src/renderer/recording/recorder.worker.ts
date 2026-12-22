// The recording Worker: reads captured pictures, puts one frame in every
// slot of the recording's frame rate and streams the encoded MP4 back in
// slices, with the sound beside it. A recording without picture runs the same
// slot clock for its sound alone. In a Worker because the editor window is
// usually minimized while it records, and a hidden page's own timers and
// frames stall.
import { initEval } from "@/eval";
import { EncoderSink } from "../render/worker/encoder";
import { frameTimeUs } from "../render/worker/frameGrid";
import {
  RECORDING_KEYFRAME_SECONDS,
  RECORDING_MAX_ENCODE_QUEUE,
  type RecordingStats,
} from "../../shared/recording";
import type { RecorderEvent, RecorderFailure, RecorderRequest } from "./protocol";
import { RecordingGrid, type SlotRange } from "./recordingGrid";
import { RecordingAudio } from "./recordingAudio";
import { RECORDING_AUDIO_MAX_LAG_MS } from "../../shared/tuning";
import { fitRect, recordingEncode } from "./recordingPlan";

/// Small slices: what is on disk is all that survives the app dying.
const FLUSH_BYTES = 1024 * 1024;

const post = (event: RecorderEvent, transfer: Transferable[] = []): void => {
  (self as unknown as Worker).postMessage(event, transfer);
};

const chunkAcks = new Map<boolean, () => void>();
let stop: (() => void) | null = null;
let stopRequested = false;
let setPaused: ((paused: boolean) => void) | null = null;
let go: (() => void) | null = null;
let goRequested = false;

self.onmessage = (e: MessageEvent<RecorderRequest>) => {
  const req = e.data;
  if (req.type === "start") {
    void record(req).catch((error: unknown) => {
      post({ type: "refused", reason: "encoder", detail: String(error instanceof Error ? error.message : error) });
    });
  } else if (req.type === "chunk-ack") {
    const ack = chunkAcks.get(req.audio);
    chunkAcks.delete(req.audio);
    ack?.();
  } else if (req.type === "pause") {
    setPaused?.(req.paused);
  } else if (req.type === "go") {
    goRequested = true;
    go?.();
  } else {
    stopRequested = true;
    stop?.();
  }
};

function postChunk(data: Uint8Array | Int16Array, audio = false): Promise<void> {
  return new Promise<void>((resolve) => {
    chunkAcks.set(audio, resolve);
    const buf = data.buffer as ArrayBuffer;
    post({ type: "chunk", data: buf, audio }, [buf]);
  });
}

/// The encoder kind to ask for: hardware where the platform takes the encode,
/// else software, else none. Named explicitly so the status log can say which.
async function chooseEncoder(
  base: VideoEncoderConfig,
): Promise<{ config: VideoEncoderConfig; encoder: RecordingStats["encoder"] } | null> {
  for (const [hardwareAcceleration, encoder] of [["prefer-hardware", "hardware"], ["prefer-software", "software"]] as const) {
    const config = { ...base, hardwareAcceleration };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, encoder };
    } catch {
      // An encode the platform cannot even describe counts as unsupported.
    }
  }
  return null;
}

async function record(req: Extract<RecorderRequest, { type: "start" }>): Promise<void> {
  await initEval();
  const fps = req.settings.fps;
  // The slot clock: the picture's frames and the sound's length both follow it.
  const grid = new RecordingGrid(fps, 1);
  let paused = false;
  let ended = false;
  let failure: { reason: RecorderFailure; detail: string } | null = null;
  const fail = (error: unknown): void => {
    failure ??= { reason: "encoder", detail: String(error instanceof Error ? error.message : error).slice(0, 500) };
    stop?.();
  };

  const video = req.pictures
    ? await openPictures(req.pictures, req.settings, grid, { paused: () => paused, ended: () => ended, failed: () => failure !== null, fail })
    : null;
  if (req.pictures && !video) return;

  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  if (stopRequested) stop!();
  // The source ended on its own: a closed window, or the system's stop control.
  const pump = video ? video.pump(() => stop?.()).catch(fail) : Promise.resolve();
  if (req.hold) {
    // Held for the page's countdown. Pictures meanwhile only replace the one
    // slot 0 shows; sound is not read, and what it captured before the clock
    // starts falls before slot 0 by its timestamp (RecordingAudio).
    post({ type: "ready" });
    await Promise.race([new Promise<void>((resolve) => { go = resolve; if (goRequested) resolve(); }), stopped]);
    go = null;
    if (!goRequested) {
      // Stopped first: the capture ended during the hold, and nothing was recorded.
      const refusal: { reason: RecorderFailure; detail: string } =
        failure ?? { reason: "no-picture", detail: "The capture ended before the recording started" };
      ended = true;
      await video?.cancel();
      await pump;
      post({ type: "refused", ...refusal });
      return;
    }
  }

  const startMs = performance.now();
  // Without picture the clock starts now; with one, at the first picture.
  if (video) video.start(startMs);
  else grid.arrive(startMs);
  post({ type: "started", stats: video?.started ?? null, clockStartEpochMs: performance.timeOrigin + startMs });

  /// Claims the slots up to `now`; with a picture, each repeats the last one.
  const settle = (now: number): void => {
    const range = grid.settle(now);
    video?.repeat(range);
  };
  const timer = setInterval(() => settle(performance.now()), 1000 / fps);
  const sounds = req.audio.map(stream => stream.getReader());
  let audioWrites = Promise.resolve();
  const audio = sounds.length ? new RecordingAudio(req.channels, fps, startMs, sounds.length, pcm => {
    audioWrites = audioWrites.then(() => postChunk(pcm, true));
  }) : null;
  /// Ends the sound at the claimed slots once the sound captured before them
  /// has arrived, waiting no longer than an input may lag.
  const closeAudio = (): Promise<void> => new Promise((resolve) => {
    if (!audio) return resolve();
    const deadline = setTimeout(() => audio.settle(), RECORDING_AUDIO_MAX_LAG_MS);
    audio.close(grid.slots, () => {
      clearTimeout(deadline);
      resolve();
    });
  });
  let audioClosed = Promise.resolve();
  const audioPumps = Promise.all(sounds.map(async (sound, index) => {
    for (;;) {
      const { value, done } = await sound.read();
      if (done) {
        if (!ended) throw new Error("Audio capture ended");
        return;
      }
      try {
        const planes = Array.from({ length: value.numberOfChannels }, (_, planeIndex) => {
          const plane = new Float32Array(value.numberOfFrames);
          value.copyTo(plane, { planeIndex, format: "f32-planar" });
          return plane;
        });
        settle(performance.now());
        audio!.add(index, { timestampMs: value.timestamp / 1000, sampleRate: value.sampleRate, planes }, grid.slots);
      } finally {
        value.close();
      }
      await audioWrites;
    }
  })).catch((error: unknown) => {
    failure ??= { reason: "audio", detail: String(error).slice(0, 500) };
    stop?.();
  });
  setPaused = (next) => {
    if (next === paused || ended) return;
    const now = performance.now();
    if (next) {
      settle(now);
      grid.pause(now);
      audioClosed = closeAudio();
    } else {
      grid.resume(now);
      audio?.resume(grid.nextSlotMs ?? now);
      video?.resumed();
    }
    paused = next;
  };

  await stopped;
  ended = true;
  clearInterval(timer);
  const stoppedMs = performance.now();
  post({ type: "ended" });
  settle(stoppedMs);
  grid.pause(stoppedMs);
  if (!paused) audioClosed = closeAudio();
  await audioClosed;
  await Promise.all(sounds.map(sound => sound.cancel().catch(() => {})));
  await audioPumps;
  await audioWrites;
  await video?.cancel();
  await pump;
  await video?.finalize();
  post({ type: "done", stats: video?.stats ?? null, failure });
}

interface PictureLane {
  /** What the status log says of the encode before the first frame is written. */
  started: Pick<RecordingStats, "width" | "height" | "fps" | "codec" | "encoder">;
  /** Counts that grow while recording; final once `finalize` resolves. */
  stats: RecordingStats;
  /** Encodes the first picture into slot 0 at `startMs`. */
  start(startMs: number): void;
  /** Encodes `range` as repeats of the last picture. */
  repeat(range: SlotRange | null): void;
  /** Reads pictures until the capture ends, then calls `sourceEnded`. */
  pump(sourceEnded: () => void): Promise<void>;
  /** The next encoded frame starts a group: the first one after a pause, so the join is a clean cut point. */
  resumed(): void;
  cancel(): Promise<void>;
  finalize(): Promise<void>;
}

/// Opens the picture side of a recording on its first picture, which fixes
/// the frame size and the encoder for the whole file. Null when refused; the
/// refusal is already posted.
async function openPictures(
  pictures: ReadableStream<VideoFrame>,
  settings: Extract<RecorderRequest, { type: "start" }>["settings"],
  grid: RecordingGrid,
  state: { paused(): boolean; ended(): boolean; failed(): boolean; fail(error: unknown): void },
): Promise<PictureLane | null> {
  const fps = settings.fps;
  const reader = pictures.getReader();
  const refuse = (reason: RecorderFailure, detail: string): null => {
    void reader.cancel().catch(() => {});
    post({ type: "refused", reason, detail });
    return null;
  };

  const first = await reader.read();
  if (first.done) return refuse("no-picture", "The capture ended before its first picture");
  const encode = recordingEncode(first.value.displayWidth, first.value.displayHeight, settings);
  if (!encode) {
    const size = `${first.value.displayWidth}x${first.value.displayHeight}`;
    first.value.close();
    return refuse("too-large", `${size} at ${fps} fps`);
  }
  const { width, height } = encode;
  const chosen = await chooseEncoder({
    codec: encode.codec, width, height, bitrate: encode.bitrate, framerate: fps,
    // "realtime" lets an encoder drop frames to hold its rate; every slot must reach the file.
    latencyMode: "quality",
    avc: { format: "avc" },
  });
  if (!chosen) {
    first.value.close();
    return refuse("no-encoder", `${encode.codec} ${width}x${height} at ${fps} fps`);
  }
  /// The picture slot 0 shows: the first, or a newer one that arrived before the clock started.
  let opening: VideoFrame | null = first.value;

  const sink = new EncoderSink({
    config: chosen.config, width, height, fpsNum: fps, fpsDen: 1,
    onChunk: postChunk, flushBytes: FLUSH_BYTES, trackFrameRate: fps, onError: state.fail,
  });
  const stats: RecordingStats = {
    width, height, fps, codec: encode.codec, encoder: chosen.encoder,
    frames: 0, pictures: 0, repeated: 0, skipped: 0, merged: 0, fitted: 0,
  };
  const keyEvery = Math.round(fps * RECORDING_KEYFRAME_SECONDS);
  /// The next encoded frame starts a group.
  let keyNext = false;
  let canvas: OffscreenCanvas | null = null;
  /// The picture the next repeated slot shows, already at the frame size.
  let latest: VideoFrame | null = null;

  /// `picture` at the frame size; takes ownership of it.
  const sized = (picture: VideoFrame): VideoFrame => {
    if (picture.displayWidth === width && picture.displayHeight === height) return picture;
    try {
      if ((picture.displayWidth & ~1) === width && (picture.displayHeight & ~1) === height) {
        // An odd capture: drop its last row or column.
        return new VideoFrame(picture, { visibleRect: { x: 0, y: 0, width, height }, displayWidth: width, displayHeight: height });
      }
      // The window was resized: its picture keeps its shape inside the frame
      // the file started with, instead of being stretched to it by the encoder.
      stats.fitted += 1;
      canvas ??= new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { alpha: false })!;
      const r = fitRect(picture.displayWidth, picture.displayHeight, width, height);
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(picture, r.x, r.y, r.width, r.height);
      return new VideoFrame(canvas, { timestamp: picture.timestamp });
    } finally {
      picture.close();
    }
  };
  const encodeAt = (slot: number, picture: VideoFrame): void => {
    const timestamp = frameTimeUs(0, slot, fps, 1);
    const frame = new VideoFrame(picture, { timestamp, duration: frameTimeUs(0, slot + 1, fps, 1) - timestamp });
    sink.encodeFrame(frame, keyNext || slot % keyEvery === 0);
    keyNext = false;
    stats.frames += 1;
  };
  const repeat = (range: SlotRange | null): void => {
    if (!range || !latest || state.failed()) return;
    for (let slot = range[0]; slot <= range[1]; slot++) {
      encodeAt(slot, latest);
      stats.repeated += 1;
    }
  };
  const arrived = (picture: VideoFrame, now = performance.now()): void => {
    if (state.failed()) return picture.close();
    if (opening) {
      opening.close();
      opening = picture;
      return;
    }
    if (state.paused()) {
      // Not recorded, but kept: the capturer sends a picture only when the
      // screen changes, so this is what the screen shows when recording resumes.
      latest?.close();
      latest = sized(picture);
      return;
    }
    // Encoder behind: skip this picture. Its slot repeats the one before,
    // which costs the encoder little, so the queue drains.
    if (latest && sink.queueSize > RECORDING_MAX_ENCODE_QUEUE) {
      stats.skipped += 1;
      return picture.close();
    }
    const { repeat: before, slot } = grid.arrive(now);
    repeat(before);
    const frame = sized(picture);
    if (slot === null) stats.merged += 1;
    else {
      encodeAt(slot, frame);
      stats.pictures += 1;
    }
    // A picture that lost its slot is still the newest: later repeats show it.
    latest?.close();
    latest = frame;
  };

  return {
    started: { width, height, fps, codec: encode.codec, encoder: chosen.encoder },
    stats,
    start: (startMs) => {
      const picture = opening!;
      opening = null;
      arrived(picture, startMs);
    },
    repeat,
    async pump(sourceEnded) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (state.ended()) value.close();
        else arrived(value);
      }
      sourceEnded();
    },
    resumed: () => { keyNext = true; },
    cancel: () => reader.cancel().catch(() => {}),
    async finalize() {
      try {
        await sink.finalize();
      } catch (error) {
        state.fail(error);
        sink.dispose();
      }
      latest?.close();
      latest = null;
      opening?.close();
      opening = null;
    },
  };
}
