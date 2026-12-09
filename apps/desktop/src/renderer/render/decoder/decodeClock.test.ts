import { describe, expect, it } from "vitest";
import { DecodeClock, type DecodeClockPacket } from "./decodeClock";
import { timeUsAtFrame } from "../../frames";
import golden from "../../../../fixtures/decode-time-golden.json";

function packet(timestampUs: number): DecodeClockPacket {
  return {
    microsecondTimestamp: timestampUs,
    toEncodedVideoChunk: () => ({ timestamp: timestampUs }) as EncodedVideoChunk,
  };
}

/// The chunk timestamp Mediabunny gives a packet `ticks` into a track of
/// `ticksPerSecond` (`EncodedPacket.microsecondTimestamp`).
function mediabunnyUs(ticks: number, ticksPerSecond: number): number {
  return Math.trunc(1e6 * (ticks / ticksPerSecond));
}

/// Time `count` frames `ticksPerFrame` apart from `startTicks`, then pick for
/// each composition grid time what the frame ring shows there: the last frame
/// whose source time is at or before it. Returns the frame shown at each grid
/// frame; a correct clock returns 0, 1, 2, …
function shownAtEachGridFrame(
  startTicks: number,
  ticksPerFrame: number,
  ticksPerSecond: number,
  fps: [number, number],
  count = 300,
): number[] {
  const clock = DecodeClock.fromFirstPacket(packet(mediabunnyUs(startTicks, ticksPerSecond)), 0, ticksPerSecond);
  const sourceUs = Array.from({ length: count }, (_, k) =>
    clock.sourceUs(mediabunnyUs(startTicks + k * ticksPerFrame, ticksPerSecond)),
  );
  return sourceUs.map((_, k) => {
    const tUs = timeUsAtFrame(k, fps[0], fps[1]);
    return sourceUs.filter((us) => us <= tUs).length - 1;
  });
}

const EVERY_FRAME_ONCE = Array.from({ length: 300 }, (_, k) => k);

/// Frame spacing of a 90 kHz track at 30, 29.97 and 60 fps, in whole ticks.
const NINETY_KHZ_RATES: [number, [number, number]][] = [
  [3000, [30, 1]],
  [3003, [30_000, 1001]],
  [1500, [60, 1]],
];

describe("DecodeClock", () => {
  it("normalizes a non-zero origin from the timestamp actually sent to WebCodecs", () => {
    // 2/30 s = 66,666.666… µs; Mediabunny sends 66,666, so the first frame
    // must normalize to source PTS 0, not -1 µs.
    const first = packet(66_666);
    const clock = DecodeClock.fromFirstPacket(first, 999_999, 30);

    const prepared = clock.prepare(first);

    expect(prepared.chunk.timestamp).toBe(66_666);
    expect(prepared.sourcePtsUs).toBe(0);
    expect(clock.sourceUs(prepared.chunk.timestamp)).toBe(0);
    expect(clock.containerUs(0)).toBe(66_666);
  });

  it("matches the shared native/WebCodecs timing vectors", () => {
    for (const vector of golden.vectors) {
      const ticksPerSecond = vector.timeBaseDen / vector.timeBaseNum;
      const clock = DecodeClock.fromFirstPacket(packet(vector.originUs), 0, ticksPerSecond);
      for (const sample of vector.samples) {
        const prepared = clock.prepare(packet(sample.containerUs));
        expect(prepared.sourcePtsUs, `${vector.name} ticks=${sample.ticks}`).toBe(sample.sourceUs);
        // The inverse is a seek target: at or before the packet it came from.
        expect(clock.containerUs(sample.sourceUs), `${vector.name} inverse ticks=${sample.ticks}`).toBeLessThanOrEqual(
          sample.containerUs,
        );
      }
    }
  });

  it("shows every frame of a 90 kHz track once when its start sits late in a microsecond", () => {
    // A tick is 11.1 µs, so a start of `9n + r` ticks sits r/9 of the way
    // into a microsecond: r = 6..8 is a fraction of 2/3 or more.
    for (const startTicks of [126_006, 126_007, 126_008, 48_006, 900_008]) {
      for (const [ticksPerFrame, fps] of NINETY_KHZ_RATES) {
        expect(shownAtEachGridFrame(startTicks, ticksPerFrame, 90_000, fps), `start ${startTicks} at ${fps.join("/")}`)
          .toEqual(EVERY_FRAME_ONCE);
      }
    }
  });

  it("shows every frame of a 90 kHz track once when its start sits early in a microsecond", () => {
    for (const startTicks of [0, 48_000, 126_001, 126_002, 126_003, 126_004, 126_005]) {
      for (const [ticksPerFrame, fps] of NINETY_KHZ_RATES) {
        expect(shownAtEachGridFrame(startTicks, ticksPerFrame, 90_000, fps), `start ${startTicks} at ${fps.join("/")}`)
          .toEqual(EVERY_FRAME_ONCE);
      }
    }
  });

  it("shows every frame once at a millisecond or a 30 fps time base", () => {
    for (const startTicks of [0, 1, 1_234]) {
      expect(shownAtEachGridFrame(startTicks, 40, 1000, [25, 1]), `start ${startTicks} ms`).toEqual(EVERY_FRAME_ONCE);
      expect(shownAtEachGridFrame(startTicks, 1, 30, [30, 1]), `start ${startTicks}/30 s`).toEqual(EVERY_FRAME_ONCE);
    }
  });

  it("measures from the origin's timestamp when the track's ticks are finer than a microsecond", () => {
    // A 90 MHz tick cannot be read back from a whole-microsecond timestamp.
    for (const ticksPerSecond of [1_000_000, 90_000_000, 29.97]) {
      const clock = DecodeClock.fromFirstPacket(packet(1_400_066), 0, ticksPerSecond);
      expect(clock.sourceUs(1_433_400), `${ticksPerSecond} ticks/s`).toBe(1_433_400 - 1_400_066);
    }
  });
});
