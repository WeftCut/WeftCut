import { GAMMA_LOG2_RANGE } from "./gammaSources";

// CPU reference for behaviour tests and comparison against actual GPU pixels.
export function gammaReference(src: [number, number, number, number], percentage: number): number[] {
  const amount = Math.max(-1, Math.min(1, percentage / 100));
  if (amount === 0 || src[3] < 0.0001) return [...src];
  const e = Math.pow(2, -amount * GAMMA_LOG2_RANGE);
  const rgb = src.slice(0, 3).map(v => Math.max(0, Math.min(1, v / src[3])));
  return [...rgb.map(v => Math.pow(v, e) * src[3]), src[3]];
}
