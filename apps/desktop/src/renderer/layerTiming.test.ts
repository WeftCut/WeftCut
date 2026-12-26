import { describe, expect, it } from 'vitest';
import { contentAt, contentAtUs, type TimedParams } from './layerTiming';
import { approximateTime, exactTime } from './timeMapping';

const retimed = (num: number, den: number, extra: Partial<TimedParams> = {}): TimedParams =>
  ({ kind: 'VideoClip', src_in_us: 0, time_map: { kind: 'Affine', rate: { num, den } }, ...extra });

/** Composition frame `frame` at 30 fps, on the whole-microsecond grid the preview ticks on. */
const gridUs = (frame: number): number => Math.floor(frame * 1_000_000 / 30);

describe('contentAtUs', () => {
  it('gives the exact content time on the whole-microsecond grid, at any rate', () => {
    const rates = [[7, 10], [1, 3], [3, 10], [9, 10], [11, 10], [2, 3], [13, 10], [3, 2], [1, 1]] as const;
    for (const [num, den] of rates) {
      const params = retimed(num, den, { src_in_us: 250_000 });
      for (let frame = 0; frame < 600; frame += 1) {
        const local = gridUs(frame);
        expect(contentAtUs(params, local), `rate ${num}/${den}, frame ${frame}`)
          .toBe(approximateTime(contentAt(params, exactTime(local))));
      }
    }
  });

  it('reaches a source frame start where the exact time does, never just below it', () => {
    // 70 % speed: every tenth composition frame lands on a whole source time.
    const params = retimed(7, 10);
    for (let frame = 0; frame < 3000; frame += 3) {
      const local = gridUs(frame);
      const exact = local * 7 / 10;
      if (Number.isInteger(exact)) expect(contentAtUs(params, local), `frame ${frame}`).toBe(exact);
    }
  });

  it('keeps a fractional source start exact', () => {
    const params = retimed(2, 3, { src_in_us: 100, source_phase: { in: { num: 1, den: 3 }, out: { num: 0, den: 1 } } });
    // 100 + 1/3 + 2/3 = 101, a whole microsecond.
    expect(contentAtUs(params, 1)).toBe(101);
  });

  it('follows a fractional clock through a nested composition', () => {
    const params = retimed(1, 2, { src_in_us: 1000 });
    expect(contentAtUs(params, 33_333.5)).toBe(1000 + 33_333.5 / 2);
  });
});
