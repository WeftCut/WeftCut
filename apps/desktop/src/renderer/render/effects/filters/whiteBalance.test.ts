// @vitest-environment node
// The white-balance gains against colorimetry, by a route the module does not
// take: the published sRGB / BT.709 matrices of IEC 61966-2-1 instead of the
// ones colourConversion.ts derives from the primaries, and the white a gain
// produces read back as a chromaticity.
import { describe, expect, it } from "vitest";
import { DISPLAY_GAMMA } from "../../yuv/colourConversion";
import {
  REFERENCE_KELVIN,
  TEMPERATURE_MIRED_RANGE,
  TINT_DUV_RANGE,
  planckianXy,
  temperatureGains,
  tintGains,
} from "./whiteBalance";

type V3 = [number, number, number];

/// How far two chromaticities may sit apart and still be the same colour here:
/// the published matrices carry four decimals, the derived ones do not.
const CHROMA_TOLERANCE = 1e-4;

const XYZ_TO_RGB: V3[] = [
  [3.2406, -1.5372, -0.4986],
  [-0.9689, 1.8758, 0.0415],
  [0.0557, -0.204, 1.057],
];
const RGB_TO_XYZ: V3[] = [
  [0.4124, 0.3576, 0.1805],
  [0.2126, 0.7152, 0.0722],
  [0.0193, 0.1192, 0.9505],
];
const mul = (m: V3[], v: V3): V3 => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]) as V3;
const rgbOfXy = ([x, y]: [number, number]): V3 => mul(XYZ_TO_RGB, [x / y, 1, (1 - x - y) / y]);
const xyOfRgb = (rgb: V3): [number, number] => {
  const [X, Y, Z] = mul(RGB_TO_XYZ, rgb);
  return [X / (X + Y + Z), Y / (X + Y + Z)];
};
const uvOfXy = ([x, y]: [number, number]): [number, number] => {
  const d = -2 * x + 12 * y + 3;
  return [(4 * x) / d, (6 * y) / d];
};

/// The chromaticity the reference white takes under display-gamma gains: each
/// gain is a linear-light gain of g^γ.
function whiteUnder(gains: number[]): [number, number] {
  const white = rgbOfXy(planckianXy(REFERENCE_KELVIN));
  return xyOfRgb(white.map((c, i) => c * gains[i]! ** DISPLAY_GAMMA) as V3);
}

const gainsOf = (fn: (out: number[], v: number) => void, v: number) => {
  const out = [NaN, NaN, NaN];
  fn(out, v);
  return out;
};

describe("the Planckian locus approximation", () => {
  it("passes through CIE illuminant A, a 2856 K blackbody", () => {
    const [x, y] = planckianXy(2856);
    expect(Math.abs(x - 0.44757)).toBeLessThan(1e-3);
    expect(Math.abs(y - 0.40745)).toBeLessThan(1e-3);
  });

  it("joins its two halves at 4000 K, next to the warm full-scale white", () => {
    const [xBelow, yBelow] = planckianXy(4000);
    const [xAbove, yAbove] = planckianXy(4000.001);
    expect(Math.abs(xAbove - xBelow)).toBeLessThan(1e-4);
    expect(Math.abs(yAbove - yBelow)).toBeLessThan(1e-4);
  });
});

describe("temperature gains", () => {
  it("amount 0 is exactly unity", () => {
    expect(gainsOf(temperatureGains, 0)).toEqual([1, 1, 1]);
  });

  it("at ±100 turn the reference white the locus colour of a ±100 mired shift", () => {
    for (const amount of [100, -100]) {
      const kelvin = 1e6 / (1e6 / REFERENCE_KELVIN + TEMPERATURE_MIRED_RANGE * Math.sign(amount));
      const [x, y] = whiteUnder(gainsOf(temperatureGains, amount));
      const [lx, ly] = planckianXy(kelvin);
      expect(Math.abs(x - lx), `amount ${amount}, x`).toBeLessThan(CHROMA_TOLERANCE);
      expect(Math.abs(y - ly), `amount ${amount}, y`).toBeLessThan(CHROMA_TOLERANCE);
    }
  });
});

describe("tint gains", () => {
  it("amount 0 is exactly unity", () => {
    expect(gainsOf(tintGains, 0)).toEqual([1, 1, 1]);
  });

  it("at ±100 move the white TINT_DUV_RANGE off the locus, square to it, magenta below", () => {
    const at = (k: number) => uvOfXy(planckianXy(k));
    const [u0, v0] = at(REFERENCE_KELVIN);
    const [u1, v1] = at(REFERENCE_KELVIN + 1);
    const tLen = Math.hypot(u1 - u0, v1 - v0);
    const tangent = [(u1 - u0) / tLen, (v1 - v0) / tLen];
    for (const amount of [100, -100]) {
      const [u, v] = uvOfXy(whiteUnder(gainsOf(tintGains, amount)));
      const du = u - u0, dv = v - v0;
      expect(Math.abs(du * tangent[0]! + dv * tangent[1]!), `amount ${amount}: along the locus`).toBeLessThan(CHROMA_TOLERANCE);
      expect(Math.abs(Math.hypot(du, dv) - TINT_DUV_RANGE), `amount ${amount}: distance`).toBeLessThan(CHROMA_TOLERANCE);
      // Magenta (positive amount) is below the locus: negative Duv, lower v.
      expect(Math.sign(dv), `amount ${amount}: side`).toBe(-Math.sign(amount));
    }
  });
});
