// @vitest-environment jsdom
//
// The Keyboard panel's rows, scope grouping, scope filter tabs, search,
// locked-action omission, and hint lines under dual-dispatch actions.
// `shortcuts/defs.test.ts` proves every `hintKey` resolves in both locales;
// this suite renders the panel to verify layout structure and scope-based
// filtering.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import i18n from "../i18n";
import { KEYBINDING_PRESETS } from "../../shared/keybindingPresets";
import { ACTION_DEFS, ACTION_IDS } from "../shortcuts/defs";
import { KeybindingPanel } from "./KeybindingPanel";

const ipc = vi.hoisted(() => ({ applyPreset: vi.fn(), resetAll: vi.fn() }));
vi.mock("../ipc", async (original) => ({
  ...(await original<typeof import("../ipc")>()),
  keybindingsApplyPreset: ipc.applyPreset,
  keybindingsResetAll: ipc.resetAll,
}));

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

  it("renders exactly one hint per action that declares one", () => {
    const { container } = renderPanel();

    const declared = ACTION_IDS.filter(
      (id) => ACTION_DEFS[id].hintKey !== undefined,
    ).length;
    expect(declared).toBeGreaterThan(0);
    expect(container.querySelectorAll(".keybindings-hint")).toHaveLength(declared);
  });

  it("groups every action by scope", () => {
    const { container } = renderPanel();

    const groups = [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
      (el) => el.dataset.scopeGroup,
    );
    expect(groups).toEqual([
      "application",
      "panel:timeline",
      "panel:preview",
      "system",
    ]);

    expect(container.querySelectorAll("[data-action]")).toHaveLength(
      ACTION_IDS.length,
    );
    expect(
      container.querySelector('[data-scope-group="panel:timeline"] [data-action="deleteSelected"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-action="toggleAgentMode"]')).not.toBeNull();
    expect(container.querySelector('[data-action="createCheckpoint"]')).not.toBeNull();
  });

  it("filters by scope", () => {
    const { container } = renderPanel();

    fireEvent.click(container.querySelector('[data-scope-tab="panel:timeline"]')!);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:timeline"]);

    fireEvent.click(container.querySelector('[data-scope-tab="panel:preview"]')!);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:preview"]);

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
      togglePreviewSnap: ["F3"],
    });

    fireEvent.click(container.querySelector('[data-scope-tab="panel:preview"]')!);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("keybindings.find_key") }));
    fireEvent.keyDown(window, { key: "F3", code: "F3" });

    expect(
      [...container.querySelectorAll<HTMLElement>("[data-action]")].map((el) => el.dataset.action),
    ).toEqual(["toggleTailSnap", "togglePreviewSnap"]);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-scope-group]")].map(
        (el) => el.dataset.scopeGroup,
      ),
    ).toEqual(["panel:timeline", "panel:preview"]);
  });
});

describe("replacing the whole configuration", () => {
  const onChanged = vi.fn();
  const custom = { undo: ["F3"] };
  const preset = KEYBINDING_PRESETS["final-cut"].file.overrides;
  const pick = async (keybindings: Record<string, string[]>, name: string) => {
    render(<KeybindingPanel keybindings={keybindings} onChanged={onChanged} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  };

  beforeEach(() => {
    onChanged.mockReset();
    ipc.applyPreset.mockReset().mockResolvedValue(preset);
    ipc.resetAll.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("applies a preset over a shipped layout without asking", async () => {
    const ask = vi.spyOn(window, "confirm");
    await pick(KEYBINDING_PRESETS.premiere.file.overrides, "Final Cut Pro");
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(preset));
    expect(ipc.applyPreset).toHaveBeenCalledWith("final-cut");
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks before keys changed by hand are lost, and keeps them on a refusal", async () => {
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    await pick(custom, "Final Cut Pro");
    fireEvent.click(screen.getByText("Restore all defaults"));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ipc.applyPreset).not.toHaveBeenCalled();
    expect(ipc.resetAll).not.toHaveBeenCalled();

    ask.mockReturnValue(true);
    fireEvent.click(screen.getByText("Restore all defaults"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({}));
  });

  it("marks the preset in use", async () => {
    render(<KeybindingPanel keybindings={preset} onChanged={onChanged} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    await screen.findByRole("menuitemradio", { name: "Final Cut Pro", checked: true });
    expect(screen.getAllByRole("menuitemradio", { checked: true })).toHaveLength(1);
  });
});
