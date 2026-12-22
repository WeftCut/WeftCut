// Messages between the editor page and the recording Worker.
import type { RecordingSettings, RecordingStats } from "../../shared/recording";

export type RecorderFailure =
  | "audio"
  /** No H.264 level holds the captured size at the chosen rate. */
  | "too-large"
  /** Neither a hardware nor a software encoder takes the encode. */
  | "no-encoder"
  /** The capture ended before its first picture. */
  | "no-picture"
  /** The encoder or the mux failed while recording. */
  | "encoder";

export type RecorderRequest =
  | { type: "start";
      /** Null records sound alone: the slot clock starts at once instead of at the first picture. */
      pictures: ReadableStream<VideoFrame> | null;
      /** One stream per sound input, summed in the Worker into `channels`; empty records no sound. */
      audio: ReadableStream<AudioData>[];
      channels: 1 | 2; settings: Pick<RecordingSettings, "fps" | "quality">;
      /** True: once the capture and the encoder are open, post `ready` and start the slot clock only at `go`. */
      hold: boolean }
  /** Ends the hold: the slot clock starts now. */
  | { type: "go" }
  | { type: "chunk-ack"; audio: boolean }
  /** Stops or restarts the slot clock; the capture keeps running either way. */
  | { type: "pause"; paused: boolean }
  | { type: "stop" };

export type RecorderEvent =
  /** Held: the capture is open, and a first picture has fixed the frame size and the encoder; nothing is recorded until `go`. */
  | { type: "ready" }
  /** The first picture is encoded, or the clock of a recording without picture started; the recording runs. */
  | {
      type: "started"; stats: Pick<RecordingStats, "width" | "height" | "fps" | "codec" | "encoder"> | null;
      /** Slot 0's moment as epoch ms: the Worker's `performance.now()` runs from another time origin than the page's. */
      clockStartEpochMs: number }
  /** The slot clock stopped, by Stop or because a source ended; the file is still being finished. */
  | { type: "ended" }
  /** The next slice of the file; answered with `chunk-ack` once written. */
  | { type: "chunk"; data: ArrayBuffer; audio: boolean }
  /** Every slice is posted. `failure` set: the recording ended early and holds what was encoded before it. Null stats: no picture. */
  | { type: "done"; stats: RecordingStats | null; failure: { reason: RecorderFailure; detail: string } | null }
  /** Nothing was recorded. */
  | { type: "refused"; reason: RecorderFailure; detail: string };
