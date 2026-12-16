// @vitest-environment jsdom
//
// The Keyboard panel's rows, scope grouping, scope filter tabs, search,
// locked-action omission, and hint lines under dual-dispatch actions.
// `shortcuts/defs.test.ts` proves every `hintKey` resolves in both locales;
// this suite renders the panel to verify layout structure and scope-based
// filtering.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import i18n from "../i18n";
import { ACTION_DEFS, ACTION_IDS, CONFIGURABLE_ACTION_IDS } from "../shortcuts/defs";
import { KeybindingPanel } from "./KeybindingPanel";

afterEach(cleanup);
beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});

function renderPanel(keybindings: Record<string, string[]> = {}) {
  return render(
    <KeybindingPanel keybindings={keybindings} onChanged={vi.fn()} onError={vi.fn()} />,
  );
}

/// The row a label sits in, so an assertion is about one action, not the list.
const rowOf = (label: string): HTMLElement =>
  screen.getByText(label).closest("[data-action]")!;

const hintIn = (row: HTMLElement): string | null =>
  row.querySelector(".keybindings-hint")?.textContent ?? null;

describe("KeybindingPanel", () => {
  it("prints the dispatch rule under an action whose key does two things", () => {
    renderPanel();

    expect(hintIn(rowOf("Delete selected clip"))).toBe(i18n.t("hints.delete_selected"));
    expect(hintIn(rowOf("Nudge earlier"))).toBe(i18n.t("hints.nudge_back"));
  });

  it("prints nothing under an action whose label already says everything", () => {
    renderPanel();

    expect(hintIn(rowOf("Play / pause"))).toBeNull();
  });

  it("renders exactly one hint per configurable action that declares one", () => {
    const { container } = renderPanel();

    const declared = CONFIGURABLE_ACTION_IDS.filter(
      (id) => ACTION_DEFS[id].hintKey !== undefined,
    ).length;
    expect(declared).toBeGreaterThan(0);
    expect(container.querySelectorAll(".keybindings-hint")).toHaveLength(declared);
  });

  it("groups configurable actions by scope and hides locked defaults", () => {
    const { container } = renderPanel();

    const groups = [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
      (el) => el.dataset.scopeGroup,
    );
    expect(groups).toEqual([
      "application",
      "panel:timeline",
      "panel:preview",
      "panel:preview+timeline",
      "system",
    ]);

    expect(container.querySelectorAll("[data-action]")).toHaveLength(
      CONFIGURABLE_ACTION_IDS.length,
    );
    expect(
      container.querySelector('[data-scope-group="panel:preview+timeline"] [data-action="editCrop"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-action="recordScreen"]')).not.toBeNull();
    expect(container.querySelector('[data-action="createCheckpoint"]')).not.toBeNull();

    const locked = ACTION_IDS.filter((id) => ACTION_DEFS[id].configurable === false);
    expect(locked.length).toBeGreaterThan(0);
    for (const id of locked) {
      expect(container.querySelector(`[data-action="${id}"]`)).toBeNull();
    }
  });

  it("filters by scope and includes shared preview/timeline actions under either panel", () => {
    const { container } = renderPanel();

    fireEvent.click(container.querySelector('[data-scope-tab="panel:timeline"]')!);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:timeline", "panel:preview+timeline"]);

    fireEvent.click(container.querySelector('[data-scope-tab="panel:preview"]')!);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:preview", "panel:preview+timeline"]);

    fireEvent.click(container.querySelector('[data-scope-tab="system"]')!);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-action]")].map((el) => el.dataset.action),
    ).toEqual(["stopScreenRecording"]);
  });

  it("searches across all scopes when typing from a narrowed scope tab", () => {
    const { container } = renderPanel();

    fireEvent.click(container.querySelector('[data-scope-tab="panel:preview"]')!);
    expect(container.querySelector('[data-action="save"]')).toBeNull();

    const search = screen.getByRole("searchbox", { name: i18n.t("keybindings.search") });
    fireEvent.change(search, { target: { value: "Save" } });

    expect(
      container.querySelector('[data-scope-tab="all"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(container.querySelector('[data-action="save"]')).not.toBeNull();
  });

  it("finds every owner of a shared chord across disjoint scopes", () => {
    const { container } = renderPanel({
      toggleTailSnap: ["F3"],
      previewZoomIn: ["F3"],
    });

    fireEvent.click(container.querySelector('[data-scope-tab="panel:preview"]')!);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("keybindings.find_key") }));
    fireEvent.keyDown(window, { key: "F3", code: "F3" });

    expect(
      [...container.querySelectorAll<HTMLElement>("[data-action]")].map((el) => el.dataset.action),
    ).toEqual(["toggleTailSnap", "previewZoomIn"]);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:timeline", "panel:preview"]);
  });

  it("reports a reserved-key conflict without telling the user to unset a locked action", () => {
    const { container } = renderPanel();

    fireEvent.click(container.querySelector('[data-action="openProject"] .keybindings-add')!);
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });

    expect(
      container.querySelector('[data-action="openProject"] .kbd-capture-conflict')?.textContent,
    ).toBe(i18n.t("keybindings.conflict_fixed", { action: i18n.t("keybindings.pick_screen") }));
  });
});
