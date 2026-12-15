import { expect, it } from "vitest";
import fc from "fast-check";
import { indexSpans } from "./spanIndex";

it("matches a full scan in paint order across jumps, overlapping spans and retained items", () => {
  const range = fc.tuple(fc.nat(300), fc.integer({ min: 1, max: 100 }));
  fc.assert(fc.property(fc.array(range), fc.array(range, { minLength: 1 }), fc.array(fc.nat(30)), (rows, views, pins) => {
    const spans = rows.map(([startUs, length], i) => ({ id: String(i), startUs, endUs: startUs + length }));
    const query = indexSpans(spans);
    for (const [startUs, width] of views) {
      const endUs = startUs + width;
      const expected = spans.flatMap((s, i) =>
        pins.includes(i) || (s.startUs < endUs && s.endUs > startUs) ? [i] : []);
      expect(query({ startUs, endUs, retained: pins.map(String) })).toEqual(expected);
    }
  }));
});
