import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_IMAGE_DURATION_US,
  FALLBACK_MEDIA_DURATION_US,
  MIN_IMAGE_DURATION_US,
} from "../../shared/tuning";
import type { LayerSummary, MediaSummary, TrackSummary } from "../ipc";
import { snapFrameRound } from "../frames";
import { isMac } from "../platform";
import { useCompositionAnchorStore } from "../state/compositionAnchorStore";
import {
  MEDIA_DRAG_CURSOR_OFFSET_PX,
  compositionDragPayload,
  mediaDragPayload,
  mediaDropInvalid,
  mediaDropSnapAt,
  mediaPlacementDurationUs,
  parseMediaDrag,
  planMediaDrop,
  useMediaDragStore,
} from "./mediaDrag";

const staticNum = (value: number) => ({ mode: "Static" as const, value });

afterEach(() => useMediaDragStore.getState().end());

function media(overrides: Partial<MediaSummary> = {}): MediaSummary {
  return {
    id: "media-1",
    label: "Interview",
    path: "C:/media/interview.mp4",
    kind: "Video",
    duration_us: 3_000_000,
    width: 1920,
    height: 1080,
    size_bytes: 1024,
    available: true,
    decode_route: { route: "bypass" },
    codec: "h264",
    pix_fmt: "yuv420p",
    ...overrides,
  };
}

function visualLayer(
  id: string,
  tStartUs: number,
  tEndUs: number,
): LayerSummary {
  return {
    id,
    label: id,
    t_start_us: tStartUs,
    t_end_us: tEndUs,
    kind: "VideoClip",
    color_hint: "#5588aa",
    enabled: true,
    locked: false,
    params: {
      kind: "VideoClip",
      media_id: "media-existing",
      media_label: "existing.mp4",
      src_in_us: 0,
      src_out_us: tEndUs - tStartUs,
      x: staticNum(0),
      y: staticNum(0),
      scale_x: staticNum(1),
      scale_y: staticNum(1),
      scale_linked: true,
      rotation_deg: staticNum(0),
      anchor_x: { mode: "Static", value: 0.5 }, anchor_y: { mode: "Static", value: 0.5 },
      opacity: staticNum(1),
      speed: 1,
      flip_h: false,
      flip_v: false,
      fade_in_us: 0,
      fade_out_us: 0,
    },
    effects: [],
  };
}

function audioLayer(
  id: string,
  tStartUs: number,
  tEndUs: number,
): LayerSummary {
  return {
    id,
    label: id,
    t_start_us: tStartUs,
    t_end_us: tEndUs,
    kind: "Audio",
    color_hint: "#aa8855",
    enabled: true,
    locked: false,
    params: {
      kind: "Audio",
      media_id: "media-audio",
      media_label: "audio.wav",
      src_in_us: 0,
      src_out_us: tEndUs - tStartUs,
      gain_db: staticNum(0),
      pan: staticNum(0),
      fade_in_us: 0,
      fade_out_us: 0,
      mute: false,
      role: "music",
    },
    effects: [],
  };
}

function track(layers: LayerSummary[], locked = false): TrackSummary {
  return {
    id: "track-1",
    kind: "Video",
    label: "A roll",
    enabled: true,
    locked,
    muted: false,
    solo: false,
    role: "a-roll",
    transient: false,
    layers,
  };
}

