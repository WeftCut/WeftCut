import { describe, expect, it } from "vitest";
import { RECORDING_SAMPLE_RATE as RATE, SCREEN_RECORDING_FPS } from "../../shared/screenRecording";
import { RECORDING_AUDIO_MAX_LAG_MS } from "../../shared/tuning";
import { RecordingAudio, toLayout, type AudioPacket } from "./recordingAudio";
import { RecordingGrid } from "./recordingGrid";

/// A packet whose samples come out of the mix as the 16-bit value `pcm`.
const at = (timestampMs: number, frames: number, pcm: number, channels = 1, sampleRate = RATE): AudioPacket => ({
  timestampMs, sampleRate,
  planes: Array.from({ length: channels }, () => new Float32Array(frames).fill(pcm / 32767)),
});

/// Slots the clock has claimed once a 10 ms packet stamped `ms` has arrived.
const claimed = (ms: number, fps: number): number => Math.ceil((ms + 10) * fps / 1000);

const record = (channels: 1 | 2, fps: (typeof SCREEN_RECORDING_FPS)[number], startMs: number, inputs = 1) => {
  const output: number[] = [];
  const audio = new RecordingAudio(channels, fps, startMs, inputs, pcm => { for (const x of pcm) output.push(x); });
  return { output, audio };
};

/// Pause or Stop with nothing more to arrive.
const cut = (audio: RecordingAudio, slots: number): void => {
  audio.close(slots);
  audio.settle();
};

describe.each(SCREEN_RECORDING_FPS)("recording sound at %i fps", fps => {
  const slot = RATE / fps;
  const packet = RATE / 100;

  it("keeps the active parts of packets crossing Start and Resume and excludes pauses", () => {
    const { output, audio } = record(1, fps, 100);
    audio.add(0, at(0, packet, 9), 1);
    audio.add(0, at(95, packet, 1), 1);
    cut(audio, 1);
    audio.resume(2000);
    audio.add(0, at(1980, packet, 9), 2);
    audio.add(0, at(1995, packet, 2), 2);
    cut(audio, 2);
    expect(output).toHaveLength(slot * 2);
    expect(output.filter(x => x === 1)).toHaveLength(packet / 2);
    expect(output.indexOf(2)).toBe(slot);
    expect(output.filter(x => x === 2)).toHaveLength(packet / 2);
    expect(output).not.toContain(9);
  });

  it("fills lost stereo packets with silence without moving the next sound", () => {
    const { output, audio } = record(2, fps, 0);
    audio.add(0, at(0, packet, 1, 2), 1);
    audio.add(0, at(100, 1, 2, 2), fps / 10 + 1);
    cut(audio, fps / 10 + 1);
    expect(output.slice(RATE / 5, RATE / 5 + 2)).toEqual([2, 2]);
    expect(output.slice(packet * 2, RATE / 5).every(x => x === 0)).toBe(true);
    expect(output).toHaveLength((fps / 10 + 1) * slot * 2);
  });

  it("never commits audio past the last claimed slot even when a batch fills before Pause", () => {
    let written = 0;
    const audio = new RecordingAudio(1, fps, 0, 1, pcm => { written += pcm.length; });
    for (let ms = 0; ms < 500; ms += 10) {
      audio.add(0, at(ms, packet, 1), Math.max(1, Math.floor(ms * fps / 1000)));
    }
    const slots = fps / 2 - 1;
    cut(audio, slots);
    expect(written).toBe(slots * slot);
  });

  it("keeps sound stamped ahead of the slots the clock has claimed", () => {
    const { output, audio } = record(1, fps, 0);
    // Stamped 10 ms ahead of the Worker's clock, which claims a slot only past its middle.
    const ahead = (ms: number) => Math.max(0, Math.floor((ms - 10) * fps / 1000 - 0.5));
    for (let k = 0; k < 50; k++) audio.add(0, at(k * 10, packet, k + 1), ahead(k * 10));
    cut(audio, fps / 2);
    expect(output).toHaveLength(RATE / 2);
    expect(output.findIndex((x, i) => x !== Math.floor(i / packet) + 1)).toBe(-1);
  });

  it("puts sound and a picture captured together in the same slot after a resume", () => {
    const period = 1000 / fps;
    const grid = new RecordingGrid(fps, 1);
    const { output, audio } = record(1, fps, 0);
    grid.arrive(0);
    // A picture just before the pause claims the slot nearest it, ahead of the clock.
    grid.arrive(9.6 * period);
    grid.pause(9.6 * period);
    cut(audio, grid.slots);
    grid.resume(5000);
    audio.resume(grid.nextSlotMs!);
    // Three slots on, where a picture's slot and its time agree exactly.
    const captured = grid.nextSlotMs! + 3 * period;
    const picture = grid.arrive(captured).slot!;
    audio.add(0, at(captured, packet, 7), grid.slots);
    cut(audio, grid.slots);
    expect(output.indexOf(7)).toBe(picture * slot);
  });

  it("takes the sound captured before Pause that arrives after it, and none captured after", () => {
    const { output, audio } = record(1, fps, 0);
    const slots = fps / 10;
    for (let ms = 0; ms < 70; ms += 10) audio.add(0, at(ms, packet, 1), claimed(ms, fps));
    let closed = false;
    audio.close(slots, () => { closed = true; });
    audio.add(0, at(70, packet, 1), slots);
    audio.add(0, at(80, packet, 1), slots);
    expect(closed).toBe(false);
    audio.add(0, at(90, packet, 1), slots);
    audio.add(0, at(100, packet, 7), slots);
    expect(closed).toBe(true);
    expect(output).toHaveLength(slots * slot);
    expect(output.every(x => x === 1)).toBe(true);
  });

  it("stops waiting for an input once its sound passes the boundary, across a lost packet", () => {
    const { output, audio } = record(1, fps, 0);
    const slots = fps / 10;
    // Lost: 70 to 100 ms, longer than capture jitter.
    for (let ms = 0; ms < 70; ms += 10) audio.add(0, at(ms, packet, 1), slots);
    let closed = false;
    audio.close(slots, () => { closed = true; });
    audio.add(0, at(100, packet, 7), slots);
    expect(closed).toBe(true);
    expect(output.slice(0, RATE * 0.07).every(x => x === 1)).toBe(true);
    expect(output.slice(RATE * 0.07)).toEqual(new Array(RATE * 0.03).fill(0));
  });

  it("closes at once when told to stop waiting, with silence where an input never arrived", () => {
    const { output, audio } = record(1, fps, 0, 2);
    const slots = fps / 10;
    for (let ms = 0; ms < 100; ms += 10) {
      audio.add(0, at(ms, packet, 1), slots);
      if (ms < 50) audio.add(1, at(ms, packet, 2), slots);
    }
    let closed = false;
    audio.close(slots, () => { closed = true; });
    expect(closed).toBe(false);
    audio.settle();
    expect(closed).toBe(true);
    expect(output).toHaveLength(slots * slot);
    expect(output.slice(0, RATE / 20).every(x => x === 3)).toBe(true);
    expect(output.slice(RATE / 20).every(x => x === 1)).toBe(true);
  });

  it("sums two inputs at their own level, where both play", () => {
    const { output, audio } = record(1, fps, 0, 2);
    const slots = fps / 10;
    for (let ms = 0; ms < 100; ms += 10) {
      audio.add(0, at(ms, packet, 1000), slots);
      if (ms >= 50) audio.add(1, at(ms, packet, 300), slots);
    }
    cut(audio, slots);
    expect(output).toHaveLength(RATE / 10);
    expect(output.slice(0, RATE / 20).every(x => x === 1000)).toBe(true);
    expect(output.slice(RATE / 20).every(x => x === 1300)).toBe(true);
  });

  it("clips a sum past full scale instead of wrapping", () => {
    const { output, audio } = record(1, fps, 0, 2);
    audio.add(0, at(0, packet, 30000), 1);
    audio.add(1, at(0, packet, 30000), 1);
    audio.add(0, at(10, packet, -30000), 1);
    audio.add(1, at(10, packet, -30000), 1);
    cut(audio, 1);
    expect(output.slice(0, packet).every(x => x === 32767)).toBe(true);
    expect(output.slice(packet, packet * 2).every(x => x === -32768)).toBe(true);
  });

  it("waits for an input that arrives late, and stops waiting for a stalled one at the lag bound", () => {
    const span = 4 * RECORDING_AUDIO_MAX_LAG_MS;
    let written = 0;
    const output: number[] = [];
    const audio = new RecordingAudio(1, fps, 0, 2, pcm => { written += pcm.length; for (const x of pcm) output.push(x); });
    const behind = RECORDING_AUDIO_MAX_LAG_MS / 2;
    for (let ms = 0; ms < span; ms += 10) {
      const slots = claimed(ms, fps);
      audio.add(0, at(ms, packet, 1), slots);
      if (ms >= behind) audio.add(1, at(ms - behind, packet, 2), slots);
    }
    // Every frame both inputs covered holds both, though one arrived half the bound late.
    expect(written).toBeGreaterThan(0);
    expect(output.every(x => x === 3)).toBe(true);

    // Input 1 stops; input 0 goes on for longer than the bound.
    const stalledAt = (span - behind) * RATE / 1000;
    for (let ms = span; ms < 2 * span; ms += 10) audio.add(0, at(ms, packet, 1), claimed(ms, fps));
    expect(written).toBeGreaterThan(stalledAt);
  });
});

