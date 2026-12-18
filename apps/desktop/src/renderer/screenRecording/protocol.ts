// Messages between the editor page and the screen recording Worker.
import type { ScreenRecordingSettings, ScreenRecordingStats } from "../../shared/screenRecording";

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
  | { type: "start"; pictures: ReadableStream<VideoFrame>;
      /** One stream per sound input, summed in the Worker into `channels`; empty records no sound. */
      audio: ReadableStream<AudioData>[];
      channels: 1 | 2; settings: Pick<ScreenRecordingSettings, "fps" | "quality"> }
  | { type: "chunk-ack"; audio: boolean }
  /** Stops or restarts the slot clock; the capture keeps running either way. */
  | { type: "pause"; paused: boolean }
  | { type: "stop" };

export type RecorderEvent =
  /** The first picture is encoded; the recording runs. */
  | { type: "started"; stats: Pick<ScreenRecordingStats, "width" | "height" | "fps" | "codec" | "encoder"> }
  /** The next slice of the file; answered with `chunk-ack` once written. */
  | { type: "chunk"; data: ArrayBuffer; audio: boolean }
  /** Every slice is posted. `failure` set: the recording ended early and holds what was encoded before it. */
  | { type: "done"; stats: ScreenRecordingStats; failure: { reason: RecorderFailure; detail: string } | null }
  /** Nothing was recorded. */
  | { type: "refused"; reason: RecorderFailure; detail: string };