describe("media drag placement", () => {
  it("uses source duration and the timeline defaults for missing durations", () => {
    expect(mediaPlacementDurationUs(media({ duration_us: 4_200_000 }))).toBe(
      4_200_000,
    );
    expect(mediaPlacementDurationUs(media({ duration_us: null }))).toBe(
      FALLBACK_MEDIA_DURATION_US,
    );
    expect(
      mediaPlacementDurationUs(
        media({ kind: "Image", duration_us: null }),
      ),
    ).toBe(DEFAULT_IMAGE_DURATION_US);
  });

  it("keeps an image's probed duration from the minimum up, and places a shorter one as a still", () => {
    const image = (durationUs: number) =>
      mediaPlacementDurationUs(media({ kind: "Image", duration_us: durationUs }));
    expect(image(MIN_IMAGE_DURATION_US)).toBe(MIN_IMAGE_DURATION_US);
    expect(image(MIN_IMAGE_DURATION_US - 1)).toBe(DEFAULT_IMAGE_DURATION_US);
  });

  it("places the pointer a fixed distance inside the ghost", () => {
    const payload = mediaDragPayload(media());
    const plan = planMediaDrop({
      compositionId: null,
      track: track([]),
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    });

    expect(plan.rawStartUs).toBe(1_000_000);
    expect(plan.tStartUs).toBe(1_000_000);
    expect(plan.tEndUs).toBe(4_000_000);
    expect(plan.validity).toBe("valid");
  });

  it("obeys the existing tail-snap setting for the ghost and final drop", () => {
    const payload = mediaDragPayload(media());
    const targetTrack = track([visualLayer("previous", 0, 2_000_000)]);
    const plan = planMediaDrop({
      compositionId: null,
      track: targetTrack,
      media: payload,
      // Raw start=1.9s. At 100px/s and strength=20px, the existing 2s
      // boundary is inside the 200ms snap radius. Before snapping this also
      // overlaps the previous clip, so collision must be evaluated afterward.
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 190,
      pxPerSec: 100,
      fpsNum: 30,
      fpsDen: 1,
      snap: {
        visibleTracks: [targetTrack],
        links: [],
        linkByLayerId: new Map(),
        currentTimeUs: 10_000_000,
        enabled: true,
        strengthPx: 20,
      },
    });

    expect(plan.rawStartUs).toBe(2_000_000);
    expect(plan.tStartUs).toBe(2_000_000);
    expect(plan.tEndUs).toBe(5_000_000);
    expect(plan.validity).toBe("valid");
    // The guide names the exact edge the drop snapped to.
    expect(plan.snapBoundaryUs).toBe(2_000_000);
  });

  it("keeps the unsnapped frame position when tail snap is disabled", () => {
    const payload = mediaDragPayload(media());
    const targetTrack = track([visualLayer("previous", 0, 2_000_000)]);
    const plan = planMediaDrop({
      compositionId: null,
      track: targetTrack,
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 210,
      pxPerSec: 100,
      fpsNum: 30,
      fpsDen: 1,
      snap: {
        visibleTracks: [targetTrack],
        links: [],
        linkByLayerId: new Map(),
        currentTimeUs: 10_000_000,
        enabled: false,
        strengthPx: 20,
      },
    });

    expect(plan.rawStartUs).toBe(2_100_000);
    expect(plan.tStartUs).toBe(2_100_000);
  });

  it("snaps the ghost tail as well as its head", () => {
    const payload = mediaDragPayload(media());
    const targetTrack = track([visualLayer("next", 5_000_000, 6_000_000)]);
    const plan = planMediaDrop({
      compositionId: null,
      track: targetTrack,
      media: payload,
      // Raw [1.9s,4.9s); its tail is within 100ms of the next clip's 5s edge.
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 190,
      pxPerSec: 100,
      fpsNum: 30,
      fpsDen: 1,
      snap: {
        visibleTracks: [targetTrack],
        links: [],
        linkByLayerId: new Map(),
        currentTimeUs: 10_000_000,
        enabled: true,
        strengthPx: 20,
      },
    });

    expect(plan.tStartUs).toBe(2_000_000);
    expect(plan.tEndUs).toBe(5_000_000);
    expect(plan.validity).toBe("valid");
  });

  it("reports same-class overlap as a collision but allows a shared AV row", () => {
    const payload = mediaDragPayload(media());
    const collision = planMediaDrop({
      compositionId: null,
      track: track([visualLayer("video", 0, 2_000_000)]),
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    });
    const shared = planMediaDrop({
      compositionId: null,
      track: track([audioLayer("audio", 0, 2_000_000)]),
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    });

    expect(collision.validity).toBe("collision");
    expect(collision.conflictingLayerIds).toEqual(["video"]);
    expect(shared.validity).toBe("valid");
    expect(shared.sharesLane).toBe(true);
  });

  it("treats touching half-open intervals as valid and reports locked tracks", () => {
    const payload = mediaDragPayload(media());
    const adjacent = planMediaDrop({
      compositionId: null,
      track: track([visualLayer("video", 0, 1_000_000)]),
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    });
    const locked = planMediaDrop({
      compositionId: null,
      track: track([], true),
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    });

    expect(adjacent.validity).toBe("valid");
    expect(locked.validity).toBe("locked");
  });

  it("answers spawn for the drop strip with the same span a lane would get", () => {
    const payload = mediaDragPayload(media());
    const occupied = track([visualLayer("video", 0, 10_000_000)]);
    const args = {
      compositionId: null,
      media: payload,
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    };
    const onLane = planMediaDrop({ ...args, track: occupied });
    const onStrip = planMediaDrop({ ...args, track: null });

    // The span is a property of the pointer and the source, not of the
    // destination — only the answer about the destination differs.
    expect(onStrip.tStartUs).toBe(onLane.tStartUs);
    expect(onStrip.tEndUs).toBe(onLane.tEndUs);
    expect(onLane.validity).toBe("collision");
    expect(onStrip.validity).toBe("spawn");
    expect(onStrip.conflictingLayerIds).toEqual([]);
  });

  it("takes only the drop time for a subtitle document, whatever it is released over", () => {
    const args = {
      compositionId: null,
      media: mediaDragPayload(media({ kind: "Subtitle", duration_us: 60_000_000 })),
      pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
      pxPerSec: 80,
      fpsNum: 30,
      fpsDen: 1,
    };
    // Its cues pack onto the caption tracks, so an occupied lane, a locked lane
    // and the strip all accept it, and none of them is where it lands.
    for (const target of [track([visualLayer("video", 0, 10_000_000)]), track([], true), null]) {
      const plan = planMediaDrop({ ...args, track: target });
      expect(plan.validity).toBe("valid");
      expect(plan.tStartUs).toBe(1_000_000);
      expect(plan.tEndUs).toBe(plan.tStartUs);
    }
  });
});

