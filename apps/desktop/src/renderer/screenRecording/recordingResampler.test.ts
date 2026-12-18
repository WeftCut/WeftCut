import { describe, expect, it } from "vitest";
import { RECORDING_SAMPLE_RATE as RATE } from "../../shared/screenRecording";
import { Resampler } from "./recordingResampler";

const TONE = 1000;

/// One second of a `TONE` sine at `rate`, pushed in packets of uneven sizes.
function resampleTone(rate: number, sizes = [rate / 100]): { output: Float32Array; leads: number[]; starts: number[] } {
  const resampler = new Resampler(rate, 1);
  const chunks: Float32Array[] = [];
  const leads: number[] = [];
  const starts: number[] = [];
  let produced = 0;
  for (let n = 0, i = 0; n < rate; i++) {
    const size = Math.min(sizes[i % sizes.length]!, rate - n);
    const input = Float32Array.from({ length: size }, (_, k) => 0.5 * Math.sin(2 * Math.PI * TONE * (n + k) / rate));
    const { output, leadMs } = resampler.push(input);
    if (output.length) {
      leads.push(n / rate * 1000 + leadMs);
      starts.push(produced / RATE * 1000);
    }
    produced += output.length;
    chunks.push(output);
    n += size;
  }
  const output = new Float32Array(produced);
  let at = 0;
  for (const c of chunks) { output.set(c, at); at += c.length; }
  return { output, leads, starts };
}

describe.each([44100, 16000, 96000])("resampling %i Hz to the recording rate", rate => {
  it("keeps the tone's frequency and level", () => {
    const { output } = resampleTone(rate);
    const body = output.subarray(RATE / 10, RATE * 0.9);
    let crossings = 0;
    for (let i = 1; i < body.length; i++) if ((body[i - 1]! < 0) !== (body[i]! < 0)) crossings++;
    expect(Math.abs(crossings - 2 * TONE * body.length / RATE)).toBeLessThanOrEqual(1);
    const rms = Math.sqrt(body.reduce((s, x) => s + x * x, 0) / body.length);
    // Within 0.1 dB of the input's.
    expect(Math.abs(20 * Math.log10(rms / (0.5 * Math.SQRT1_2)))).toBeLessThan(0.1);
  });

  it("stamps each output on the input's timeline, whatever the packet sizes", () => {
    const even = resampleTone(rate);
    const uneven = resampleTone(rate, [37, 1024, 5, rate / 50]);
    expect(uneven.output).toEqual(even.output);
    for (const { leads, starts } of [even, uneven]) {
      leads.forEach((ms, i) => expect(ms).toBeCloseTo(starts[i]!, 6));
    }
  });
});

it("refuses a rate it would only approximate", () => {
  expect(() => new Resampler(44101, 1)).toThrow(/Unsupported audio rate/);
});
