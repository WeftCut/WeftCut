// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  runWithLogging,
  useShortcuts,
  type HandlerMap,
  type OverrideMap,
} from "./useShortcuts";
import { usePickSessionStore } from "../colorpick/pickColor";
import { parseBinding } from "./match";
import { setActiveRegion } from "../focus/focusRegionStore";

// useShortcuts only reaches `logEmit` for activity-log breadcrumbs; stub the
// whole ipc surface so the dispatcher runs without a backend host (and keeps the
// test output free of unhandled `invoke` rejections).
vi.mock("../ipc", () => ({ logEmit: vi.fn(() => Promise.resolve()) }));
const { emitMock } = vi.hoisted(() => ({ emitMock: vi.fn(() => Promise.resolve()) }));
vi.mock("../bridge/events", () => ({ emit: emitMock }));

afterEach(cleanup);
// The scope gate reads a module-level store; a region leaking between tests
// would silently arm or disarm every scoped binding downstream.
afterEach(() => setActiveRegion(null));

function Harness({
  handlers,
  overrides,
}: {
  handlers: HandlerMap;
  overrides?: OverrideMap;
}) {
  useShortcuts({ handlers, ...(overrides ? { overrides } : {}) });
  return null;
}

function dispatchKey(
  target: Element,
  key: string,
  init?: KeyboardEventInit,
): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(ev);
  return ev;
}

