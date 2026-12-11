// What a screen recording encodes to: its size, H.264 level and bitrate, from
// the user's three settings and the size of the first captured picture.
import {
  SCREEN_RECORDING_BITS_PER_PIXEL,
  SCREEN_RECORDING_MAX_HEIGHT,
  type ScreenRecordingSettings,
} from "../../shared/screenRecording";

/// H.264 levels a recording may use, lowest first: [level_idc, largest frame in
/// macroblocks, most macroblocks per second] (ITU-T H.264 Table A-1).
export const AVC_LEVELS: ReadonlyArray<readonly [idc: number, maxFrameMbs: number, maxMbsPerSecond: number]> = [
  [31, 3600, 108000],
  [32, 5120, 216000],
  [40, 8192, 245760],
  [42, 8704, 522240],
  [50, 22080, 589824],
  [51, 36864, 983040],
  [52, 36864, 2073600],
];

/// High profile at the lowest level that admits the size and rate, or null when
/// none does: a decoder is promised no more than the stream needs.
export function avcCodecString(width: number, height: number, fps: number): string | null {
  const frameMbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const level = AVC_LEVELS.find(([, maxFrameMbs, maxRate]) => frameMbs <= maxFrameMbs && frameMbs * fps <= maxRate);
  return level ? `avc1.6400${level[0].toString(16).padStart(2, "0")}` : null;
}

/// The capture is asked to scale to the chosen height, so pictures arrive at
/// the output size and nothing is resampled here.
export function captureConstraints(settings: ScreenRecordingSettings): MediaTrackConstraints {
  const maxHeight = SCREEN_RECORDING_MAX_HEIGHT[settings.size];
  return {
    frameRate: settings.fps,
    ...(maxHeight === null ? {} : { height: { max: maxHeight } }),
  };
}

export interface RecordingEncode {
  /// Even, as 4:2:0 H.264 needs; an odd capture loses its last row or column.
  width: number;
  height: number;
  codec: string;
  bitrate: number;
}

/// The encode for a recording whose first picture is `pictureWidth` ×
/// `pictureHeight`; null when no H.264 level holds that size at that rate.
export function recordingEncode(
  pictureWidth: number,
  pictureHeight: number,
  settings: Pick<ScreenRecordingSettings, "fps" | "quality">,
): RecordingEncode | null {
  const width = pictureWidth & ~1;
  const height = pictureHeight & ~1;
  if (width < 2 || height < 2) return null;
  const codec = avcCodecString(width, height, settings.fps);
  if (codec === null) return null;
  const bitrate = Math.round(width * height * settings.fps * SCREEN_RECORDING_BITS_PER_PIXEL[settings.quality]);
  return { width, height, codec, bitrate };
}

/// Where a picture of another size sits in the output frame: scaled to fit,
/// centred, never stretched. A resized window keeps its shape in the file.
export function fitRect(
  pictureWidth: number,
  pictureHeight: number,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  const scale = Math.min(width / pictureWidth, height / pictureHeight);
  const w = Math.round(pictureWidth * scale);
  const h = Math.round(pictureHeight * scale);
  return { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), width: w, height: h };
}
