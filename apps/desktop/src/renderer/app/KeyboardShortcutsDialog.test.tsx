// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import i18n from "../i18n";
import { ShortcutBindingsProvider } from "../shortcuts/bindings-context";
import { useSettingsRequest } from "../settings/settingsRequest";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";

afterEach(cleanup);
beforeEach(async () => {
  await i18n.changeLanguage("en-US");
  useSettingsRequest.setState({ request: null });
});

function renderSheet(overrides: Record<string, string[]> = {}, onClose = vi.fn()) {
  const result = render(
    <ShortcutBindingsProvider overrides={overrides}>
      <KeyboardShortcutsDialog onClose={onClose} />
    </ShortcutBindingsProvider>,
  );
  return { ...result, onClose, dialog: screen.getByRole("dialog", { name: "Keyboard Shortcuts" }) };
}

describe("KeyboardShortcutsDialog", () => {
  it("highlights bound keys on the active layer and switches layers when holding a modifier", () => {
    const { dialog } = renderSheet();

    const keyQ = dialog.querySelector('[data-kbd-key="q"]')!;
    const keyG = dialog.querySelector('[data-kbd-key="g"]')!;
    expect(keyQ.classList.contains("is-bound")).toBe(true);
    expect(keyG.classList.contains("is-bound")).toBe(false);

    // Holding Ctrl previews the Ctrl modifier layer where Group (Ctrl+G) lives.
    fireEvent.keyDown(window, { key: "Control", code: "ControlLeft", ctrlKey: true });
    expect(keyG.classList.contains("is-bound")).toBe(true);
    expect(keyQ.classList.contains("is-bound")).toBe(false);

    // Releasing Ctrl returns to the base layer.
    fireEvent.keyUp(window, { key: "Control", code: "ControlLeft", ctrlKey: false });
    expect(keyQ.classList.contains("is-bound")).toBe(true);
    expect(keyG.classList.contains("is-bound")).toBe(false);
  });

  it("follows physical keypresses, keeps the inspected combo after keyup, and shows sibling combos", () => {
    const { dialog } = renderSheet();

    fireEvent.keyDown(window, { key: "m", code: "KeyM" });
    const keyM = dialog.querySelector('[data-kbd-key="m"]')!;
    expect(keyM.classList.contains("is-selected")).toBe(true);
    expect(keyM.classList.contains("is-pressed")).toBe(true);

    fireEvent.keyUp(window, { key: "m", code: "KeyM" });
    expect(keyM.classList.contains("is-pressed")).toBe(false);
    expect(keyM.classList.contains("is-selected")).toBe(true);

    // Exact match plus other combinations sharing M (Shift+M, Mod+Shift+M).
    expect(dialog.querySelector('[data-sheet-action="addMarkerAtPlayhead"]')).not.toBeNull();
    expect(dialog.querySelector('[data-sheet-action="seekNextMarker"]')).not.toBeNull();
    expect(dialog.querySelector('[data-sheet-action="seekPrevMarker"]')).not.toBeNull();
    expect(dialog.querySelector('[data-sheet-action="save"]')).toBeNull();
  });

  it("displays every owner across disjoint scopes when inspecting a shared key", () => {
    const { dialog } = renderSheet({
      toggleTailSnap: ["F3"],
      togglePreviewSnap: ["F3"],
    });

    const keyF3 = dialog.querySelector('[data-kbd-key="F3"]')!;
    expect(keyF3.classList.contains("is-bound")).toBe(true);
    fireEvent.click(keyF3);

    expect(
      [...dialog.querySelectorAll<HTMLElement>("[data-sheet-action]")].map(
        (el) => el.dataset.sheetAction,
      ),
    ).toEqual(["toggleTailSnap", "togglePreviewSnap"]);
    expect(
      [...dialog.querySelectorAll<HTMLElement>("[data-sheet-group]")].map(
        (el) => el.dataset.sheetGroup,
      ),
    ).toEqual(["panel:timeline", "panel:preview"]);
  });

  it("highlights matching keycaps when filtering by search query", () => {
    const { dialog } = renderSheet();

    const search = screen.getByRole("searchbox", { name: i18n.t("shortcuts_sheet.search") });
    fireEvent.change(search, { target: { value: "Blade" } });

    expect(dialog.querySelector('[data-kbd-key="c"]')?.classList.contains("is-search-match")).toBe(
      true,
    );
    expect(dialog.querySelector('[data-sheet-action="toggleBladeMode"]')).not.toBeNull();
    expect(dialog.querySelector('[data-sheet-action="save"]')).toBeNull();
  });

  it("closes the cheat sheet and opens Settings → Keyboard from Customize", () => {
    const { onClose } = renderSheet();

    fireEvent.click(screen.getByRole("button", { name: i18n.t("shortcuts_sheet.customize") }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(useSettingsRequest.getState().request?.category).toBe("keyboard");
  });

  it("renders Esc as inert, intercepts Tab for inspection, and uses Escape to clear filters before closing", () => {
    const { dialog, onClose } = renderSheet();

    expect(dialog.querySelector('[data-kbd-key="Escape"]')).toBeNull();

    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      code: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(dialog.querySelector('[data-kbd-key="Tab"]')?.classList.contains("is-selected")).toBe(
      true,
    );

    // First Escape clears the active key selection without closing the dialog.
    const firstEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(firstEsc);
    });
    expect(firstEsc.defaultPrevented).toBe(true);
    expect(dialog.querySelector('[data-kbd-key="Tab"]')?.classList.contains("is-selected")).toBe(
      false,
    );
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape (no active filter) passes through so Base UI can close the dialog.
    const secondEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(secondEsc);
    });
    expect(secondEsc.defaultPrevented).toBe(false);
  });
});
