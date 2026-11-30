// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { AnimTrack, LayerSummary, MarkerSummary, TrackSummary } from "../../ipc";
import { useAppSettingsStore } from "../../settings/appSettingsStore";
import { useProjectStore } from "../../state/projectStore";
import { summaryFixture } from "../../testing/summaryFixture";
import { markerDragSnap, useMarkerDrag, type MarkerDragContext } from "./useMarkerDrag";

const staticNum = (value: number): AnimTrack<number> => ({
  mode: "Static",
  value,
});

/// A clip at `[1 s, 3 s)` — the anchoring clip of every anchored case below, and
/// a pair of snap targets (1 s and 3 s) for the free ones.
const CLIP: LayerSummary = {
  id: "clip-1",
  label: null,
  t_start_us: 1_000_000,
  t_end_us: 3_000_000,
  kind: "VideoClip",
  color_hint: "#5588aa",
  enabled: true,
  locked: false,
  effects: [],
  params: {
    kind: "VideoClip",
    media_id: "media-1",
    media_label: "clip.mov",
    src_in_us: 2_000_000,
    src_out_us: 4_000_000,
    x: staticNum(0),
    y: staticNum(0),
    scale_x: staticNum(1),
    scale_y: staticNum(1),
    scale_linked: true,
    rotation_deg: staticNum(0),
    anchor_x: staticNum(0.5),
    anchor_y: staticNum(0.5),
    opacity: staticNum(1),
    speed: 1,
    flip_h: false,
    flip_v: false,
    fade_in_us: 0,
    fade_out_us: 0,
  },
};

const TRACK: TrackSummary = {
  id: "track-1",
  kind: "Video",
  label: null,
  enabled: true,
  locked: false,
  muted: false,
  solo: false,
  role: null,
  transient: true,
  layers: [CLIP],
};

/// 2000 px/s at 30 fps: one frame is 66.7 px, so a snap strength of 12 px is a
/// fraction of a frame and cannot be confused with the grid's own rounding.
function context(over: Partial<MarkerDragContext> = {}): MarkerDragContext {
  return {
    markerId: "marker-1",
    originalTUs: 2_000_000,
    originalEndTUs: null,
    anchored: false,
    startClientX: 0,
    pxPerSec: 2000,
    fpsNum: 30,
    fpsDen: 1,
    bounds: { minUs: 0, maxUs: null },
    snap: {
      visibleTracks: [TRACK],
      links: [],
      linkByLayerId: new Map(),
      enabled: false,
      strengthPx: 12,
      ...(over.snap ?? {}),
    },
    ...over,
  };
}

/// The same drag zoomed out to 100 px/s, where the 12 px snap strength spans
/// more than a frame and the snap has something to say.
const zoomedOut = (snapping: boolean): MarkerDragContext => {
  const base = context({ pxPerSec: 100 });
  return { ...base, snap: { ...base.snap, enabled: snapping } };
};

/// The playhead is a snap target too; parked far from every case that is not
/// about it.
const PLAYHEAD_US = 90_000_000;