describe("sound layout", () => {
  const planes = (...values: number[]) => values.map(v => new Float32Array([v]));

  it("copies mono to both sides of a stereo recording", () => {
    expect([...toLayout(planes(0.5), 2)]).toEqual([0.5, 0.5]);
  });

  it("averages stereo into a mono recording", () => {
    expect([...toLayout(planes(0.5, 0.25), 1)]).toEqual([0.375]);
  });

  it("folds the centre and surrounds of 5.1 into each side", () => {
    const [l, r] = toLayout(planes(0.1, 0.2, 0.4, 0.9, 0.2, 0.3), 2);
    expect(l).toBeCloseTo(0.1 + Math.SQRT1_2 * (0.4 + 0.2), 6);
    expect(r).toBeCloseTo(0.2 + Math.SQRT1_2 * (0.4 + 0.3), 6);
  });
});

describe("a 44.1 kHz input", () => {
  it("lands at its timestamps on the 48 kHz recording", () => {
    const rate = 44100;
    const { output, audio } = record(1, 30, 0);
    // 100 ms of silence, then a step to a constant level for 400 ms.
    for (let ms = 0; ms < 500; ms += 10) audio.add(0, at(ms, rate / 100, ms < 100 ? 0 : 1000, 1, rate), claimed(ms, 30));
    cut(audio, 15);
    const step = output.findIndex(x => x >= 500);
    expect(Math.abs(step - RATE / 10)).toBeLessThanOrEqual(1);
    expect(output.slice(RATE / 5, RATE * 0.45).every(x => x === 1000)).toBe(true);
  });
});
