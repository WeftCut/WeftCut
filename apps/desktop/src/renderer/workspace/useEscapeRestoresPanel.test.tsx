// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

// A dispatched shortcut logs through IPC, which has no backend here.
vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  logEmit: vi.fn(),
}));

import { useModalLayer } from "../components/modalStack";
import { useEscapeRestoresPanel } from "./useEscapeRestoresPanel";

/** An open modal as the stack sees it, without a dialog's own Escape. */
function OpenModal() {
  useModalLayer();
  return null;
}

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const press = (target: Element = document.body, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(target, { key: "Escape", ...init });

it("answers Escape only while a Panel is maximized", () => {
  const restore = vi.fn();
  const { rerender } = renderHook(({ on }) => useEscapeRestoresPanel(on, restore), {
    initialProps: { on: false },
  });
  press();
  expect(restore).not.toHaveBeenCalled();
  rerender({ on: true });
  press(document.body, { ctrlKey: true });
  expect(restore).not.toHaveBeenCalled();
  press();
  expect(restore).toHaveBeenCalledOnce();
  rerender({ on: false });
  press();
  expect(restore).toHaveBeenCalledOnce();
});

it("leaves Escape to a text field, an open popup, a dialog and whoever already used it", () => {
  const restore = vi.fn();
  renderHook(() => useEscapeRestoresPanel(true, restore));

  const input = document.body.appendChild(document.createElement("input"));
  press(input);

  const popup = document.body.appendChild(document.createElement("div"));
  popup.setAttribute("role", "dialog");
  press(popup.appendChild(document.createElement("button")));

  const owner = document.body.appendChild(document.createElement("button"));
  owner.addEventListener("keydown", (e) => e.preventDefault());
  press(owner);

  const dialog = render(<OpenModal />);
  press();
  expect(restore).not.toHaveBeenCalled();

  dialog.unmount();
  press();
  expect(restore).toHaveBeenCalledOnce();
});