function dispatchKeyUp(target: Element, key: string): KeyboardEvent {
  const ev = new KeyboardEvent("keyup", {
    key,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(ev);
  return ev;
}

function dispatchBinding(target: Element, binding: string): KeyboardEvent {
  const parsed = parseBinding(binding);
  const ev = new KeyboardEvent("keydown", {
    key: parsed.key,
    ...(parsed.code ? { code: parsed.code } : {}),
    ctrlKey: parsed.ctrl,
    metaKey: parsed.meta,
    shiftKey: parsed.shift,
    altKey: parsed.alt,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(ev);
  return ev;
}

describe("useShortcuts — NLE-style global accelerators", () => {
  it("fires Space→togglePlay and preempts a focused control's own keydown", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    // Stand-in for a Base UI menubar trigger that retains focus after a menu
    // action and would otherwise re-open on Space.
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    const chromeSpy = vi.fn();
    trigger.addEventListener("keydown", chromeSpy);
    trigger.focus();

    const ev = dispatchKey(trigger, " ");

    expect(togglePlay).toHaveBeenCalledTimes(1);
    // Capture-phase stopPropagation must keep the event from reaching the
    // focused control, so the menu never re-opens.
    expect(chromeSpy).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);

    trigger.remove();
  });

  it("consumes Space auto-repeat instead of leaking it to the focused control", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    const chromeSpy = vi.fn();
    trigger.addEventListener("keydown", chromeSpy);
    trigger.focus();

    dispatchKey(trigger, " ");
    const repeat = dispatchKey(trigger, " ", { repeat: true });

    // The repeat must not re-fire the action, but it MUST still be
    // consumed: an unprevented repeat keydown re-arms the native button's
    // Space activation, and its keyup click would toggle the control on
    // top of playback (the original double-fire).
    expect(togglePlay).toHaveBeenCalledTimes(1);
    expect(repeat.defaultPrevented).toBe(true);
    expect(chromeSpy).not.toHaveBeenCalled();

    trigger.remove();
  });

  it("consumes the keyup paired with a consumed keydown (Base UI spans activate on keyup)", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    // Stand-in for Base UI Switch.Root: nativeButton=false renders a
    // <span role="switch"> that Base UI toggles from its OWN keyup handler,
    // ignoring the keydown's defaultPrevented — only stopping the keyup
    // before it reaches the element keeps the switch from firing.
    const span = document.createElement("span");
    span.setAttribute("role", "switch");
    span.tabIndex = 0;
    document.body.appendChild(span);
    const keyupSpy = vi.fn();
    span.addEventListener("keyup", keyupSpy);
    span.focus();

    dispatchKey(span, " ");
    const up = dispatchKeyUp(span, " ");

    expect(togglePlay).toHaveBeenCalledTimes(1);
    expect(up.defaultPrevented).toBe(true);
    expect(keyupSpy).not.toHaveBeenCalled();

    // A keyup with no consumed keydown behind it passes through untouched.
    const strayUp = dispatchKeyUp(span, " ");
    expect(strayUp.defaultPrevented).toBe(false);
    expect(keyupSpy).toHaveBeenCalledTimes(1);

    span.remove();
  });

  it("re-fires repeatable actions on auto-repeat and keeps repeats native while editing", () => {
    const seekFrameForward = vi.fn();
    render(<Harness handlers={{ seekFrameForward }} />);

    dispatchKey(document.body, "ArrowRight");
    dispatchKey(document.body, "ArrowRight", { repeat: true });
    expect(seekFrameForward).toHaveBeenCalledTimes(2);

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    const ev = dispatchKey(input, "ArrowRight", { repeat: true });
    expect(seekFrameForward).toHaveBeenCalledTimes(2);
    expect(ev.defaultPrevented).toBe(false);
    input.remove();
  });

  it("yields Space when focus is inside an open overlay (role=menu)", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item = document.createElement("button");
    menu.appendChild(item);
    document.body.appendChild(menu);
    const itemSpy = vi.fn();
    item.addEventListener("keydown", itemSpy);
    item.focus();

    const ev = dispatchKey(item, " ");

    // Inside an open menu, Space belongs to the menu item, not the transport.
    expect(togglePlay).not.toHaveBeenCalled();
    expect(itemSpy).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(false);

    menu.remove();
  });

  it("yields a bare-key global while a text input is focused", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    const ev = dispatchKey(input, " ");

    expect(togglePlay).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);

    input.remove();
  });

  it("lets a text field answer its own key before a transport chord, which still works where the field has none", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} overrides={{ togglePlay: ["Mod+Enter", "Mod+P"] }} />);
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    const send = vi.fn((e: KeyboardEvent) => { if (e.key === "Enter") e.preventDefault(); });
    field.addEventListener("keydown", send);
    field.focus();

    dispatchBinding(field, "Mod+Enter");
    expect(send).toHaveBeenCalledTimes(1);
    expect(togglePlay).not.toHaveBeenCalled();
    dispatchBinding(field, "Mod+P");
    expect(togglePlay).toHaveBeenCalledTimes(1);
    dispatchBinding(document.body, "Mod+Enter");
    expect(togglePlay).toHaveBeenCalledTimes(2);

    field.remove();
  });

  it("ignores a stale override for a retired action, so its key keeps its live binding", () => {
    const addMarkerAtPlayhead = vi.fn();
    render(
      <Harness
        handlers={{ addMarkerAtPlayhead }}
        overrides={{ toggleMediaPool: ["M"] } as unknown as OverrideMap}
      />,
    );

    const event = dispatchKey(document.body, "m");
    expect(addMarkerAtPlayhead).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves Delete in the bubble phase so a capture-phase listener can preempt it", () => {
    const deleteSelected = vi.fn();
    // Delete is timeline-scoped, so the region must own the keyboard for the
    // preemption to be what's under test rather than the scope gate.
    setActiveRegion("timeline");
    render(<Harness handlers={{ deleteSelected }} />);

    // Mirrors the Timeline's sub-selection Delete: a capture-phase listener that
    // claims the key for the selected keyframe before the app-level handler.
    const preempt = vi.fn((e: KeyboardEvent) => {
      if (e.key === "Delete") e.stopImmediatePropagation();
    });
    window.addEventListener("keydown", preempt, true);

    const ev = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);

    expect(preempt).toHaveBeenCalled();
    expect(deleteSelected).not.toHaveBeenCalled();

    window.removeEventListener("keydown", preempt, true);
  });

  it("dispatches timeline copy/paste chords but preserves native editing shortcuts", () => {
    const copySelected = vi.fn();
    const pasteAtPlayhead = vi.fn();
    setActiveRegion("timeline");
    render(<Harness handlers={{ copySelected, pasteAtPlayhead }} />);

    expect(dispatchBinding(document.body, "Mod+C").defaultPrevented).toBe(true);
    expect(dispatchBinding(document.body, "Mod+V").defaultPrevented).toBe(true);
    expect(copySelected).toHaveBeenCalledTimes(1);
    expect(pasteAtPlayhead).toHaveBeenCalledTimes(1);

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    expect(dispatchBinding(input, "Mod+C").defaultPrevented).toBe(false);
    expect(dispatchBinding(input, "Mod+V").defaultPrevented).toBe(false);
    expect(copySelected).toHaveBeenCalledTimes(1);
    expect(pasteAtPlayhead).toHaveBeenCalledTimes(1);
    input.remove();
  });

  // ── Panel scope (ADR 0041) ────────────────────────────────────────────────
  //
  // The rule lives with the scope gate in `useShortcuts.ts`.

  it("deletes the selected clips from the lanes and the picture, never from a Panel with items of its own", () => {
    const deleteSelected = vi.fn();
    render(<Harness handlers={{ deleteSelected }} />);

    for (const region of ["media", "marker", "attribute", null] as const) {
      setActiveRegion(region);
      expect(dispatchKey(document.body, "Delete").defaultPrevented, String(region)).toBe(false);
    }
    expect(deleteSelected).not.toHaveBeenCalled();
    setActiveRegion("timeline");
    dispatchKey(document.body, "Delete");
    setActiveRegion("preview");
    dispatchKey(document.body, "Delete");
    expect(deleteSelected).toHaveBeenCalledTimes(2);
  });

  it("switches a view aid on from inside an Attribute field, but only with a key that types nothing", () => {
    const toggleSafeAreaGuides = vi.fn();
    const splitAtPlayhead = vi.fn();
    render(<Harness handlers={{ toggleSafeAreaGuides, splitAtPlayhead }}
      overrides={{ toggleSafeAreaGuides: ["F6", "Mod+Alt+G", "G"] }} />);
    setActiveRegion("attribute");
    const field = document.body.appendChild(document.createElement("input"));

    dispatchBinding(field, "F6");
    dispatchBinding(field, "Mod+Alt+G");
    expect(toggleSafeAreaGuides).toHaveBeenCalledTimes(2);
    expect(dispatchBinding(field, "G").defaultPrevented).toBe(false);
    expect(toggleSafeAreaGuides).toHaveBeenCalledTimes(2);

    // An edit waits until the value being typed is done with.
    expect(dispatchBinding(field, "Mod+B").defaultPrevented).toBe(false);
    field.remove();
    dispatchBinding(document.body, "Mod+B");
    expect(splitAtPlayhead).toHaveBeenCalledOnce();
  });

  it("keeps unscoped actions alive in every region", () => {
    const togglePlay = vi.fn();
    const addMarkerAtPlayhead = vi.fn();
    render(<Harness handlers={{ togglePlay, addMarkerAtPlayhead }} />);

    // Transport is global by design. So is the marker key: the user marks
    // while watching the preview.
    setActiveRegion("preview");
    dispatchKey(document.body, " ");
    dispatchBinding(document.body, "M");
    expect(togglePlay).toHaveBeenCalledTimes(1);
    expect(addMarkerAtPlayhead).toHaveBeenCalledTimes(1);
  });

  it("dispatches project undo/redo but leaves text-field undo to the platform", () => {
    // Inside a text field Cmd+Z means "undo my typing" — served by the macOS
    // Edit menu's `role: 'undo'` and by Chromium's editor elsewhere, but only
    // if this dispatcher does not consume the chord. Consuming it reverted a
    // project edit while the user watched an unchanged text box.
    const undo = vi.fn();
    const redo = vi.fn();
    render(<Harness handlers={{ undo, redo }} />);

    expect(dispatchBinding(document.body, "Mod+Z").defaultPrevented).toBe(true);
    expect(dispatchBinding(document.body, "Mod+Shift+Z").defaultPrevented).toBe(true);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    expect(dispatchBinding(input, "Mod+Z").defaultPrevented).toBe(false);
    expect(dispatchBinding(input, "Mod+Shift+Z").defaultPrevented).toBe(false);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);
    input.remove();
  });

  it("shortcuts are inert while a color-pick session is active", () => {
    const togglePlay = vi.fn();
    render(<Harness handlers={{ togglePlay }} />);

    usePickSessionStore.setState({ session: {} as never });
    try {
      const ev = dispatchKey(document.body, " ");
      expect(togglePlay).not.toHaveBeenCalled();
      expect(ev.defaultPrevented).toBe(false);
    } finally {
      usePickSessionStore.setState({ session: null });
    }
  });

  it("dispatches the exact Panel focus and maximize defaults", () => {
    const focusNextPanel = vi.fn();
    const focusPreviousPanel = vi.fn();
    const toggleMaximizePanel = vi.fn();
    render(
      <Harness
        handlers={{
          focusNextPanel,
          focusPreviousPanel,
          toggleMaximizePanel,
        }}
      />,
    );

    expect(
      dispatchBinding(document.body, "Ctrl+Shift+Period").defaultPrevented,
    ).toBe(true);
    expect(
      dispatchBinding(document.body, "Ctrl+Shift+Comma").defaultPrevented,
    ).toBe(true);
    expect(dispatchBinding(document.body, "Backquote").defaultPrevented).toBe(
      true,
    );
    expect(focusNextPanel).toHaveBeenCalledOnce();
    expect(focusPreviousPanel).toHaveBeenCalledOnce();
    expect(toggleMaximizePanel).toHaveBeenCalledOnce();

    const shiftedPeriod = new KeyboardEvent("keydown", {
      key: ">",
      code: "Period",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(shiftedPeriod);
    expect(shiftedPeriod.defaultPrevented).toBe(true);
    expect(focusNextPanel).toHaveBeenCalledTimes(2);
  });

  it("keeps Panel commands out of editable and transient widget contexts", () => {
    const focusNextPanel = vi.fn();
    const toggleMaximizePanel = vi.fn();
    render(
      <Harness
        handlers={{
          focusNextPanel,
          toggleMaximizePanel,
        }}
      />,
    );

    const input = document.createElement("input");
    document.body.appendChild(input);
    expect(
      dispatchBinding(input, "Ctrl+Shift+Period").defaultPrevented,
    ).toBe(false);
    expect(dispatchBinding(input, "Backquote").defaultPrevented).toBe(false);

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    expect(
      dispatchBinding(button, "Ctrl+Shift+Period").defaultPrevented,
    ).toBe(false);
    expect(dispatchBinding(button, "Backquote").defaultPrevented).toBe(false);

    expect(focusNextPanel).not.toHaveBeenCalled();
    expect(toggleMaximizePanel).not.toHaveBeenCalled();
    input.remove();
    dialog.remove();
  });
});

