// A still decodes at the smallest power-of-two fraction of its size that still
// covers the largest size its layer is drawn at.
import { beforeAll, expect, it } from "vitest";

import type { ImageOverlayView } from "../ipc";
import { initEval } from "../eval";
import { IN_IDENTITY, OUT_IDENTITY, type Keyframe } from "../../shared/keyframe";
import { IMAGE_DECODE_SCALE_MIN } from "../../shared/tuning";
import { imageDecodeScale } from "./imageDecodeScale";

beforeAll(async () => { await initEval(); });

const fixed = (value: number) => ({ mode: "Static" as const, value });
const key = (t_us: number, value: number): Keyframe<number> => ({
  id: `k${t_us}`, t_us, value, in: { ...IN_IDENTITY, mode: "Auto" }, out: { ...OUT_IDENTITY, mode: "Auto" },
  continuity: "Smooth", segment: { kind: "Linear" },
});
const linear = (...keys: Keyframe<number>[]): ImageOverlayView["scale_x"] =>
  ({ mode: "Keyframed", value: keys, extrapolate: { before: "Hold", after: "Hold" } });

function view(scale_x: ImageOverlayView["scale_x"], scale_y: ImageOverlayView["scale_y"] = scale_x): ImageOverlayView {
  return {
    media_id: "m", media_label: "m", x: fixed(0), y: fixed(0), scale_x, scale_y, scale_linked: false,
    rotation_deg: fixed(0), opacity: fixed(1), anchor_x: fixed(0.5), anchor_y: fixed(0.5),
    fade_in_us: 0, fade_out_us: 0,
  };
}

it("rounds the drawn scale up to a power of two", () => {
  expect(imageDecodeScale(view(fixed(0.32)), 3_000_000)).toBe(0.5);
  expect(imageDecodeScale(view(fixed(0.5)), 3_000_000)).toBe(0.5);
  expect(imageDecodeScale(view(fixed(0.2)), 3_000_000)).toBe(0.25);
});

it("never decodes above the natural size", () => {
  expect(imageDecodeScale(view(fixed(1)), 3_000_000)).toBe(1);
  expect(imageDecodeScale(view(fixed(3)), 3_000_000)).toBe(1);
});

it("covers the larger axis and a flipped one", () => {
  expect(imageDecodeScale(view(fixed(0.2), fixed(0.4)), 3_000_000)).toBe(0.5);
  expect(imageDecodeScale(view(fixed(-0.3)), 3_000_000)).toBe(0.5);
});

it("keeps a texture for a layer scaled to nothing", () => {
  expect(imageDecodeScale(view(fixed(0)), 3_000_000)).toBe(IMAGE_DECODE_SCALE_MIN);
});

it("covers the largest scale a keyframed push-in reaches", () => {
  expect(imageDecodeScale(view(linear(key(0, 0.3), key(3_000_000, 0.6))), 3_000_000)).toBe(1);
  expect(imageDecodeScale(view(linear(key(0, 0.3), key(3_000_000, 0.36))), 3_000_000)).toBe(0.5);
  // A peak in the middle of the layer counts, not just its ends.
  expect(imageDecodeScale(view(linear(key(0, 0.2), key(1_500_000, 0.7), key(3_000_000, 0.2))), 3_000_000)).toBe(1);
});
