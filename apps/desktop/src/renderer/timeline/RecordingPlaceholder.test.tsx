// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import i18n from "../i18n";
import { useRecordingStore, type RecordingPlacing } from "../recording/recordingStore";
import { RecordingInsertMark, RecordingPlaceholderRow } from "./RecordingPlaceholder";

const placing: RecordingPlacing = {
  compositionId: "root", compositionName: "Timeline", startUs: 2_000_000, timecode: "00:00:02:00",
  playTimeline: false, projectId: "p1", video: true, recordsVoice: true, sound: true, name: "Login flow",
};
const IDLE = {
  phase: "idle" as const, countdown: null, clock: null, sourceName: null, stopShortcut: null, placing: null, playbackGuarded: false,
};

const row = (compositionId: string) =>
  <RecordingPlaceholderRow compositionId={compositionId} headerColPx={160} widthPx={2000} pxPerSec={50} visible />;

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});
afterEach(() => {
  cleanup();
  act(() => useRecordingStore.setState(IDLE));
});

describe("the placeholder of a take being placed", () => {
  it("shows on the composition it lands in, not on another one", () => {
    act(() => useRecordingStore.setState({ ...IDLE, phase: "recording", clock: { startedAt: Date.now(), pausedAt: null }, placing }));
    render(<>{row("root")}{row("group")}</>);
    expect(screen.getAllByTestId("recording-placeholder")).toHaveLength(1);
    expect(screen.getByTestId("recording-placeholder").textContent).toContain("Login flow");
  });

  it("is not shown for a take that is not placed", () => {
    act(() => useRecordingStore.setState({ ...IDLE, phase: "recording", clock: { startedAt: Date.now(), pausedAt: null } }));
    render(row("root"));
    expect(screen.queryByTestId("recording-placeholder")).toBeNull();
  });

  it("is as wide as the recorded time, on whole pixels, from the destination", () => {
    const now = Date.now();
    // Paused after 3.01 s: 150.5 px at 50 px/s.
    act(() => useRecordingStore.setState({ ...IDLE, phase: "recording", clock: { startedAt: now - 3010, pausedAt: now }, placing }));
    render(row("root"));
    const placeholder = screen.getByTestId("recording-placeholder");
    expect(placeholder.hasAttribute("data-paused")).toBe(true);
    expect(placeholder.querySelector(".recording-dot")!.getAttribute("data-state")).toBe("paused");
    const body = placeholder.querySelector<HTMLElement>("[style*='left: 100px']")!;
    expect(body.style.width).toBe("151px");
  });

  it("draws a sound band only for sound that will land: a video whose sound the project does not pair is one band", () => {
    const bands = (sound: boolean) => {
      act(() => useRecordingStore.setState({
        ...IDLE, phase: "recording", clock: { startedAt: Date.now(), pausedAt: null }, placing: { ...placing, sound },
      }));
      const { unmount } = render(row("root"));
      const count = screen.getByTestId("recording-placeholder").querySelectorAll("[class*='bg-surface-raised']").length;
      unmount();
      return count;
    };
    expect(bands(true), "picture and sound").toBe(2);
    expect(bands(false), "picture alone").toBe(1);
  });

  it("gives way to the insert line while the take counts down", () => {
    act(() => useRecordingStore.setState({ ...IDLE, phase: "counting", countdown: 3, placing }));
    render(<>{row("root")}<RecordingInsertMark compositionId="root" pxPerSec={50} /><RecordingInsertMark compositionId="group" pxPerSec={50} /></>);
    expect(screen.queryByTestId("recording-placeholder")).toBeNull();
    expect(screen.getAllByTestId("recording-insert-mark")).toHaveLength(1);
    expect(screen.getByTestId("recording-insert-mark").textContent).toBe("3 s");
  });
});
