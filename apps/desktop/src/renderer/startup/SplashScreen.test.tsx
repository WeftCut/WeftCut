// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import iconSvg from "../public/icons/icon.svg?raw";
import { SplashScreen } from "./SplashScreen";
import type { StartupProgress } from "./initializeRenderer";
import { SPLASH_EXIT_DURATION_MS, SPLASH_INTRO_DURATION_MS } from "../../shared/tuning";

const READY_PROGRESS: StartupProgress = {
  pending: [],
  completed: 4,
  total: 4,
};
const READY_STATUS_PROPS = {
  startupProgress: READY_PROGRESS,
  routePending: false,
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
  await i18n.changeLanguage("en-US");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/// A path's drawn geometry as one point per vertex and control point, absolute.
/// `H`/`V` expand to the full point they reach, so `H457.661` and
/// `L457.661 149` read the same: the icon and the mark serialize one W with
/// different command letters as well as different rounding.
function pathPoints(d: string): Array<[number, number]> {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const points: Array<[number, number]> = [];
  let x = 0;
  let y = 0;
  let command = "";
  let i = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i]!)) command = tokens[i++]!;
    if (!/^[MLHVCZ]$/.test(command)) {
      throw new Error(`path command ${command} is not handled`);
    }
    if (command === "Z") continue;
    if (command === "H") x = num();
    else if (command === "V") y = num();
    else if (command === "C") {
      points.push([num(), num()], [num(), num()]);
      x = num();
      y = num();
    } else {
      x = num();
      y = num();
    }
    points.push([x, y]);
  }
  return points;
}

describe("SplashScreen launch mark", () => {
  it("clips the pulse to the icon's painted W, shifted into the mark frame", () => {
    const iconDocument = new DOMParser().parseFromString(iconSvg, "image/svg+xml");
    const iconW = iconDocument.querySelector('path[fill="#6696E6"]')?.getAttribute("d");
    expect(iconW).toBeTruthy();

    const { container } = render(
      <SplashScreen {...READY_STATUS_PROPS} ready onComplete={() => {}} />,
    );

    // The mark frame is 640 wide around the 440-wide icon, so the W sits at +100.
    const markW = container.querySelector("#splash-w-shape")?.getAttribute("d");
    expect(markW).toBeTruthy();
    const expected = pathPoints(iconW!).map(([x, y]) => [x + 100, y]);
    const actual = pathPoints(markW!);
    expect(actual).toHaveLength(expected.length);
    actual.forEach(([x, y], k) => {
      expect(x, `point ${k} x`).toBeCloseTo(expected[k]![0]!, 2);
      expect(y, `point ${k} y`).toBeCloseTo(expected[k]![1]!, 2);
    });

    expect(
      container.querySelector('#splash-pulse-w-clip use[href="#splash-w-shape"]'),
    ).not.toBeNull();

    const pulseTrace = container.querySelector(".splash-logo-pulse-trace");
    expect(pulseTrace?.getAttribute("clip-path")).toBe(
      "url(#splash-pulse-w-clip)",
    );
    const pulse = pulseTrace?.querySelector('g[transform="translate(100 0)"]');
    expect(
      pulse?.querySelectorAll(".logo-pulse-glow, .logo-pulse-core"),
    ).toHaveLength(2);
  });

  it("shows the checks that are currently keeping startup open", () => {
    const { container, rerender } = render(
      <SplashScreen
        ready={false}
        startupProgress={{
          pending: ["evaluation_runtime", "motif_catalog"],
          completed: 2,
          total: 4,
        }}
        routePending
        onComplete={() => {}}
      />,
    );

    expect(
      container.querySelector(".splash-progress-message")?.textContent,
    ).toBe("Checking: evaluation engine · Motif catalog");
    expect(container.querySelector(".splash-progress-count")?.textContent).toBe(
      "2/4",
    );

    rerender(
      <SplashScreen
        ready={false}
        startupProgress={READY_PROGRESS}
        routePending
        onComplete={() => {}}
      />,
    );
    expect(
      container.querySelector(".splash-progress-message")?.textContent,
    ).toBe("Checking the launch project…");
  });

  it("holds the completed mark until launch dependencies are ready", () => {
    const onComplete = vi.fn();
    const { container, rerender } = render(
      <SplashScreen
        {...READY_STATUS_PROPS}
        ready={false}
        onComplete={onComplete}
      />,
    );

    act(() => { vi.advanceTimersByTime(2 * SPLASH_INTRO_DURATION_MS); });

    expect(onComplete).not.toHaveBeenCalled();
    expect(
      container.firstElementChild?.classList.contains("splash-screen-waiting"),
    ).toBe(true);
    expect(
      container.firstElementChild?.classList.contains("splash-screen-pulsing"),
    ).toBe(true);

    rerender(
      <SplashScreen {...READY_STATUS_PROPS} ready onComplete={onComplete} />,
    );
    expect(
      container.firstElementChild?.classList.contains("splash-screen-exiting"),
    ).toBe(true);

    act(() => { vi.advanceTimersByTime(SPLASH_EXIT_DURATION_MS - 1); });
    expect(onComplete).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(1); });
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("keeps the full intro when dependencies finish early", () => {
    const onComplete = vi.fn();
    const { container } = render(
      <SplashScreen {...READY_STATUS_PROPS} ready onComplete={onComplete} />,
    );

    act(() => { vi.advanceTimersByTime(SPLASH_INTRO_DURATION_MS - 1); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(
      container.firstElementChild?.classList.contains("splash-screen-intro"),
    ).toBe(true);

    act(() => { vi.advanceTimersByTime(1); });
    expect(
      container.firstElementChild?.classList.contains("splash-screen-exiting"),
    ).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(SPLASH_EXIT_DURATION_MS); });
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("signals intro completion exactly when the motion finishes", () => {
    const onIntroComplete = vi.fn();
    render(
      <SplashScreen
        {...READY_STATUS_PROPS}
        ready={false}
        onIntroComplete={onIntroComplete}
        onComplete={() => {}}
      />,
    );

    act(() => { vi.advanceTimersByTime(SPLASH_INTRO_DURATION_MS - 1); });
    expect(onIntroComplete).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(1); });
    expect(onIntroComplete).toHaveBeenCalledOnce();

    // Still held (not ready) — the signal is about the motion, not the exit.
    act(() => { vi.advanceTimersByTime(2 * SPLASH_INTRO_DURATION_MS); });
    expect(onIntroComplete).toHaveBeenCalledOnce();
  });

  it("stays open for a manually controlled development preview", () => {
    const onComplete = vi.fn();
    const { container } = render(
      <SplashScreen
        {...READY_STATUS_PROPS}
        ready
        autoComplete={false}
        onComplete={onComplete}
      />,
    );

    act(() => { vi.advanceTimersByTime(2 * SPLASH_INTRO_DURATION_MS); });

    expect(onComplete).not.toHaveBeenCalled();
    expect(
      container.firstElementChild?.classList.contains("splash-screen-waiting"),
    ).toBe(true);
    expect(container.firstElementChild?.getAttribute("aria-busy")).toBe(
      "false",
    );
  });
});
