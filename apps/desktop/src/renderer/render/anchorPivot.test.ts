import { describe, expect, it } from "vitest";

import { anchorOr, anchorPivot, DEFAULT_ANCHOR } from "./anchorPivot";

/// Where the four corners of a `texW×texH` quad land once Pixi applies
/// `world = position + R·S·(local − pivot)`. The assertions below are about
/// RENDERED geometry, not about the intermediate pivot/position pair — that is
/// the invariant is scaling and rotation around the stored Position.
function worldCorners(
  r: { pivotX: number; pivotY: number; posX: number; posY: number },
  texW: number,
  texH: number,
  scaleX: number,
  scaleY: number,
  angleDeg = 0,
): Array<[number, number]> {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const map = (lx: number, ly: number): [number, number] => {
    const dx = (lx - r.pivotX) * scaleX;
    const dy = (ly - r.pivotY) * scaleY;
    return [r.posX + dx * cos - dy * sin, r.posY + dx * sin + dy * cos];
  };
  return [map(0, 0), map(texW, 0), map(texW, texH), map(0, texH)];
}

const base = {
  x: 100,
  y: 50,
  anchorX: 0.5,
  anchorY: 0.5,
  texW: 200,
  texH: 100,
};

describe("anchorPivot", () => {
  it("puts the pivot on the anchor in local (texture) space", () => {
    const r = anchorPivot(base);
    expect(r.pivotX).toBe(100);
    expect(r.pivotY).toBe(50);
  });

  it("scales, flips and rotates around the stored anchor position", () => {
    const r = anchorPivot(base);
    // The rendered box's bounds stay centred on (x, y) = (100, 50). A flip is a
    // negative scale_x on the sprite; 180° about the centre swaps opposite corners.
    const cases: Array<[string, number, number, number, [number, number, number, number]]> = [
      ["scale 0.25", 0.25, 0.25, 0, [75, 125, 37.5, 62.5]],
      ["scale 1", 1, 1, 0, [0, 200, 0, 100]],
      ["scale 2.5", 2.5, 2.5, 0, [-150, 350, -75, 175]],
      ["non-uniform scale", 3, 0.5, 0, [-200, 400, 25, 75]],
      ["horizontal flip", -1, 1, 0, [0, 200, 0, 100]],
      ["rotation 180°", 1, 1, 180, [0, 200, 0, 100]],
    ];
    for (const [label, scaleX, scaleY, angle, [minX, maxX, minY, maxY]] of cases) {
      const corners = worldCorners(r, base.texW, base.texH, scaleX, scaleY, angle);
      const xs = corners.map(([cx]) => cx);
      const ys = corners.map(([, cy]) => cy);
      expect(Math.min(...xs), label).toBeCloseTo(minX, 9);
      expect(Math.max(...xs), label).toBeCloseTo(maxX, 9);
      expect(Math.min(...ys), label).toBeCloseTo(minY, 9);
      expect(Math.max(...ys), label).toBeCloseTo(maxY, 9);
    }
  });

  it("degrades to the old pivot-less transform at anchor (0, 0)", () => {
    const r = anchorPivot({ ...base, anchorX: 0, anchorY: 0});
    expect(r).toEqual({ pivotX: 0, pivotY: 0, posX: 100, posY: 50 });
  });

  it("lands at (x, y) before the first frame binds (EMPTY texture)", () => {
    for (const tex of [null, 0]) {
      const r = anchorPivot({ ...base, texW: tex, texH: tex });
      expect(r).toEqual({ pivotX: 0, pivotY: 0, posX: 100, posY: 50 });
    }
  });

  // An absent anchor coalesces to DEFAULT_ANCHOR, not to 0 — see `anchorOr`.
  it("coalesces an absent anchor to the stored default, not to zero", () => {
    for (const absent of [undefined, Number.NaN]) {
      expect(
        anchorPivot({ ...base, anchorX: absent, anchorY: absent }),
      ).toEqual(anchorPivot({ ...base, anchorX: 0.5, anchorY: 0.5 }));
    }
    expect(anchorOr(undefined)).toBe(DEFAULT_ANCHOR);
    expect(anchorOr(0)).toBe(0);
  });

});
