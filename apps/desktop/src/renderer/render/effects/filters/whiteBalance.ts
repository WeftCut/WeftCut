// The per-channel gains behind the temperature and tint colour matrices: the
// white point moved along (temperature) or across (tint) the Planckian locus,
// expressed as display-gamma gains relative to D65. Pure and GPU-free;
// colorMatrices.ts writes them onto a diagonal. Each function fills a 3-slot
// out-param and allocates nothing, because it runs per frame like the writers.
//
// A gain on power-law-encoded values is a gain in linear light: (k·v)^γ =
// k^γ·v^γ. So a white balance is computed in linear BT.709 and encoded once,
// k_enc = k_lin^(1/γ), and the stock matrix shader needs no linearising pass.

import { BT709, DISPLAY_GAMMA, XYZ_TO_BT709 } from "../../yuv/colourConversion";

/// The correlated colour temperature of D65, the working white the gains are
/// relative to.
export const REFERENCE_KELVIN = 6504;

/// The white-point shift at `amount = ±100`, in mired (1e6 / K): +100 turns a
/// D65 white the colour of a 3941 K source (a warmer image), −100 that of an
/// 18604 K one. Linear in mired because
/// photographic correction filters are rated in mireds and equal mired steps
/// look about equally large.
export const TEMPERATURE_MIRED_RANGE = 100;

/// The distance off the locus at `amount = ±100`, as CIE 1960 Duv — a strong
/// green or magenta cast, beyond what mixed lighting usually needs.
export const TINT_DUV_RANGE = 0.02;

/// Where the cubic approximation below holds.
const KELVIN_MIN = 1667;
const KELVIN_MAX = 25000;

const KR = BT709.kr;
const KB = BT709.kb;
const KG = 1 - KR - KB;

/// x of the Planckian locus at `kelvin`, Kim et al.'s cubic spline (2002).
function planckianX(kelvin: number): number {
  const t = 1e3 / kelvin;
  return kelvin <= 4000
    ? -0.2661239 * t ** 3 - 0.2343589 * t ** 2 + 0.8776956 * t + 0.17991
    : -3.0258469 * t ** 3 + 2.1070379 * t ** 2 + 0.2226347 * t + 0.24039;
}

/// y of the locus from its own x, the same spline's second half.
function planckianY(x: number, kelvin: number): number {
  if (kelvin <= 2222) return -1.1063814 * x ** 3 - 1.3481102 * x ** 2 + 2.18555832 * x - 0.20219683;
  if (kelvin <= 4000) return -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867;
  return 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
}

/// CIE 1931 xy of a blackbody at `kelvin`, inside [1667 K, 25000 K].
export function planckianXy(kelvin: number): [number, number] {
  const x = planckianX(kelvin);
  return [x, planckianY(x, kelvin)];
}

/// Linear BT.709 RGB of chromaticity (x, y) at Y = 1, into `out`.
function linearRgb(out: number[], x: number, y: number): void {
  const X = x / y;
  const Z = (1 - x - y) / y;
  for (let i = 0; i < 3; i++) {
    const row = XYZ_TO_BT709[i]!;
    out[i] = row[0] * X + row[1] + row[2] * Z;
  }
}

const REFERENCE_RGB = [0, 0, 0];
{
  const [x, y] = planckianXy(REFERENCE_KELVIN);
  linearRgb(REFERENCE_RGB, x, y);
}

/// Gains that take the reference white to chromaticity (x, y), scaled so a
/// grey keeps its Rec.709 luminance, then encoded to display gamma. Dividing by
/// the locus's own D65-temperature colour, not by D65, is what makes amount 0
/// the identity: D65 sits slightly off the locus.
function encodedGains(out: number[], x: number, y: number): void {
  linearRgb(out, x, y);
  const r = out[0]! / REFERENCE_RGB[0]!;
  const g = out[1]! / REFERENCE_RGB[1]!;
  const b = out[2]! / REFERENCE_RGB[2]!;
  const luma = KR * r + KG * g + KB * b;
  out[0] = (r / luma) ** (1 / DISPLAY_GAMMA);
  out[1] = (g / luma) ** (1 / DISPLAY_GAMMA);
  out[2] = (b / luma) ** (1 / DISPLAY_GAMMA);
}

/// The source temperature whose colour a D65 white takes at `amount`: positive
/// is lower kelvin, a warmer image. Clamped to the spline's range.
export function temperatureKelvin(amount: number): number {
  const mired = 1e6 / REFERENCE_KELVIN + TEMPERATURE_MIRED_RANGE * (amount / 100);
  return Math.min(KELVIN_MAX, Math.max(KELVIN_MIN, 1e6 / mired));
}

/// Display-gamma R, G, B gains for a temperature `amount`.
export function temperatureGains(out: number[], amount: number): void {
  if (amount === 0) {
    out[0] = 1; out[1] = 1; out[2] = 1;
    return;
  }
  const kelvin = temperatureKelvin(amount);
  const x = planckianX(kelvin);
  encodedGains(out, x, planckianY(x, kelvin));
}

const uv = ([x, y]: [number, number]): [number, number] => {
  const d = -2 * x + 12 * y + 3;
  return [(4 * x) / d, (6 * y) / d];
};

/// The reference white on the locus in CIE 1960 (u, v), and the unit normal
/// there that points ABOVE the locus — towards green, the side Duv counts
/// positive.
const REFERENCE_UV = uv(planckianXy(REFERENCE_KELVIN));
const GREEN_NORMAL: [number, number] = (() => {
  const [u1, v1] = uv(planckianXy(REFERENCE_KELVIN + 1));
  const [u0, v0] = uv(planckianXy(REFERENCE_KELVIN - 1));
  const len = Math.hypot(u1 - u0, v1 - v0);
  const n: [number, number] = [-(v1 - v0) / len, (u1 - u0) / len];
  return n[1] > 0 ? n : [-n[0], -n[1]];
})();

/// Display-gamma R, G, B gains for a tint `amount`: positive is magenta, which
/// is NEGATIVE Duv (below the locus), negative is green.
export function tintGains(out: number[], amount: number): void {
  if (amount === 0) {
    out[0] = 1; out[1] = 1; out[2] = 1;
    return;
  }
  const duv = -TINT_DUV_RANGE * (amount / 100);
  const u = REFERENCE_UV[0] + duv * GREEN_NORMAL[0];
  const v = REFERENCE_UV[1] + duv * GREEN_NORMAL[1];
  const d = 2 * u - 8 * v + 4;
  encodedGains(out, (3 * u) / d, (2 * v) / d);
}
