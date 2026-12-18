// The recording's sound: places each input's packets on the video slot grid
// by their timestamps, converts them to the recording's layout and rate, and
// sums the inputs. ADR 0194.
import { RECORDING_SAMPLE_RATE as RATE, type ScreenRecordingFps } from "../../shared/screenRecording";
import { RECORDING_AUDIO_MAX_LAG_MS } from "../../shared/tuning";
import { Resampler } from "./recordingResampler";

// The audio device and the slot clock drift independently. Keep adjacent packets
// contiguous through capture jitter, then correct a gap or overlap on the grid.
const JITTER = RATE / 50;
/// Frames held back before a batch is emitted, so the file is written in few slices.
const BATCH = RATE / 4;
const MAX_LAG = RATE * RECORDING_AUDIO_MAX_LAG_MS / 1000;

/** One captured packet: a plane of float samples per source channel. */
export interface AudioPacket {
  timestampMs: number;
  sampleRate: number;
  planes: Float32Array[];
}

interface Input {
  /** Frame after this input's last placed frame. */
  end: number;
  first: boolean;
  resampler: Resampler | null;
}

/// `planes` as `channels` interleaved, downmixed or upmixed the way Web Audio
/// does for "speakers": mono is copied to both sides, quad and 5.1 fold their
/// surrounds in, and other layouts keep their first two channels.
export function toLayout(planes: Float32Array[], channels: 1 | 2): Float32Array {
  const frames = planes[0]?.length ?? 0;
  const out = new Float32Array(frames * channels);
  const n = planes.length;
  const [a, b = a, c, d, e, f] = planes as [Float32Array, Float32Array?, Float32Array?, Float32Array?, Float32Array?, Float32Array?];
  if (n === 0) return out;
  const half = Math.SQRT1_2;
  for (let i = 0; i < frames; i++) {
    let l: number;
    let r: number;
    if (n === 4) {
      l = 0.5 * (a[i]! + c![i]!);
      r = 0.5 * (b[i]! + d![i]!);
    } else if (n === 6) {
      l = a[i]! + half * (c![i]! + e![i]!);
      r = b[i]! + half * (c![i]! + f![i]!);
    } else {
      l = a[i]!;
      r = b[i]!;
    }
    if (channels === 2) {
      out[i * 2] = l;
      out[i * 2 + 1] = r;
    } else if (n === 1) {
      out[i] = l;
    } else if (n === 6) {
      // Web Audio's 5.1 to mono keeps the centre at unity, unlike the stereo fold above.
      out[i] = half * (a[i]! + b[i]!) + c![i]! + 0.5 * (e![i]! + f![i]!);
    } else {
      out[i] = 0.5 * (l + r);
    }
  }
  return out;
}

/// Float to 16-bit with Chromium's scaling; a sum past full scale clips.
function toPcm(mix: Float32Array, frames: number, channels: number): Int16Array {
  const pcm = new Int16Array(frames * channels);
  for (let i = 0; i < pcm.length; i++) {
    const v = mix[i]!;
    pcm[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v < 0 ? v * 32768 : v * 32767);
  }
  return pcm;
}

export class RecordingAudio {
  /// The sum of every input from frame `written` on, interleaved.
  private mix: Float32Array;
  private written = 0;
  private segmentMs: number;
  private segmentStart = 0;
  private limit = 0;
  /// "closing": Pause or Stop fixed the boundary, and sound before it is still arriving.
  private state: "open" | "closing" | "closed" = "open";
  private closed: () => void = () => {};
  private readonly inputs: Input[];
  private readonly framesPerSlot: number;

  constructor(
    private readonly channels: 1 | 2,
    fps: ScreenRecordingFps,
    startMs: number,
    inputs: number,
    private readonly emit: (pcm: Int16Array) => void,
  ) {
    this.segmentMs = startMs;
    this.framesPerSlot = RATE / fps;
    this.mix = new Float32Array((BATCH + MAX_LAG) * channels);
    this.inputs = Array.from({ length: inputs }, () => ({ end: 0, first: true, resampler: null }));
  }

  /// Starts a segment after the claimed slots with the sound captured at `atMs`;
  /// a segment still closing is closed first.
  resume(atMs: number): void {
    this.settle();
    this.state = "open";
    this.segmentMs = atMs;
    this.segmentStart = this.written;
    for (const input of this.inputs) Object.assign(input, { end: this.written, first: true, resampler: null });
  }

