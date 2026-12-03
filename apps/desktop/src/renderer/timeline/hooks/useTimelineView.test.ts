// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { viewStateDefaults, type ViewState } from "../../../shared/view-state";
import { resetViewState } from "../../state/viewState";
import { CTRL_WHEEL_MAX_STEP_RATIO } from "../../lib/ctrlWheelZoom";
import { DEFAULT_PX_PER_SEC, headerColumnPx } from "../geometry";
import { useTimelineView } from "./useTimelineView";

// The view-state read is the hook's one side effect on mount. Left permanently
// pending by default: the zoom under test is then the DEFAULT (no loaded value
// to reason about), no state lands outside `act`, and — because the owner arms
// its writer only once the read lands — nothing reaches disk either. The
// restore cases below serve a document instead.
const ipcMocks = vi.hoisted(() => ({
  viewStateGet: vi.fn<() => Promise<ViewState>>(),
  viewStateSet: vi.fn<(state: ViewState) => Promise<void>>(),
}));
vi.mock("../../ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../ipc")>()),
  viewStateGet: ipcMocks.viewStateGet,
  viewStateSet: ipcMocks.viewStateSet,
}));

// The owner memoizes one read per project, so each case starts from an unread
// document of its own.
beforeEach(() => {
  resetViewState();
  ipcMocks.viewStateGet.mockReset().mockReturnValue(new Promise<ViewState>(() => {}));
  ipcMocks.viewStateSet.mockReset().mockResolvedValue(undefined);
});
afterEach(() => resetViewState());

/// A stand-in scroll root. jsdom lays nothing out, so a real element would
/// report `clientWidth` 0 and swallow every `scrollLeft` write; the hook only
/// needs those two properties plus the wheel listener's registration.
function root(laneWidthPx = 1000): {
  ref: React.RefObject<HTMLDivElement | null>;
  el: {
    clientWidth: number;
    scrollLeft: number;
    /// The captured wheel listener — the only way to exercise the pointer path,
    /// since a real dispatch would still need a laid-out node underneath.
    wheel: ((e: WheelEvent) => void) | null;
  };
} {
  const el = {
    clientWidth: laneWidthPx + headerColumnPx(),
    scrollLeft: 0,
    wheel: null as ((e: WheelEvent) => void) | null,
    addEventListener: (_t: string, fn: (e: WheelEvent) => void) => {
      el.wheel = fn;
    },
    removeEventListener: () => {
      el.wheel = null;
    },
    // The gesture measures the cursor from the scrolling body's left edge; a
    // lane flush with the viewport keeps that arithmetic readable.
    getBoundingClientRect: () => ({ left: 0, top: 0 }) as DOMRect,
  };
  return { ref: { current: el as unknown as HTMLDivElement }, el };
}

/// A 60 s project: at the mocked-away default of 80 px/s that is a 4800 px
/// canvas, so the 1000 px lane is a small window onto it and the fit-to-project
/// zoom-out stop sits at 1000/60 px/s.
const LONG = { compositionId: "comp-root", tracks: [], durationUs: 60_000_000 };

/// The time showing at `anchorX` in the lane — the quantity a zoom must not
/// change.
const timeAtSec = (scrollLeft: number, anchorX: number, pxPerSec: number) =>
  (scrollLeft + anchorX) / pxPerSec;

