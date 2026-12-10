import { describe, expect, it } from "vitest";
import {
  SCREEN_RECORDING_BITS_PER_PIXEL,
  SCREEN_RECORDING_MAX_HEIGHT,
} from "../../shared/screenRecording";
import { AVC_LEVELS, avcCodecString, captureConstraints, fitRect, recordingEncode } from "./recordingPlan";

const SIZES: Array<[number, number]> = [[640, 360], [1280, 720], [1396, 756], [1920, 1080], [2560, 1368], [2560, 1600], [3440, 1440], [3840, 2160]];

function levelOf(codec: string) {
  expect(codec).toMatch(/^avc1\.6400[0-9a-f]{2}$/);
  const level = AVC_LEVELS.find(([idc]) => idc === parseInt(codec.slice(-2), 16));
  expect(level, `${codec} names a level of the table`).toBeDefined();
  return level!;
}

describe("avcCodecString", () => {
  it("names the lowest level that admits the size and rate", () => {
    for (const [w, h] of SIZES) {
      for (const fps of [30, 60]) {
        const codec = avcCodecString(w, h, fps);
        const mbs = Math.ceil(w / 16) * Math.ceil(h / 16);
        const admits = (l: (typeof AVC_LEVELS)[number]) => mbs <= l[1] && mbs * fps <= l[2];
        if (codec === null) {
          expect(AVC_LEVELS.some(admits), `${w}x${h}@${fps} fits no level`).toBe(false);
          continue;
        }
        const level = levelOf(codec);
        expect(admits(level), `${codec} admits ${w}x${h}@${fps}`).toBe(true);
        for (const lower of AVC_LEVELS.slice(0, AVC_LEVELS.indexOf(level))) {
          expect(admits(lower), `no level below ${codec} admits ${w}x${h}@${fps}`).toBe(false);
        }
      }
    }
  });

  it("refuses a size no level holds", () => {
    expect(avcCodecString(7680, 4320, 60)).toBeNull();
  });
});

describe("recordingEncode", () => {
  it("encodes even dimensions no larger than the picture", () => {
    for (const [w, h] of [[1921, 1081], [1396, 757], [1280, 720]] as const) {
      const encode = recordingEncode(w, h, { fps: 30, quality: "medium" })!;
      expect(encode.width % 2).toBe(0);
      expect(encode.height % 2).toBe(0);
      expect(w - encode.width).toBeGreaterThanOrEqual(0);
      expect(w - encode.width).toBeLessThan(2);
      expect(h - encode.height).toBeGreaterThanOrEqual(0);
      expect(h - encode.height).toBeLessThan(2);
    }
  });

  it("spends the quality's bits on every pixel of every frame", () => {
    for (const quality of ["low", "medium", "high"] as const) {
      for (const fps of [30, 60] as const) {
        const encode = recordingEncode(1920, 1080, { fps, quality })!;
        expect(encode.bitrate).toBe(Math.round(1920 * 1080 * fps * SCREEN_RECORDING_BITS_PER_PIXEL[quality]));
      }
    }
  });

  it("answers null instead of an encode no level holds", () => {
    expect(recordingEncode(7680, 4320, { fps: 60, quality: "low" })).toBeNull();
    expect(recordingEncode(1, 1, { fps: 30, quality: "low" })).toBeNull();
  });
});

describe("captureConstraints", () => {
  it("caps the height at the chosen size and leaves the source size uncapped", () => {
    expect(captureConstraints({ fps: 60, size: "720p", quality: "low", minimize: true, float_control: true }))
      .toEqual({ frameRate: 60, height: { max: SCREEN_RECORDING_MAX_HEIGHT["720p"] } });
    expect(captureConstraints({ fps: 30, size: "source", quality: "low", minimize: true, float_control: true }))
      .toEqual({ frameRate: 30 });
  });
});

describe("fitRect", () => {
  it("keeps the picture's shape, inside the frame, touching two opposite edges", () => {
    for (const [pw, ph] of [[974, 620], [1800, 1200], [300, 900], [1396, 756], [4000, 100]] as const) {
      const frame = { w: 1396, h: 756 };
      const r = fitRect(pw, ph, frame.w, frame.h);
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(frame.w);
      expect(r.y + r.height).toBeLessThanOrEqual(frame.h);
      expect(r.width === frame.w || r.height === frame.h, "fills one axis").toBe(true);
      // Within one output pixel of the picture's own ratio.
      expect(Math.abs(r.width * ph - r.height * pw)).toBeLessThanOrEqual(Math.max(pw, ph));
    }
  });
});
