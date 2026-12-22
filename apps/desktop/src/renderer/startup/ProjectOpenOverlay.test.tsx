// @vitest-environment jsdom
//
// ProjectOpenOverlay lifecycle: invisible input-blocking during the delay
// window so fast opens never flash, full-screen reveal past the delay, minimum
// visible hold and fade-out once the editor commits, suppression under the
// launch splash, and exact W-mask geometry parity with `public/icons/icon.svg`.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import iconSvg from "../public/icons/icon.svg?raw";
import {
  PROJECT_OPEN_OVERLAY_DELAY_MS,
  PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS,
  PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS,
} from "../../shared/tuning";
import { ProjectOpenOverlay } from "./ProjectOpenOverlay";
import {
  beginProjectOpen,
  cancelProjectOpen,
  finishProjectOpenMounting,
  handoffProjectOpenToEditor,
  projectNameFromPath,
  resetProjectOpenOverlay,
  useProjectOpenOverlayStore,
} from "./projectOpenOverlayStore";

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
  resetProjectOpenOverlay();
  await i18n.changeLanguage("en-US");
});

afterEach(() => {
  cleanup();
  resetProjectOpenOverlay();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ProjectOpenOverlay", () => {
  it("stays silent for a fast open that settles inside the reveal delay", () => {
    const { container } = render(<ProjectOpenOverlay />);
    expect(container.querySelector(".project-open-overlay")).toBeNull();

    let token = 0;
    act(() => {
      token = beginProjectOpen("Quick Cut");
    });

    // Blocks input immediately without showing the stage before the delay.
    const blocking = container.querySelector(".project-open-overlay");
    expect(blocking?.classList.contains("project-open-overlay-blocking")).toBe(true);
    expect(container.querySelector(".project-open-stage")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_DELAY_MS - 1);
    });
    expect(container.querySelector(".project-open-stage")).toBeNull();

    act(() => {
      handoffProjectOpenToEditor(token);
      finishProjectOpenMounting();
    });
    expect(container.querySelector(".project-open-overlay")).toBeNull();
  });

  it("reveals past the delay, holds for the minimum visible duration, then fades out", () => {
    const { container } = render(<ProjectOpenOverlay />);

    let token = 0;
    act(() => {
      token = beginProjectOpen("Autumn Trip");
    });
    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_DELAY_MS);
    });

    const visible = container.querySelector(".project-open-overlay");
    expect(visible?.classList.contains("project-open-overlay-visible")).toBe(true);
    expect(container.querySelector(".project-open-name")?.textContent).toBe("Autumn Trip");
    expect(container.querySelector(".project-open-status")?.textContent).toBe("Opening project…");

    // Editor finishes right after reveal: overlay holds until the minimum visible window passes.
    act(() => {
      handoffProjectOpenToEditor(token);
      finishProjectOpenMounting();
    });
    expect(
      container.querySelector(".project-open-overlay")?.classList.contains("project-open-overlay-visible"),
    ).toBe(true);

    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS - 1);
    });
    expect(
      container.querySelector(".project-open-overlay")?.classList.contains("project-open-overlay-visible"),
    ).toBe(true);

    // Past minimum hold → enters exiting fade while retaining the project name.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      container.querySelector(".project-open-overlay")?.classList.contains("project-open-overlay-exiting"),
    ).toBe(true);
    expect(container.querySelector(".project-open-name")?.textContent).toBe("Autumn Trip");

    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS - 1);
    });
    expect(container.querySelector(".project-open-overlay")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector(".project-open-overlay")).toBeNull();
  });

  it("exits immediately without extra hold when the open already outlasted the minimum window", () => {
    const { container } = render(<ProjectOpenOverlay />);

    let token = 0;
    act(() => {
      token = beginProjectOpen("Long Migration");
    });
    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_DELAY_MS + PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS);
    });
    expect(
      container.querySelector(".project-open-overlay")?.classList.contains("project-open-overlay-visible"),
    ).toBe(true);

    act(() => {
      cancelProjectOpen(token);
    });
    expect(
      container.querySelector(".project-open-overlay")?.classList.contains("project-open-overlay-exiting"),
    ).toBe(true);

    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS);
    });
    expect(container.querySelector(".project-open-overlay")).toBeNull();
  });

  it("stays hidden while suppressed by the launch splash", () => {
    const { container } = render(<ProjectOpenOverlay suppressed />);
    act(() => {
      beginProjectOpen("Suppressed");
    });
    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_DELAY_MS * 2);
    });
    expect(container.querySelector(".project-open-overlay")).toBeNull();
  });

  it("masks the sheen strictly to the icon's painted W path", () => {
    const iconDoc = new DOMParser().parseFromString(iconSvg, "image/svg+xml");
    const iconW = iconDoc.querySelector('path[fill="#6696E6"]')?.getAttribute("d");
    expect(iconW).toBeTruthy();

    const { container } = render(<ProjectOpenOverlay />);
    act(() => {
      beginProjectOpen("Example");
    });
    act(() => {
      vi.advanceTimersByTime(PROJECT_OPEN_OVERLAY_DELAY_MS);
    });

    const clip = container.querySelector<HTMLElement>(".project-open-mark-sheen-clip");
    expect(clip).not.toBeNull();
    const maskValue =
      clip?.style.maskImage ||
      clip?.style.webkitMaskImage ||
      clip?.style.getPropertyValue("mask-image") ||
      clip?.style.getPropertyValue("-webkit-mask-image") ||
      clip?.getAttribute("style") ||
      "";
    expect(decodeURIComponent(maskValue)).toContain(`d="${iconW}"`);
  });
});

describe("projectOpenOverlayStore", () => {
  it("ignores stale tokens when a newer open has superseded them", () => {
    const first = beginProjectOpen("First");
    const second = beginProjectOpen("Second");

    cancelProjectOpen(first);
    handoffProjectOpenToEditor(first);
    expect(useProjectOpenOverlayStore.getState()).toMatchObject({
      phase: "opening",
      projectName: "Second",
      token: second,
    });

    handoffProjectOpenToEditor(second);
    expect(useProjectOpenOverlayStore.getState().phase).toBe("mounting");
    finishProjectOpenMounting();
    expect(useProjectOpenOverlayStore.getState().phase).toBe("idle");
  });

  it("derives the project folder name from POSIX and Windows project file paths", () => {
    expect(projectNameFromPath("/home/u/Videos/Autumn/project.wcpr")).toBe("Autumn");
    expect(projectNameFromPath("C:\\Users\\u\\Videos\\Trip\\project.json")).toBe("Trip");
    expect(projectNameFromPath("/home/u/Videos/Standalone/")).toBe("Standalone");
    expect(projectNameFromPath("")).toBeNull();
  });
});