describe("useTimelineView keyboard zoom", () => {
  afterEach(cleanup);

  it("doubles the zoom in and halves it out, holding the playhead where it sits", () => {
    const { ref, el } = root();
    el.scrollLeft = 1000;
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));

    // 15 s is 1200 px at 80 px/s — 200 px into the [1000, 2000) window.
    act(() => result.current.zoomBySteps(1, 15_000_000));

    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC * 2);
    expect(el.scrollLeft).toBe(2200);
    expect(timeAtSec(el.scrollLeft, 200, result.current.pxPerSec)).toBe(15);

    act(() => result.current.zoomBySteps(-1, 15_000_000));
    act(() => result.current.zoomBySteps(-1, 15_000_000));

    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC / 2);
    expect(timeAtSec(el.scrollLeft, 200, result.current.pxPerSec)).toBe(15);
  });

  // A zoom is a magnification, not a seek: the view must widen around what the
  // user is looking at, not jump back to a playhead they scrolled away from.
  it("holds the lane's centre when the playhead is off screen", () => {
    const { ref, el } = root();
    el.scrollLeft = 1000;
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));
    const centreSec = timeAtSec(1000, 500, DEFAULT_PX_PER_SEC);

    act(() => result.current.zoomBySteps(1, 0)); // playhead at t=0, far left of the window

    expect(el.scrollLeft).toBe(2500);
    expect(timeAtSec(el.scrollLeft, 500, result.current.pxPerSec)).toBe(centreSec);
  });

  it("stops at the fit-to-project zoom rather than past it", () => {
    const { ref, el } = root();
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));

    act(() => result.current.zoomBySteps(-1, 0)); // 40
    act(() => result.current.zoomBySteps(-1, 0)); // 20
    act(() => result.current.zoomBySteps(-1, 0)); // 1000/60, not 10
    expect(result.current.pxPerSec).toBeCloseTo(1000 / 60, 10);

    // Parked against the stop: the press changes nothing, and must not move the
    // view either.
    const parked = { pxPerSec: result.current.pxPerSec, scrollLeft: el.scrollLeft };
    act(() => result.current.zoomBySteps(-1, 0));
    expect(result.current.pxPerSec).toBe(parked.pxPerSec);
    expect(el.scrollLeft).toBe(parked.scrollLeft);
  });

  // The invariant the anchoring exists for: an on-screen playhead is still
  // on-screen afterwards, at every rung of the ladder and from either end of
  // the lane. Without it, zooming in at 25× would fling the marker off the edge.
  it("keeps an on-screen playhead on screen across the whole range", () => {
    for (const anchorX of [0, 1, 500, 999, 1000]) {
      const { ref, el } = root();
      el.scrollLeft = 1000;
      const { result, unmount } = renderHook(() =>
        useTimelineView({ rootRef: ref, ...LONG }),
      );
      const tUs = ((1000 + anchorX) / DEFAULT_PX_PER_SEC) * 1_000_000;

      for (let i = 0; i < 5; i++) {
        act(() => result.current.zoomBySteps(1, tUs));
        const x = (tUs / 1_000_000) * result.current.pxPerSec - el.scrollLeft;
        expect(x, `anchorX ${anchorX}, step ${i + 1}`).toBeGreaterThanOrEqual(0);
        expect(x, `anchorX ${anchorX}, step ${i + 1}`).toBeLessThanOrEqual(1000);
      }
      unmount();
    }
  });
});