describe("markerDragSnap", () => {
  it("lands every preview on the composition frame grid", () => {
    // Half a frame of travel is still a whole frame of movement, because a
    // preview sitting between frames is a landing the commit cannot make.
    const ctx = context();
    expect(markerDragSnap(ctx, 20_000, PLAYHEAD_US).timeUs).toBe(2_033_333);
    expect(markerDragSnap(ctx, 10_000, PLAYHEAD_US).timeUs).toBe(2_000_000);
  });

  it("stops an anchored marker at its clip's edges instead of running past them", () => {
    const ctx = context({ anchored: true, bounds: { minUs: 1_000_000, maxUs: 2_966_667 } });
    expect(markerDragSnap(ctx, 9_000_000, PLAYHEAD_US).timeUs).toBe(2_966_667);
    expect(markerDragSnap(ctx, -9_000_000, PLAYHEAD_US).timeUs).toBe(1_000_000);
  });

  it("never lets a free marker cross zero", () => {
    expect(markerDragSnap(context(), -9_000_000, PLAYHEAD_US).timeUs).toBe(0);
  });

  // Clip edges and the playhead, which is what Premiere and Resolve snap a
  // marker to. No flag of the marker lane's own: the preference the clip drag
  // and the blade already obey is the one that governs here.
  //
  // At 100 px/s a frame is 6.7 px, so the 12 px strength reaches past one — the
  // only zoom band where snapping does anything a marker's own frame grid does
  // not already do.
  it("snaps a free marker to a clip edge within the strength, and not without it", () => {
    expect(markerDragSnap(zoomedOut(true), 900_000, PLAYHEAD_US).timeUs).toBe(3_000_000);
    expect(markerDragSnap(zoomedOut(false), 900_000, PLAYHEAD_US).timeUs).toBe(2_900_000);
  });

  it("snaps to the playhead", () => {
    expect(markerDragSnap(zoomedOut(true), 1_400_000, 3_500_000).timeUs).toBe(3_500_000);
    expect(markerDragSnap(zoomedOut(false), 1_400_000, 3_500_000).timeUs).toBe(3_400_000);
  });

  // A boundary the marker may not land on is not offered at all. Offering it and
  // clamping afterwards would pull the glyph off its own clip and then drag it
  // back, which reads as the snap fighting the pointer.
  it("offers no snap target the marker may not land on", () => {
    const ctx = {
      ...zoomedOut(true),
      anchored: true,
      bounds: { minUs: 1_000_000, maxUs: 2_966_667 },
    };
    // The clip's END boundary is inside the strength and outside the span, so
    // the drag keeps the frame the pointer is on — and does NOT arrive at the
    // upper bound, which is where the clamp would have parked a snapped-past-it
    // preview.
    expect(markerDragSnap(ctx, 900_000, PLAYHEAD_US).timeUs).toBe(2_900_000);
  });
});

describe("useMarkerDrag", () => {
  afterEach(() => {
    cleanup();
    useProjectStore.getState().apply(null);
  });

  /// A point marker at 2 s anchored to CLIP, so its drag is clamped to
  /// [1 s, 2 966 667 µs] — the last frame start inside the clip at 30 fps.
  const anchoredMarker: MarkerSummary = {
    id: "marker-1",
    t_us: 2_000_000,
    end_t_us: null,
    label: "",
    note: "",
    color_hint: "#ff8800",
    anchor_layer: CLIP.id,
    anchor_src_us: 3_000_000,
    hibernating: false,
  };

  const pointerAt = (clientX: number) =>
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX }));
    });

  // Measured from the press, never accumulated per move: after a clamp has held
  // the glyph still, the pointer coming back has to bring it straight back with
  // it rather than resuming from where it was pinned.
  it("reads the pointer's total travel, so a return trip lands where it started", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    useProjectStore
      .getState()
      .apply(summaryFixture({ root: { tracks: [TRACK], markers: [anchoredMarker] } }));
    const { result } = renderHook(() =>
      useMarkerDrag({ compositionId: null, pxPerSec: 2000 }),
    );

    act(() =>
      result.current.beginMarkerDrag(anchoredMarker.id)({
        button: 0,
        clientX: 0,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        stopPropagation: () => {},
        preventDefault: () => {},
      } as unknown as React.PointerEvent),
    );
    expect(result.current.preview?.tUs).toBe(2_000_000);

    // 5 s of travel at 2000 px/s runs far past the clip's end: the clamp holds.
    pointerAt(10_000);
    expect(result.current.preview?.tUs).toBe(2_966_667);

    // Back over the press point: the glyph is back where it started, not 5 s
    // behind the place it was pinned.
    pointerAt(0);
    expect(result.current.preview?.tUs).toBe(2_000_000);
  });
});

describe("marker magnetic guide and Mod suspension", () => {
  it("snaps to a clip edge with a guide, but Mod returns a frame-grid position", () => {
    const ctx = zoomedOut(true);
    expect(markerDragSnap(ctx, 900_000, PLAYHEAD_US)).toEqual({
      timeUs: 3_000_000, boundaryUs: 3_000_000,
    });
    expect(markerDragSnap(ctx, 900_000, PLAYHEAD_US, true)).toEqual({
      timeUs: 2_900_000, boundaryUs: null,
    });
    expect(markerDragSnap(ctx, 900_000, PLAYHEAD_US)).toEqual({
      timeUs: 3_000_000, boundaryUs: 3_000_000,
    });
  });
});
