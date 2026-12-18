import { RECORDING_SAMPLE_RATE as RATE } from "../../shared/screenRecording";

/// Input samples the kernel reaches on each side of an output sample, at a rate
/// no higher than the recording's. More taps give a steeper cutoff.
const HALF_TAPS = 16;
/// The passband ends this far below the lower rate's Nyquist frequency, leaving
/// the kernel a transition band.
const PASSBAND = 0.95;
/// A rate whose ratio to 48 kHz needs more phases is refused, not approximated.
/// Device rates (8 to 192 kHz) need at most 640.
const MAX_PHASES = 4096;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/// Converts one stream of interleaved float samples to the recording rate with
/// a windowed-sinc polyphase filter. Output frame k sits at input position
/// k · in / out, so the streams start together and the gain at DC is exactly 1.
export class Resampler {
  /// Output frames per `down` input frames.
  private readonly up: number;
  private readonly down: number;
  private readonly half: number;
  /// `up` phases of `2 · half` taps; phase p weights the inputs around position i + p / up.
  private readonly kernel: Float32Array;
  /// Input not yet consumed, interleaved; `history[0]` is input frame `base`.
  private history: Float32Array;
  private held = 0;
  private base: number;
  private received = 0;
  private produced = 0;

  constructor(readonly inRate: number, private readonly channels: number) {
    if (!Number.isInteger(inRate) || inRate <= 0) throw new Error(`Unsupported audio rate ${inRate}`);
    const common = gcd(RATE, inRate);
    this.up = RATE / common;
    this.down = inRate / common;
    if (this.up > MAX_PHASES) throw new Error(`Unsupported audio rate ${inRate}`);
    const scale = Math.min(1, RATE / inRate);
    this.half = Math.ceil(HALF_TAPS / scale);
    const taps = this.half * 2;
    // Cycles per input frame.
    const cutoff = 0.5 * scale * PASSBAND;
    this.kernel = new Float32Array(this.up * taps);
    for (let p = 0; p < this.up; p++) {
      let sum = 0;
      for (let t = 0; t < taps; t++) {
        const x = t - this.half + 1 - p / this.up;
        const sinc = x === 0 ? 1 : Math.sin(2 * Math.PI * cutoff * x) / (2 * Math.PI * cutoff * x);
        const w = x / this.half;
        const blackman = 0.42 + 0.5 * Math.cos(Math.PI * w) + 0.08 * Math.cos(2 * Math.PI * w);
        const h = sinc * blackman;
        this.kernel[p * taps + t] = h;
        sum += h;
      }
      for (let t = 0; t < taps; t++) this.kernel[p * taps + t]! /= sum;
    }
    // Silence before the first input, so output frame 0 is input frame 0.
    this.base = -(this.half - 1);
    this.held = this.half - 1;
    this.history = new Float32Array(Math.max(1024, this.held * 2) * channels);
  }

  /// The output for `input`. `leadMs`: how far the first output frame sits
  /// from the first input frame; negative while the kernel still reads the
  /// packet before.
  push(input: Float32Array): { output: Float32Array; leadMs: number } {
    const ch = this.channels;
    const first = this.received;
    const frames = input.length / ch;
    this.received += frames;
    if ((this.held + frames) * ch > this.history.length) {
      const grown = new Float32Array(Math.max(this.history.length * 2, (this.held + frames) * ch));
      grown.set(this.history.subarray(0, this.held * ch));
      this.history = grown;
    }
    this.history.set(input, this.held * ch);
    this.held += frames;

    const start = this.produced;
    const end = this.base + this.held;
    // The last output whose taps all reach held input.
    const last = Math.ceil(((end - this.half) * this.up) / this.down) - 1;
    const count = Math.max(0, last - start + 1);
    const output = new Float32Array(count * ch);
    const taps = this.half * 2;
    for (let n = 0; n < count; n++) {
      const k = start + n;
      const at = k * this.down;
      const i = Math.floor(at / this.up);
      const phase = at - i * this.up;
      const from = (i - this.half + 1 - this.base) * ch;
      const weights = phase * taps;
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (let t = 0; t < taps; t++) acc += this.kernel[weights + t]! * this.history[from + t * ch + c]!;
        output[n * ch + c] = acc;
      }
    }
    this.produced += count;

    const next = Math.floor((this.produced * this.down) / this.up) - this.half + 1;
    const drop = Math.max(0, Math.min(this.held, next - this.base));
    this.history.copyWithin(0, drop * ch, this.held * ch);
    this.held -= drop;
    this.base += drop;
    return { output, leadMs: ((start * this.down) / this.up - first) / this.inRate * 1000 };
  }
}
