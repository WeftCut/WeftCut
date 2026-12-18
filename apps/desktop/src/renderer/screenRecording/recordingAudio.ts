import { RECORDING_SAMPLE_RATE as RATE, type ScreenRecordingFps } from "../../shared/screenRecording";

// The audio device and the slot clock drift independently. Keep adjacent packets
// contiguous through capture jitter, then correct a gap or overlap on the grid.
const JITTER = RATE / 50;

export class RecordingAudio {
  private readonly batch: Int16Array;
  private written = 0;
  private used = 0;
  private segmentMs: number;
  private segmentStart = 0;
  private first = true;
  private limit = 0;
  private readonly samplesPerSlot: number;

  constructor(
    private readonly channels: 1 | 2,
    fps: ScreenRecordingFps,
    startMs: number,
    private readonly emit: (pcm: Int16Array) => void,
  ) {
    this.segmentMs = startMs;
    this.samplesPerSlot = RATE / fps * channels;
    this.batch = new Int16Array(RATE / 4 * channels);
  }

  resume(now: number): void {
    this.segmentMs = now;
    this.segmentStart = this.written;
    this.first = true;
  }

  private append(count: number, data?: Int16Array): void {
    let offset = 0;
    while (offset < count) {
      const length = Math.min(count - offset, this.batch.length - this.used);
      if (data) this.batch.set(data.subarray(offset, offset + length), this.used);
      else this.batch.fill(0, this.used, this.used + length);
      offset += length;
      this.used += length;
      if (this.used === this.batch.length) this.flush();
    }
  }

  private flush(): void {
    // The timer may not have claimed the last few milliseconds yet. Keep
    // those samples reversible until Pause or Stop fixes the boundary.
    const count = Math.min(this.used, this.limit - this.written);
    if (count === 0) return;
    this.emit(this.batch.slice(0, count));
    this.written += count;
    this.batch.copyWithin(0, count, this.used);
    this.used -= count;
  }

  add(timestampMs: number, pcm: Int16Array, slots: number): void {
    const step = this.channels;
    const position = this.segmentStart + Math.round((timestampMs - this.segmentMs) * RATE / 1000) * step;
    const end = this.written + this.used;
    this.limit = slots * this.samplesPerSlot;
    const nextBoundary = this.limit + this.samplesPerSlot;
    // A packet queued before transfer can still carry the page's time origin.
    if (position + pcm.length <= this.segmentStart || position >= nextBoundary) return;
    const gap = position - end;
    const adjust = this.first || Math.abs(gap) > JITTER * step;
    if (adjust && gap > 0) this.append(gap);
    const skip = adjust && gap < 0 ? Math.min(-gap, pcm.length) : 0;
    const room = nextBoundary - this.written - this.used;
    this.append(Math.min(pcm.length - skip, room), pcm.subarray(skip));
    this.first = false;
  }

  // Pause and Stop close a segment at exactly the video frame boundary.
  settle(slots: number): void {
    this.limit = slots * this.samplesPerSlot;
    const remaining = this.limit - this.written;
    this.used = Math.min(this.used, remaining);
    this.append(remaining - this.used);
    this.flush();
  }
}
