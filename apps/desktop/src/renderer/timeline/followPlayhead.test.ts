import { describe, expect, it } from "vitest";
import {
  followPageScrollLeft,
  heldScrollLeft,
  type FollowViewport,
} from "./followPlayhead";

/// A 1000 px viewport over a 10 000 px canvas — lead works out to 80 px
/// (8 % of the viewport), edge pad to 12 px.
function view(over: Partial<FollowViewport> = {}): FollowViewport {
  return {
    playheadPx: 500,
    scrollLeftPx: 0,
    viewportPx: 1000,
    maxScrollLeftPx: 9000,
    backwardPx: 0,
    ...over,
  };
}

describe("followPageScrollLeft", () => {
  it("holds the view while the playhead is inside it", () => {
    expect(followPageScrollLeft(view({ playheadPx: 500 }))).toBeNull();
    expect(followPageScrollLeft(view({ playheadPx: 12 }))).toBeNull();
    expect(followPageScrollLeft(view({ playheadPx: 987 }))).toBeNull();
  });

  it("pages forward when the playhead reaches the right edge, landing it on the lead", () => {
    // 989 is the first px past the trailing pad band.
    expect(followPageScrollLeft(view({ playheadPx: 988 }))).toBeNull();
    expect(followPageScrollLeft(view({ playheadPx: 989 }))).toBe(909);
    expect(followPageScrollLeft(view({ playheadPx: 1200 }))).toBe(1120);
  });

  it("pages a full screen backward, landing the playhead near the right edge", () => {
    // Stepping back off the left edge of the [2000, 3000) window.
    const next = followPageScrollLeft(
      view({ playheadPx: 1995, scrollLeftPx: 2000, backwardPx: 30 }),
    );
    expect(next).toBe(1075);
    // Room to keep stepping back without re-paging on the next press.
    expect(1995 - next!).toBe(920);
  });

  // Playback resuming behind a view the user scrolled ahead: it is about to
  // run forward, so the screen it needs is the one after it.
  it("lands a forward-moving playhead on the lead, whichever edge it left by", () => {
    expect(
      followPageScrollLeft(view({ playheadPx: 1995, scrollLeftPx: 2000 })),
    ).toBe(1915);
  });

  it("lands a step back near the right edge, whichever edge it left by", () => {
    expect(
      followPageScrollLeft(view({ playheadPx: 5000, scrollLeftPx: 0, backwardPx: 300 })),
    ).toBe(4080);
  });

  // A jump back of a screen or more is a relocation, not a step the user is
  // about to repeat: they read and play forward from where it lands.
  it("lands a jump back of a screen or more on the lead", () => {
    expect(
      followPageScrollLeft(view({ playheadPx: 1000, scrollLeftPx: 5000, backwardPx: 4500 })),
    ).toBe(920);
    expect(
      followPageScrollLeft(view({ playheadPx: 1000, scrollLeftPx: 5000, backwardPx: 1000 })),
    ).toBe(920);
  });

  it("clamps to the scroll range instead of overshooting either end", () => {
    expect(
      followPageScrollLeft(view({ playheadPx: 20, scrollLeftPx: 500 })),
    ).toBe(0);
    expect(
      followPageScrollLeft(
        view({ playheadPx: 9995, scrollLeftPx: 8000, maxScrollLeftPx: 9000 }),
      ),
    ).toBe(9000);
  });

  // Parked against an end stop with the playhead in the pad band: the branch
  // fires every frame, and returning the current offset would make every one of
  // them a scroll write.
  it("returns null when the clamped target is where the view already sits", () => {
    expect(
      followPageScrollLeft(
        view({ playheadPx: 9995, scrollLeftPx: 9000, maxScrollLeftPx: 9000 }),
      ),
    ).toBeNull();
    expect(
      followPageScrollLeft(view({ playheadPx: 0, scrollLeftPx: 0 })),
    ).toBeNull();
  });

  it("does nothing when the whole timeline already fits", () => {
    expect(
      followPageScrollLeft(
        view({ playheadPx: 995, scrollLeftPx: 0, maxScrollLeftPx: 0 }),
      ),
    ).toBeNull();
  });

  it("does nothing before the viewport has been measured", () => {
    expect(
      followPageScrollLeft(view({ viewportPx: 0, playheadPx: 5000 })),
    ).toBeNull();
  });

  // A viewport narrower than 2× the pad would otherwise produce a lead past the
  // midpoint, i.e. a backward page that lands left of where it started.
  it("keeps the lead inside a viewport too narrow for the ratio", () => {
    const next = followPageScrollLeft(
      view({ playheadPx: 400, scrollLeftPx: 400, viewportPx: 20, backwardPx: 5 }),
    );
    expect(next).toBe(390);
  });
});

/// A 1000 px viewport; the edit moved the playhead 300 px toward earlier time.
describe("heldScrollLeft", () => {
  it("moves the view by the playhead's shift", () => {
    expect(
      heldScrollLeft({ scrollLeftPx: 5000, viewportPx: 1000, playheadPx: 5400, shiftPx: -300 }),
    ).toBe(4700);
  });

  it("stops at the timeline's start when the view is nearer to it than the shift", () => {
    expect(
      heldScrollLeft({ scrollLeftPx: 120, viewportPx: 1000, playheadPx: 600, shiftPx: -300 }),
    ).toBe(0);
    expect(
      heldScrollLeft({ scrollLeftPx: 0, viewportPx: 1000, playheadPx: 600, shiftPx: -300 }),
    ).toBeNull();
  });

  it("leaves a view lying wholly before the playhead where it is", () => {
    expect(
      heldScrollLeft({ scrollLeftPx: 5000, viewportPx: 1000, playheadPx: 6001, shiftPx: -300 }),
    ).toBeNull();
  });
});