describe("media drag target ownership", () => {
  it("ignores a stale leave after another track has claimed focus", () => {
    const drag = useMediaDragStore.getState();
    drag.begin(mediaDragPayload(media()));
    drag.claimDropTarget({
      compositionId: null, trackId: "a-roll", absorptionTarget: null, snapBoundaryUs: null,
    });
    drag.claimDropTarget({
      compositionId: null, trackId: "b-roll", absorptionTarget: null, snapBoundaryUs: null,
    });

    drag.releaseDropTarget(null, "a-roll");
    expect(useMediaDragStore.getState().dropTarget?.trackId).toBe("b-roll");

    drag.releaseDropTarget(null, "b-roll");
    expect(useMediaDragStore.getState().dropTarget).toBeNull();
  });

  it("moves the custom preview and clears its absorption target on leave", () => {
    const drag = useMediaDragStore.getState();
    drag.begin(mediaDragPayload(media()), {
      clientX: 100,
      clientY: 80,
      width: 180,
      height: 120,
      pointerOffsetX: 20,
      pointerOffsetY: 30,
    });

    drag.moveVisual(140, 110);
    drag.claimDropTarget({
      compositionId: null,
      trackId: "a-roll",
      absorptionTarget: { left: 120, top: 200, width: 36, height: 20 },
      snapBoundaryUs: null,
    });

    expect(useMediaDragStore.getState()).toMatchObject({
      visual: { clientX: 140, clientY: 110 },
      dropTarget: {
        trackId: "a-roll",
        absorptionTarget: { left: 120, top: 200, width: 36, height: 20 },
      },
    });

    drag.releaseDropTarget(null, "a-roll");
    expect(useMediaDragStore.getState().dropTarget).toBeNull();
  });
});

