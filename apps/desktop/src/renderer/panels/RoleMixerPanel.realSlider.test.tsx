// @vitest-environment jsdom
//
// The Role gain gesture against the real AppSlider (Base UI), the real audition
// override store, the real focus-region driver and the real shortcut dispatcher.
// RoleMixerPanel.test.tsx stubs
// the slider to a native input, so the orders this file owns (a pointer held
// past Escape, Escape before Base UI's thumb-focus frame) cannot occur there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "../i18n";
import type { RoleMixView } from "../ipc";
import { resetRoleGainOverrides, roleGainOverrideDb } from "../render/audio/roleGainOverrides";
import { useFocusRegions } from "../focus/useFocusRegions";
import { useShortcuts } from "../shortcuts/useShortcuts";

const { setRoleGain, updateRoleFlags, logEmit } = vi.hoisted(() => ({
  setRoleGain: vi.fn().mockResolvedValue(undefined),
  updateRoleFlags: vi.fn().mockResolvedValue(undefined),
  logEmit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../ipc", async (importActual) => {
  const actual = await importActual<typeof import("../ipc")>();
  return { ...actual, setRoleGain, updateRoleFlags, logEmit };
});
const rolesRef = vi.hoisted(() => ({ current: [] as RoleMixView[] }));
vi.mock("../state/projectStore", () => ({ useAudioRoles: () => rolesRef.current }));

import { RoleMixerPanel } from "./RoleMixerPanel";

const COMMITTED_DB = 6;
// Width of the stubbed control track. Pixels per dB follow from it and the
// fader's own range, read off the rendered thumb.
const CONTROL_PX = 500;
// How far the held drag travels, in fader steps below the committed gain.
const DRAG_STEPS = 25;

const fader = () => screen.getByLabelText("Dialogue gain fader") as HTMLInputElement;
const thumbOf = (input: HTMLElement) => input.closest(".app-slider-thumb") as HTMLElement;
const range = () => {
  const input = fader();
  return { min: Number(input.min), max: Number(input.max), step: Number(input.step) };
};
const pxPerDb = () => {
  const { min, max } = range();
  return CONTROL_PX / (max - min);
};
const xOf = (db: number) => (db - range().min) * pxPerDb();
const draggedDb = () => COMMITTED_DB - DRAG_STEPS * range().step;
// A second gesture's target, distinct from the first one's.
const otherDb = () => COMMITTED_DB - 2 * DRAG_STEPS * range().step;

// Frames are held and released by the test, so "before / after Base UI's
// thumb-focus frame" is an explicit order rather than a race.
let frames: FrameRequestCallback[] = [];
const flushFrames = () =>
  act(() => {
    const due = frames;
    frames = [];
    for (const cb of due) cb(performance.now());
  });

// The app's own Escape shortcut. It fires when focus is on a Panel root, which
// is where focus sits before Base UI's thumb-focus frame.
const restoreMaximizedPanel = vi.fn();
const SHORTCUT_HANDLERS = { restoreMaximizedPanel };

function Host() {
  useFocusRegions();
  useShortcuts({ handlers: SHORTCUT_HANDLERS });
  return (
    <div data-focus-region="role-mixer" tabIndex={-1}>
      <RoleMixerPanel onMutated={vi.fn().mockResolvedValue(undefined)} />
    </div>
  );
}

// jsdom implements no pointer capture; Base UI calls it on the press.
const CAPTURE_STUBS = {
  setPointerCapture: () => {},
  releasePointerCapture: () => {},
  hasPointerCapture: () => false,
};

beforeEach(() => {
  rolesRef.current = [{ role: "dialogue", gain_db: COMMITTED_DB, muted: false, solo: false }];
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  // Layout jsdom does not have: the control is a CONTROL_PX track, the thumb a
  // 12 px box centred on the value it shows. Everything else measures 0, which
  // keeps the Panel in its card layout.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const rect = (left: number, width: number) =>
      ({ left, width, right: left + width, top: 0, bottom: 10, height: 10, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    if (this.classList.contains("app-slider-control")) return rect(0, CONTROL_PX);
    if (this.classList.contains("app-slider-thumb")) {
      const input = this.querySelector("input");
      return rect(xOf(Number(input?.value ?? 0)) - 6, 12);
    }
    return rect(0, 0);
  });
  Object.assign(HTMLElement.prototype, CAPTURE_STUBS);
});

afterEach(() => {
  cleanup();
  resetRoleGainOverrides();
  for (const name of Object.keys(CAPTURE_STUBS)) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/// A press on the thumb centre, then a held drag in eight moves to `toDb`. The
/// press lands on the thumb; the moves go to the document, where Base UI listens
/// for the rest of the gesture.
function pressAndDrag(toDb: number) {
  const steps = 8;
  const startX = xOf(Number(fader().value));
  fireEvent.pointerDown(thumbOf(fader()), { button: 0, buttons: 1, pointerId: 1, clientX: startX, clientY: 5 });
  for (let i = 1; i <= steps; i += 1) {
    const x = startX + ((xOf(toDb) - startX) * i) / steps;
    fireEvent.pointerMove(document, { buttons: 1, pointerId: 1, clientX: x, clientY: 5 });
  }
  return xOf(toDb);
}
const moveHeld = (x: number) =>
  fireEvent.pointerMove(document, { buttons: 1, pointerId: 1, clientX: x, clientY: 5 });
const release = (x: number) =>
  fireEvent.pointerUp(document, { button: 0, buttons: 0, pointerId: 1, clientX: x, clientY: 5 });
/// A key goes to whatever holds focus.
const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

describe("Role gain fader on the real slider: Escape abandons a held drag", () => {
  it("clears the audition and records nothing when Escape follows the thumb taking focus", async () => {
    render(<Host />);
    const x = pressAndDrag(draggedDb());
    flushFrames();
    expect(document.activeElement).toBe(fader());
    expect(roleGainOverrideDb("dialogue")).toBe(draggedDb());

    pressEscape();
    expect(roleGainOverrideDb("dialogue")).toBeUndefined();
    expect(Number(fader().value)).toBe(COMMITTED_DB);

    release(x);
    await act(async () => {});
    expect(setRoleGain).not.toHaveBeenCalled();
  });

  it("stays cancelled while the button is held: a later move does not resume the audition and the release records nothing", async () => {
    render(<Host />);
    const x = pressAndDrag(draggedDb());
    flushFrames();
    expect(roleGainOverrideDb("dialogue")).toBe(draggedDb());
    pressEscape();
    expect(roleGainOverrideDb("dialogue")).toBeUndefined();

    // One fader step further: any move with the button still down.
    const nudged = x - range().step * pxPerDb();
    moveHeld(nudged);
    // Soft, so the release below is still checked; it must come after this
    // read because a release clears the override either way.
    expect.soft(roleGainOverrideDb("dialogue"), "a held move after Escape resumed the audition").toBeUndefined();
    release(nudged);
    await act(async () => {});
    expect(setRoleGain, "the release after Escape recorded a Role gain").not.toHaveBeenCalled();
  });

  it("cancels on Escape pressed before the slider's thumb-focus frame has run", async () => {
    render(<Host />);
    const x = pressAndDrag(draggedDb());
    // No frame has run, so Base UI has not focused the thumb yet.
    expect(document.activeElement).not.toBe(fader());
    expect(roleGainOverrideDb("dialogue")).toBe(draggedDb());

    pressEscape();
    expect.soft(roleGainOverrideDb("dialogue"), "Escape before the thumb took focus left the audition on").toBeUndefined();
    release(x);
    await act(async () => {});
    expect(setRoleGain, "the release after Escape recorded a Role gain").not.toHaveBeenCalled();
  });
  it("consumes the Escape that cancels, so the app's Escape shortcut does not also run", async () => {
    render(<Host />);
    const x = pressAndDrag(draggedDb());
    // Focus is still on the Panel root, where the shortcut would take Escape.
    expect(document.activeElement).not.toBe(fader());

    pressEscape();
    expect(roleGainOverrideDb("dialogue")).toBeUndefined();
    expect(restoreMaximizedPanel, "one Escape both cancelled the drag and ran a shortcut").not.toHaveBeenCalled();
    release(x);
    await act(async () => {});
  });

  it("records the next drag normally after a cancelled one", async () => {
    render(<Host />);
    const first = pressAndDrag(draggedDb());
    flushFrames();
    pressEscape();
    release(first);
    await act(async () => {});

    const second = pressAndDrag(otherDb());
    expect(roleGainOverrideDb("dialogue"), "the drag after a cancelled one does not audition").toBe(otherDb());
    release(second);
    await act(async () => {});
    expect(setRoleGain).toHaveBeenCalledTimes(1);
    expect(setRoleGain).toHaveBeenCalledWith("dialogue", otherDb());
  });

  it("records a keyboard step taken after a cancelled drag", async () => {
    render(<Host />);
    const x = pressAndDrag(draggedDb());
    flushFrames();
    pressEscape();
    release(x);
    await act(async () => {});

    fireEvent.keyDown(fader(), { key: "ArrowUp" });
    await act(async () => {});
    expect(setRoleGain, "a keyboard step after a cancelled drag recorded nothing").toHaveBeenCalledTimes(1);
    expect(setRoleGain).toHaveBeenCalledWith("dialogue", COMMITTED_DB + range().step);
  });

  it("starts a new gesture on the next press even when the cancelled drag's release was lost", async () => {
    render(<Host />);
    pressAndDrag(draggedDb());
    flushFrames();
    pressEscape();
    // No release reaches the slider: the next thing it sees is a new press.

    const x = pressAndDrag(otherDb());
    expect(roleGainOverrideDb("dialogue"), "the press after a lost release does not audition").toBe(otherDb());
    release(x);
    await act(async () => {});
    expect(setRoleGain).toHaveBeenCalledTimes(1);
    expect(setRoleGain).toHaveBeenCalledWith("dialogue", otherDb());
  });
});
