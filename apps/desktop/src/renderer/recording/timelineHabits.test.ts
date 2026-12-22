// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { readTimelineHabit, writeTimelineHabit } from "./timelineHabits";

afterEach(() => localStorage.clear());

describe("the Record dialog's Timeline switches", () => {
  it("are off when nothing is stored", () => {
    expect(readTimelineHabit("placeOnTimeline")).toBe(false);
    expect(readTimelineHabit("playTimeline")).toBe(false);
  });

  it("read anything but a stored true as off", () => {
    for (const bad of ["1", "yes", "TRUE", "", "{}", "on"]) {
      localStorage.setItem("weftcut.recording.placeOnTimeline", bad);
      expect(readTimelineHabit("placeOnTimeline"), bad).toBe(false);
    }
  });

  it("keep each switch under its own key", () => {
    writeTimelineHabit("placeOnTimeline", true);
    expect(localStorage.getItem("weftcut.recording.placeOnTimeline")).toBe("true");
    expect(readTimelineHabit("placeOnTimeline")).toBe(true);
    expect(readTimelineHabit("playTimeline")).toBe(false);
    writeTimelineHabit("playTimeline", true);
    writeTimelineHabit("placeOnTimeline", false);
    expect(readTimelineHabit("placeOnTimeline")).toBe(false);
    expect(readTimelineHabit("playTimeline")).toBe(true);
  });
});
