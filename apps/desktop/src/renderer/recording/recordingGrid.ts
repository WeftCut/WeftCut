// Slot assignment for a screen recording: frames arrive when the screen
// changes, the file holds exactly one frame per slot of its frame rate. The
// recorder Worker encodes what this decides; frame times come from `frames.ts`.

/** Slots `first..last`, both included. */
export type SlotRange = readonly [first: number, last: number];

export interface GridArrival {
  /** Slots before this frame's that show the frame before it; null when none. */
  repeat: SlotRange | null;
  /** This frame's slot; null when a frame already holds the slot nearest its arrival. */
  slot: number | null;
}

export class RecordingGrid {
  private readonly periodMs: number;
  private startMs: number | null = null;
  private pausedMs: number | null = null;
  private last = -1;

  constructor(fpsNum: number, fpsDen: number) {
    this.periodMs = (1000 * fpsDen) / fpsNum;
  }

  /** Slots claimed so far: the recording's frame count. */
  get slots(): number {
    return this.last + 1;
  }

  /**
   * Where the next slot starts on the clock, null before the first frame.
   * Sound captured then belongs right after the claimed slots: after a resume
   * this is not the resume time, since the claimed slots can end up to a
   * slot and a half from the time they were claimed.
   */
  get nextSlotMs(): number | null {
    return this.startMs === null ? null : this.startMs + this.slots * this.periodMs;
  }

  /**
   * Stops the slot clock at `tMs`: until `resume` no slot is claimed, so the
   * paused time is not in the file and the slots stay consecutive across it.
   */
  pause(tMs: number): void {
    this.pausedMs ??= tMs;
  }

  /** Restarts the slot clock at `tMs`, where `pause` stopped it. */
  resume(tMs: number): void {
    if (this.pausedMs === null) return;
    if (this.startMs !== null) this.startMs += tMs - this.pausedMs;
    this.pausedMs = null;
  }

  /** A frame arrived at `tMs`. The first arrival is slot 0. */
  arrive(tMs: number): GridArrival {
    if (this.pausedMs !== null) return { repeat: null, slot: null };
    this.startMs ??= tMs;
    const slot = Math.round((tMs - this.startMs) / this.periodMs);
    if (slot <= this.last) return { repeat: null, slot: null };
    const repeat = this.claimThrough(slot - 1);
    this.last = slot;
    return { repeat, slot };
  }

  /**
   * No frame arrived by `tMs`: the slots that now show the last frame. Stops
   * short of any slot a frame arriving at `tMs` or later would still take, so
   * a late tick never costs a picture its slot.
   */
  settle(tMs: number): SlotRange | null {
    if (this.startMs === null || this.pausedMs !== null) return null;
    return this.claimThrough(Math.ceil((tMs - this.startMs) / this.periodMs - 0.5) - 1);
  }

  private claimThrough(slot: number): SlotRange | null {
    if (slot <= this.last) return null;
    const range: SlotRange = [this.last + 1, slot];
    this.last = slot;
    return range;
  }
}