describe("useTimelineView wheel zoom", () => {
  afterEach(cleanup);

  /// One notch of the wheel over the middle of the lane, with whatever modifier
  /// the case is about. Negative deltaY is "away from the user" = zoom in.
  function notch(over: Partial<WheelEvent>) {
    const preventDefault = vi.fn();
    const event = {
      deltaY: -100,
      deltaMode: 0,
      clientX: headerColumnPx() + 500,
      ctrlKey: false,
      altKey: false,
      preventDefault,
      ...over,
    } as unknown as WheelEvent;
    return { event, preventDefault };
  }

  // Ctrl is the web's zoom modifier and Resolve's; Alt is Premiere's. Both are
  // live, because the muscle memory a user arrives with is whichever NLE their
  // hands came from.
  it.each([["ctrlKey"], ["altKey"]])("zooms under %s", (mod) => {
    const { ref, el } = root();
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));
    const { event, preventDefault } = notch({ [mod]: true });

    act(() => el.wheel?.(event));

    expect(result.current.pxPerSec).toBeGreaterThan(DEFAULT_PX_PER_SEC);
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // A Ctrl notch takes the rule the preview shares; Alt keeps the wheel's own.
  it("steps a Ctrl notch by the shared cap and an Alt notch by the wheel's rate", () => {
    const ctrl = root();
    const underCtrl = renderHook(() => useTimelineView({ rootRef: ctrl.ref, ...LONG }));
    act(() => ctrl.el.wheel?.(notch({ ctrlKey: true }).event));
    expect(underCtrl.result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC * CTRL_WHEEL_MAX_STEP_RATIO);

    const alt = root();
    const underAlt = renderHook(() => useTimelineView({ rootRef: alt.ref, ...LONG }));
    act(() => alt.el.wheel?.(notch({ altKey: true }).event));
    expect(underAlt.result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC * Math.exp(0.1));
  });

  // A trackpad sends several frames between two renders. Each starts from the
  // scale the one before asked for, and the view re-anchors once, from the
  // offset and the cursor of the first.
  it("compounds two events that land between renders", () => {
    const { ref, el } = root();
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));
    el.scrollLeft = 2000;

    act(() => {
      el.wheel?.(notch({ ctrlKey: true }).event);
      el.wheel?.(notch({ ctrlKey: true, clientX: headerColumnPx() + 900 }).event);
    });

    const ratio = CTRL_WHEEL_MAX_STEP_RATIO * CTRL_WHEEL_MAX_STEP_RATIO;
    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC * ratio);
    // The content under the first cursor (500 px into the lane) stays there.
    expect(el.scrollLeft).toBeCloseTo((2000 + 500) * ratio - 500);
  });

  // In and back out before a render: the scale on screen is the scale asked
  // for, nothing renders, and nothing is left to re-anchor a later gesture
  // from this one's offset.
  it("leaves no re-anchor record after a burst that nets to the rendered scale", () => {
    const { ref, el } = root();
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));
    el.scrollLeft = 2000;

    act(() => {
      el.wheel?.(notch({ ctrlKey: true }).event);
      el.wheel?.(notch({ ctrlKey: true, deltaY: 100 }).event);
    });
    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC);
    expect(el.scrollLeft).toBe(2000);

    // The user scrolls, then zooms about another point: the view re-anchors
    // from where it stands now.
    el.scrollLeft = 6000;
    act(() => el.wheel?.(notch({ ctrlKey: true, clientX: headerColumnPx() + 100 }).event));
    expect(el.scrollLeft).toBeCloseTo((6000 + 100) * CTRL_WHEEL_MAX_STEP_RATIO - 100);
  });

  // The bare wheel and Shift belong to the scroll gesture
  // (`hooks/useWheelScroll.ts`). Precedence between the two listeners on this
  // node is decided by the modifier, never by which effect registered first —
  // so this handler must not even claim the event.
  it.each([
    ["an unmodified", {}],
    ["a Shift", { shiftKey: true }],
  ] as const)("leaves %s wheel to the scroll gesture", (_name, modifier) => {
    const { ref, el } = root();
    const { result } = renderHook(() => useTimelineView({ rootRef: ref, ...LONG }));
    const { event, preventDefault } = notch(modifier);

    act(() => el.wheel?.(event));

    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});

/// One Panel reads one tab's entry and no more — several timeline Panels stand
/// open over one `view.json` (ADR 0053).
describe("useTimelineView restore", () => {
  afterEach(cleanup);

  const stored = (tabs: ViewState["composition_tabs"]): void => {
    ipcMocks.viewStateGet.mockResolvedValue({ ...viewStateDefaults(), composition_tabs: tabs });
  };

  /// Mount and let the read land.
  async function mounted(compositionId: string | null) {
    const { ref, el } = root();
    const rendered = renderHook(() =>
      useTimelineView({ ...LONG, compositionId, rootRef: ref }),
    );
    await act(async () => {});
    return { ...rendered, el };
  }

  it("opens at its OWN tab's zoom and scroll", async () => {
    stored([
      { composition_id: "comp-root", anchor_layer_id: null, px_per_sec: 320, scroll_left_px: 4000 },
      { composition_id: "comp-g1", anchor_layer_id: "ref-g1", px_per_sec: 160, scroll_left_px: 500 },
    ]);

    const { result, el } = await mounted("comp-g1");

    expect(result.current.pxPerSec).toBe(160);
    expect(el.scrollLeft).toBe(500);
  });

  // A project whose `view.json` predates the tab list has no entry for any
  // composition: the timeline must open at the default rather than at
  // `undefined`, which is a blank screen.
  it("opens at the default when the document remembers nothing about it", async () => {
    stored([]);

    const { result, el } = await mounted("comp-root");

    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC);
    expect(el.scrollLeft).toBe(0);
  });

  it("remembers nothing for the unbound row the Dock builds before a root is named", async () => {
    stored([
      { composition_id: "comp-root", anchor_layer_id: null, px_per_sec: 320, scroll_left_px: 4000 },
    ]);

    const { result, el } = await mounted(null);

    expect(result.current.pxPerSec).toBe(DEFAULT_PX_PER_SEC);
    expect(el.scrollLeft).toBe(0);
  });
});
