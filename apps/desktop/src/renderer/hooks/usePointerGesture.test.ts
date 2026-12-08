// @vitest-environment jsdom
import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

// A dispatched shortcut logs through IPC, which has no backend here.
vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  logEmit: vi.fn(),
}));

import { useShortcuts } from "../shortcuts/useShortcuts";
import { usePointerGesture } from "./usePointerGesture";

afterEach(cleanup);

// The press that abandons a drag does only that: the app's own Escape actions
// (here, restoring a maximized panel) wait for the next press.
it("spends the Escape that ends a gesture, and only that one", () => {
  const restore = vi.fn();
  renderHook(() => useShortcuts({ handlers: { restoreMaximizedPanel: restore } }));
  const { result } = renderHook(usePointerGesture);
  const gesture = { move: vi.fn(), release: vi.fn(), cancel: vi.fn() };
  result.current(1, gesture);

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(gesture.cancel, "Escape cancels the gesture").toHaveBeenCalledOnce();
  expect(restore, "the cancelling Escape reaches no other handler").not.toHaveBeenCalled();

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(restore, "with no gesture live, Escape is the app's again").toHaveBeenCalledOnce();
});

it.each(["release", "cancel", "escape", "blur", "unmount", "replacement"])(
  "ends an owned pointer exactly once on %s and leaves no active listeners",
  (ending) => {
    const { result, unmount } = renderHook(usePointerGesture);
    const gesture = { move: vi.fn(), release: vi.fn(), cancel: vi.fn() };
    result.current(7, gesture);
    // A different touch cannot move, release or cancel this one.
    fireEvent.pointerMove(window, { pointerId: 8, clientX: 100 });
    fireEvent.pointerUp(window, { pointerId: 8 });
    fireEvent.pointerCancel(window, { pointerId: 8 });
    expect(gesture.move).not.toHaveBeenCalled();
    expect(gesture.release).not.toHaveBeenCalled();
    expect(gesture.cancel).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 50 });
    expect(gesture.move).toHaveBeenCalledOnce();

    if (ending === "release") fireEvent.pointerUp(window, { pointerId: 7 });
    else if (ending === "cancel") fireEvent.pointerCancel(window, { pointerId: 7 });
    else if (ending === "escape") fireEvent.keyDown(window, { key: "Escape" });
    else if (ending === "blur") fireEvent.blur(window);
    else if (ending === "unmount") unmount();
    else result.current(9, { move: vi.fn(), release: vi.fn(), cancel: vi.fn() });

    const ended = () => {
      expect(gesture.move).toHaveBeenCalledOnce();
      expect(gesture.release).toHaveBeenCalledTimes(ending === "release" ? 1 : 0);
      expect(gesture.cancel).toHaveBeenCalledTimes(ending === "release" ? 0 : 1);
    };
    fireEvent.pointerMove(window, { pointerId: 7 });
    fireEvent.pointerUp(window, { pointerId: 7 });
    fireEvent.pointerCancel(window, { pointerId: 7 });
    ended();
    // Each later ending is checked on its own, so a leak names its listener.
    fireEvent.keyDown(window, { key: "Escape" });
    ended();
    fireEvent.blur(window);
    ended();
  },
);
