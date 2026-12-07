// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppTooltip, AppTooltipGroup } from "./AppTooltip";

/// Past the group's open delay, with room to spare.
const SETTLED_MS = 1000;

/// The pointer arriving over `el` and resting there, as the browser reports
/// it: entering the box around the control, then moving over the control.
function hover(el: HTMLElement) {
  const box = el.parentElement!;
  fireEvent.pointerEnter(box, { pointerType: "mouse" });
  fireEvent.mouseEnter(box);
  fireEvent.mouseMove(el);
  act(() => {
    vi.advanceTimersByTime(SETTLED_MS);
  });
}

describe("AppTooltip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("opens over the hovered control with its label and its key as a key cap", () => {
    render(
      <AppTooltipGroup>
        <AppTooltip label="Blade tool" keyCap="C" data-testid="tip">
          <button type="button" aria-label="Blade tool">icon</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    expect(screen.queryByTestId("tip")).toBeNull();

    hover(screen.getByRole("button"));

    const tip = screen.getByTestId("tip");
    expect(tip.textContent).toBe("Blade toolC");
    expect(tip.querySelector("kbd")?.textContent).toBe("C");
  });

  it("keeps a label's line breaks only for a tooltip that asks for them", () => {
    // controls.css gives `.app-tooltip-multiline` `white-space: pre-line`;
    // jsdom applies no stylesheet, so the class is what this can see.
    render(
      <AppTooltipGroup>
        <AppTooltip label={"Optimizing\nWaiting for the decoder"} multiline data-testid="multi">
          <button type="button" aria-label="Card">a</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    hover(screen.getByRole("button"));
    expect(screen.getByTestId("multi").classList.contains("app-tooltip-multiline")).toBe(true);
    cleanup();

    render(
      <AppTooltipGroup>
        <AppTooltip label="Blade tool" data-testid="single">
          <button type="button" aria-label="Blade tool">b</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    hover(screen.getByRole("button"));
    expect(screen.getByTestId("single").classList.contains("app-tooltip-multiline")).toBe(false);
  });

  it("draws no key cap for a control without a binding", () => {
    render(
      <AppTooltipGroup>
        <AppTooltip label="Show markers" data-testid="tip">
          <button type="button" aria-label="Show markers">icon</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    hover(screen.getByRole("button"));
    expect(screen.getByTestId("tip").textContent).toBe("Show markers");
    expect(screen.getByTestId("tip").querySelector("kbd")).toBeNull();
  });

  // React delivers no mouse events to a disabled button, and that button's
  // tooltip is the one that says what it is waiting for.
  it("opens over a disabled control", () => {
    render(
      <AppTooltipGroup>
        <AppTooltip label="Add a clip first" data-testid="tip">
          <button type="button" aria-label="Blade tool" disabled>icon</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    hover(screen.getByRole("button"));
    expect(screen.getByTestId("tip").textContent).toBe("Add a clip first");
  });

  // The control stays the caller's: its props and handlers are untouched, and
  // it gains no native `title` that would open a second tooltip.
  it("leaves the control as the caller wrote it", () => {
    const onClick = vi.fn();
    render(
      <AppTooltip label="Blade tool">
        <button type="button" aria-label="Blade tool" data-kind="tool" onClick={onClick}>icon</button>
      </AppTooltip>,
    );
    const button = screen.getByRole("button", { name: "Blade tool" });
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    expect(button.getAttribute("data-kind")).toBe("tool");
    expect(button.hasAttribute("title")).toBe(false);
    expect(button.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each(["top", "right", "bottom", "left"] as const)("asks for the %s side", (side) => {
    render(
      <AppTooltipGroup>
        <AppTooltip label="Blade tool" side={side} data-testid="tip">
          <button type="button" aria-label="Blade tool">icon</button>
        </AppTooltip>
      </AppTooltipGroup>,
    );
    hover(screen.getByRole("button"));
    expect(screen.getByTestId("tip").getAttribute("data-side")).toBe(side);
  });
});