// The drag from the media pool's Groups section. Its one extra refusal is
// structural rather than geometric, so it is decided before any lane is asked.
describe("composition drag placement", () => {
  const GROUP = { id: "comp-group", duration_us: 4_000_000 };
  const ROOT = "comp-root";
  const args = {
    /// The Panel the drag is over — the root unless a test names another, so a
    /// Group is placeable by default.
    compositionId: ROOT,
    pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
    pxPerSec: 80,
    fpsNum: 30,
    fpsDen: 1,
  };

  afterEach(() =>
    useCompositionAnchorStore.setState({
      projectId: "p",
      anchors: new Map([["comp-root", []]]),
      focusedId: "comp-root",
      orphanPlayheads: new Map(),
    }),
  );

  it("spans the composition's own duration, on the visual lane", () => {
    const plan = planMediaDrop({
      ...args,
      track: track([]),
      media: compositionDragPayload(GROUP, "Group 1"),
    });
    expect(plan.validity).toBe("valid");
    expect(plan.tEndUs - plan.tStartUs).toBe(GROUP.duration_us);
    // A Group clip composites, so it collides with a visual clip and shares a
    // lane with audio — exactly what a video drop does.
    expect(plan.overlapClass).toBe("visual");
  });

  it("refuses the composition whose own timeline the drop is over", () => {
    useCompositionAnchorStore.setState({
      anchors: new Map([
        [GROUP.id, [{ layerId: "layer-group", compositionId: GROUP.id }]],
      ]),
    });
    const plan = planMediaDrop({
      ...args,
      compositionId: GROUP.id,
      track: track([]),
      media: compositionDragPayload(GROUP, "Group 1"),
    });
    expect(plan.validity).toBe("cycle");
    expect(mediaDropInvalid(plan.validity)).toBe(true);
    // No lane is named, because no lane could have made it droppable.
    expect(plan.conflictingLayerIds).toEqual([]);
  });

  it("refuses an ANCESTOR of the receiving composition, on a lane and on the strip alike", () => {
    // The Panel under the drag is two deep: root › outer › inner. Placing
    // `outer` there would make it contain itself through `inner`.
    const outer = { id: "comp-outer", duration_us: 2_000_000 };
    useCompositionAnchorStore.setState({
      anchors: new Map([
        [
          "comp-inner",
          [
            { layerId: "layer-outer", compositionId: outer.id },
            { layerId: "layer-inner", compositionId: "comp-inner" },
          ],
        ],
      ]),
    });
    const inner = { ...args, compositionId: "comp-inner" };
    const payload = compositionDragPayload(outer, "Group 1");
    expect(planMediaDrop({ ...inner, track: track([]), media: payload }).validity).toBe("cycle");
    // The strip spawns a lane, and a fresh lane does not break the loop either.
    expect(planMediaDrop({ ...inner, track: null, media: payload }).validity).toBe("cycle");
    // A DESCENDANT is fine: nesting deeper closes no loop.
    const other = { id: "comp-other", duration_us: 2_000_000 };
    expect(
      planMediaDrop({ ...inner, track: track([]), media: compositionDragPayload(other, "Group 2") })
        .validity,
    ).toBe("valid");
  });

  it("asks the Panel the drop is over, not the one holding the keyboard", () => {
    // The keyboard is inside the Group; the pointer is over the root's
    // timeline, where placing that Group closes no loop at all.
    useCompositionAnchorStore.setState({
      anchors: new Map([
        [ROOT, []],
        [GROUP.id, [{ layerId: "layer-group", compositionId: GROUP.id }]],
      ]),
      focusedId: GROUP.id,
    });
    expect(
      planMediaDrop({
        ...args,
        compositionId: ROOT,
        track: track([]),
        media: compositionDragPayload(GROUP, "Group 1"),
      }).validity,
    ).toBe("valid");
  });

  it("round-trips through the dataTransfer payload both sources use", () => {
    const payload = compositionDragPayload(GROUP, "Intro");
    const raw = JSON.stringify(payload);
    const parsed = parseMediaDrag({
      dataTransfer: { getData: () => raw },
    } as unknown as React.DragEvent);
    expect(parsed).toEqual(payload);
    const mediaParsed = parseMediaDrag({
      dataTransfer: { getData: () => JSON.stringify(mediaDragPayload(media())) },
    } as unknown as React.DragEvent);
    expect(mediaParsed).toMatchObject({ source: "media", mediaId: "media-1" });
  });
});

describe("media drop snap guide and Mod override", () => {
  it("Mod held on the event suspends magnetic snapping and keeps the frame grid", () => {
    const target = track([visualLayer("previous", 0, 2_000_000)]);
    const setup = {
      visibleTracks: [target], links: [],
      linkByLayerId: new Map<string, string>(),
      enabled: true, strengthPx: 20,
    };
    const planWith = (e: { ctrlKey: boolean; metaKey: boolean }) =>
      planMediaDrop({
        compositionId: null, track: target, media: mediaDragPayload(media()),
        // The pointer puts the start at 1.9 s, inside the 200 ms radius of
        // the clip edge at 2 s.
        pointerXPx: MEDIA_DRAG_CURSOR_OFFSET_PX + 190,
        pxPerSec: 100, fpsNum: 30, fpsDen: 1,
        snap: mediaDropSnapAt(setup, null, e),
      });
    expect(planWith({ ctrlKey: false, metaKey: false }).tStartUs).toBe(2_000_000);
    const bypass = planWith({ ctrlKey: !isMac, metaKey: isMac });
    expect(bypass.snapBoundaryUs).toBeNull();
    expect(bypass.tStartUs).toBe(1_900_000);
    expect(bypass.tStartUs).toBe(snapFrameRound(bypass.tStartUs, 30, 1));
  });
});
