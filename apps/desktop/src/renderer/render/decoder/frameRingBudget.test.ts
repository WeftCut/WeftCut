import { afterEach, expect, it } from "vitest";
import { MIB, PERFORMANCE_FIELDS, hydratePerformanceSettings } from "../../../shared/performance-settings";
import {
  frameRingByteBudget, registerFrameRing, unregisterFrameRing, resetFrameRingBudgetForTest,
} from "./frameRingBudget";

afterEach(() => {
  hydratePerformanceSettings(undefined);
  resetFrameRingBudgetForTest();
});

it("redistributes a runtime target across already registered rings", () => {
  const defaultBytes = PERFORMANCE_FIELDS.frame_ring_mib.default * MIB;
  registerFrameRing();
  registerFrameRing();
  expect(frameRingByteBudget()).toBe(defaultBytes / 2);
  hydratePerformanceSettings({ frame_ring_mib: 256 });
  expect(frameRingByteBudget()).toBe(256 * MIB / 2);
  unregisterFrameRing();
  expect(frameRingByteBudget()).toBe(256 * MIB);
  hydratePerformanceSettings(undefined);
  expect(frameRingByteBudget()).toBe(defaultBytes);
});