describe("runWithLogging — a command's own outcome", () => {
  it("a handler that answers with what it did logs that, still as one Shortcut row", async () => {
    const { logEmit } = await import("../ipc");
    const logEmitMock = vi.mocked(logEmit);
    logEmitMock.mockClear();

    runWithLogging("seekNextChangedRange", () => ({ message: "Landed", i18n_key: "log.landed", i18n_args: { index: 2 } }));

    expect(logEmitMock).toHaveBeenCalledTimes(1);
    const entry = logEmitMock.mock.calls[0]![0];
    expect(entry.category).toEqual({ kind: "Shortcut" });
    expect(entry.message).toBe("Landed");
    expect(entry.i18n_key).toBe("log.landed");
    expect(entry.i18n_args).toMatchObject({ actionId: "seekNextChangedRange", index: 2 });
  });
});

describe("runWithLogging — refusal rendering", () => {
  const wire = (err: Record<string, unknown>) =>
    new Error(
      `Error invoking remote method 'backend:invoke': Error: ${JSON.stringify(err)}`,
    );

  it("renders a structured refusal as the human line, not String(err)", async () => {
    const { logEmit } = await import("../ipc");
    const logEmitMock = vi.mocked(logEmit);
    logEmitMock.mockClear();

    runWithLogging("togglePlay", () =>
      Promise.reject(wire({ error: "TrackLocked", track: "t-9" })),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(logEmitMock).toHaveBeenCalledTimes(1);
    const entry = logEmitMock.mock.calls[0]![0];
    expect(entry.level).toBe("error");
    expect(entry.category).toEqual({ kind: "Shortcut" });
    expect(entry.message).toBe("#t-9 is locked.");
    expect(entry.i18n_key).toBe("errors.track_locked");
    expect(entry.details).toMatchObject({
      action: "togglePlay",
      error: { error: "TrackLocked", track: "t-9" },
    });
  });

  it("suppressed no-ops (NothingToUndo) log at debug — no error noise", async () => {
    const { logEmit } = await import("../ipc");
    const logEmitMock = vi.mocked(logEmit);
    logEmitMock.mockClear();

    runWithLogging("undo", () =>
      Promise.reject(wire({ error: "NothingToUndo" })),
    );
    await new Promise((r) => setTimeout(r, 0));

    const entry = logEmitMock.mock.calls[0]![0];
    expect(entry.level).toBe("debug");
    expect(entry.message).toBe("Nothing to undo");
  });

  it("non-refusal failures keep the raw shortcut framing", async () => {
    const { logEmit } = await import("../ipc");
    const logEmitMock = vi.mocked(logEmit);
    logEmitMock.mockClear();

    runWithLogging("togglePlay", () => {
      throw new Error("plain boom");
    });

    const entry = logEmitMock.mock.calls[0]![0];
    expect(entry.level).toBe("error");
    expect(entry.message).toBe(
      "Shortcut togglePlay failed: Error: plain boom",
    );
    expect(entry.i18n_key).toBe("log.shortcut_failed");
  });
});

describe("window routing", () => {
  it("dispatches a shared key to the focused panel regardless of catalogue order", () => {
    const toggleTailSnap = vi.fn(), togglePreviewSnap = vi.fn();
    render(<Harness handlers={{ toggleTailSnap, togglePreviewSnap }}
      overrides={{ toggleTailSnap: ["F3"], togglePreviewSnap: ["F3"] }} />);
    setActiveRegion("preview");
    dispatchBinding(document.body, "F3");
    expect(togglePreviewSnap).toHaveBeenCalledOnce();
    expect(toggleTailSnap).not.toHaveBeenCalled();
    setActiveRegion("timeline");
    dispatchBinding(document.body, "F3");
    expect(toggleTailSnap).toHaveBeenCalledOnce();
    setActiveRegion("media");
    expect(dispatchBinding(document.body, "F3").defaultPrevented).toBe(false);
    expect(togglePreviewSnap).toHaveBeenCalledOnce();
    expect(toggleTailSnap).toHaveBeenCalledOnce();
  });

  it("zooms the picture while the preview has focus and the timeline everywhere else", () => {
    const zoomTimelineIn = vi.fn(), previewZoomIn = vi.fn();
    const counts = () => [zoomTimelineIn.mock.calls.length, previewZoomIn.mock.calls.length];
    const handlers = { zoomTimelineIn, previewZoomIn };
    const { rerender } = render(<Harness handlers={handlers} />);
    for (const region of ["timeline", "attribute", null] as const) {
      setActiveRegion(region);
      dispatchBinding(document.body, "Mod+=");
    }
    expect(counts()).toEqual([3, 0]);
    setActiveRegion("preview");
    dispatchBinding(document.body, "Mod+=");
    expect(counts()).toEqual([3, 1]);

    // Moved to another key, the picture's zoom leaves this one to the timeline.
    rerender(<Harness handlers={handlers} overrides={{ previewZoomIn: ["F3"] }} />);
    dispatchBinding(document.body, "Mod+=");
    expect(counts()).toEqual([4, 1]);

    // At the picture's last stop the key does not start zooming the timeline.
    rerender(<Harness handlers={{ zoomTimelineIn }} />);
    dispatchBinding(document.body, "Mod+=");
    expect(counts()).toEqual([4, 1]);
  });

  it("blocks capture and bubble shortcuts until the last modal unmounts, even with focus outside", () => {
    const togglePlay = vi.fn(), zoomTimelineIn = vi.fn();
    render(<Harness handlers={{ togglePlay, zoomTimelineIn }} />);
    const outer = render(<div className="app-dialog" role="dialog" />);
    const inner = render(<div className="app-dialog" role="dialog" />);
    const press = () => {
      dispatchKey(document.body, " ");
      dispatchKey(document.body, "=");
    };
    press();
    inner.unmount();
    press();
    expect(togglePlay).not.toHaveBeenCalled();
    expect(zoomTimelineIn).not.toHaveBeenCalled();
    outer.unmount();
    press();
    expect(togglePlay).toHaveBeenCalledOnce();
    expect(zoomTimelineIn).toHaveBeenCalledOnce();
  });

  it("yields to composition, AltGraph, widgets and consumed events", () => {
    const save = vi.fn();
    render(<Harness handlers={{ save }} />);
    const button = document.createElement("button");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    dispatchBinding(button, "Mod+S");
    dialog.remove();
    const mods = { ctrlKey: true };
    dispatchKey(document.body, "s", { ...mods, isComposing: true });
    dispatchKey(document.body, "s", { ...mods, keyCode: 229 });
    dispatchKey(document.body, "s", { ...mods, modifierAltGraph: true });
    document.body.addEventListener("keydown", e => e.preventDefault(), { once: true });
    dispatchBinding(document.body, "Mod+S");
    expect(save).not.toHaveBeenCalled();
    dispatchBinding(document.body, "Mod+S");
    expect(save).toHaveBeenCalledOnce();
  });

  it("never installs a system shortcut in the DOM", () => {
    const stopScreenRecording = vi.fn();
    render(<Harness handlers={{ stopScreenRecording }} />);
    expect(dispatchBinding(document.body, "Mod+Alt+R").defaultPrevented).toBe(false);
    expect(stopScreenRecording).not.toHaveBeenCalled();
  });

  it("sends only playback and jump keys from the Performance Monitor", () => {
    function Monitor() {
      useShortcuts({ forward: true, overrides: { togglePlay: ["F3"] } });
      return null;
    }
    render(<Monitor />);
    setActiveRegion("timeline");
    // Left alone, not swallowed: the window keeps its own meaning for them.
    for (const chord of ["Mod+W", "Mod+S", "Mod+Z", "Mod+E", "Delete", "Mod+A", "Space"]) {
      expect(dispatchBinding(document.body, chord).defaultPrevented, chord).toBe(false);
    }
    expect(emitMock).not.toHaveBeenCalled();
    expect(dispatchBinding(document.body, "F3").defaultPrevented).toBe(true);
    expect(dispatchBinding(document.body, "ArrowLeft").defaultPrevented).toBe(true);
    expect(emitMock.mock.calls).toEqual([
      ["shortcuts:run", { id: "togglePlay", chord: "F3" }],
      ["shortcuts:run", { id: "seekFrameBack", chord: "ArrowLeft" }],
    ]);
  });

  it("accepts only current playback and jump bindings from the Performance Monitor", () => {
    const togglePlay = vi.fn(), closeProject = vi.fn(), selectAll = vi.fn();
    let send: (payload: unknown) => void = () => {};
    const dispose = vi.fn();
    const original = window.api;
    Object.defineProperty(window, "api", { configurable: true, value: {
      on: (event: string, listener: typeof send) => { if (event === "shortcuts:run") send = listener; return dispose; },
    } });
    try {
      function Editor() {
        useShortcuts({ receive: true, handlers: { togglePlay, closeProject, selectAll }, overrides: { togglePlay: ["F3"] } });
        return null;
      }
      const mounted = render(<Editor />);
      setActiveRegion("timeline");
      send({ id: "togglePlay", chord: "Space" });
      send({ id: "closeProject", chord: "Mod+W" });
      send({ id: "selectAll", chord: "Mod+A" });
      expect(togglePlay).not.toHaveBeenCalled();
      expect(closeProject).not.toHaveBeenCalled();
      expect(selectAll).not.toHaveBeenCalled();
      send({ id: "togglePlay", chord: "F3" });
      expect(togglePlay).toHaveBeenCalledOnce();
      mounted.unmount();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "api", { configurable: true, value: original });
    }
  });
});