  add(index: number, packet: AudioPacket, slots: number): void {
    if (this.state === "closed") return;
    const input = this.inputs[index]!;
    const ch = this.channels;
    if (this.state === "open") this.limit = slots * this.framesPerSlot;
    let frames = toLayout(packet.planes, ch);
    let timestampMs = packet.timestampMs;
    if (packet.sampleRate === RATE) {
      input.resampler = null;
    } else {
      if (input.resampler?.inRate !== packet.sampleRate) input.resampler = new Resampler(packet.sampleRate, ch);
      const { output, leadMs } = input.resampler.push(frames);
      frames = output;
      timestampMs += leadMs;
    }
    const count = frames.length / ch;
    let position = this.segmentStart + Math.round((timestampMs - this.segmentMs) * RATE / 1000);
    if (!input.first && Math.abs(position - input.end) <= JITTER) position = input.end;
    // A late packet lands where the mix is already written; none repeats
    // sound this input already placed.
    const from = Math.max(0, this.written - position, input.first ? 0 : input.end - position);
    // While open, sound can arrive before the clock claims its slot (on Windows
    // it is stamped ahead of the Worker's clock): it waits in the mix. Sound
    // further ahead than an input may lag behind is a packet queued before
    // transfer, stamped from the page's time origin. Closing, nothing past the boundary.
    const bound = this.state === "open" ? this.limit + MAX_LAG : this.limit;
    const to = Math.min(count, bound - position);
    if (to > from) {
      this.reserve(position + to);
      const offset = (position - this.written) * ch;
      for (let i = from * ch; i < to * ch; i++) this.mix[offset + i]! += frames[i]!;
      input.end = position + to;
      input.first = false;
    }
    if (this.state === "closing") {
      // Packets arrive in order: one reaching the boundary is this input's last
      // before it, and what it left uncovered was lost on the way.
      if (position + count >= this.limit) input.end = Math.max(input.end, this.limit);
      if (this.inputs.every(each => each.end >= this.limit)) this.settle();
    } else if (to > from) this.flush(false);
  }

  /// Pause and Stop end the segment at exactly the frame boundary after
  /// `slots`. The capture hands each packet over tens of milliseconds after
  /// it was captured, so the sound before the boundary is still arriving: the
  /// segment takes it, and closes, calling `done`, once every input has
  /// reached the boundary or `settle` is called.
  close(slots: number, done: () => void = () => {}): void {
    if (this.state === "closed") return done();
    this.limit = slots * this.framesPerSlot;
    this.state = "closing";
    this.closed = done;
    if (this.inputs.every(input => input.end >= this.limit)) this.settle();
  }

  /// Closes the segment now: sound that has not arrived is silence.
  settle(): void {
    if (this.state !== "closing") return;
    this.flush(true);
    this.mix.fill(0);
    for (const input of this.inputs) input.end = Math.min(input.end, this.written);
    this.state = "closed";
    const done = this.closed;
    this.closed = () => {};
    done();
  }

  private reserve(end: number): void {
    const needed = (end - this.written) * this.channels;
    if (needed <= this.mix.length) return;
    const grown = new Float32Array(Math.max(needed, this.mix.length * 2));
    grown.set(this.mix);
    this.mix = grown;
  }

  /// Emits the mix up to the frame every input has reached, or, for an input
  /// that has stalled, up to `MAX_LAG` behind the slot clock: its later sound
  /// in that span is lost rather than holding the others. Never past the last
  /// claimed slot, which the timer may not have claimed yet; `all` emits up to it.
  private flush(all: boolean): void {
    let reached = this.limit;
    for (const input of this.inputs) reached = Math.min(reached, input.end);
    const ready = all ? this.limit : Math.min(this.limit, Math.max(reached, this.limit - MAX_LAG));
    const count = ready - this.written;
    if (count <= 0 || (!all && count < BATCH)) return;
    this.reserve(ready);
    const ch = this.channels;
    this.emit(toPcm(this.mix, count, ch));
    this.mix.copyWithin(0, count * ch);
    this.mix.fill(0, this.mix.length - count * ch);
    this.written = ready;
  }
}
