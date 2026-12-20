import { describe, expect, it } from "vitest";
import {
  trackHeightPx,
  minTrackHeightPx,
  clamp,
  clipDetail,
  computeTimelineExtent,
  computeLayerSlices,
  formatRulerLabel,
  linkHue,
  indexLinks,
  indexLinkTabs,
  keyframeAbsoluteX,
  keyframeHitTest,
  keyframeXWithinClip,
  layerOverlapClass,
  layerSliceRect,
  playheadFrameShadowPx,
  sourceWindowTail,
  timeMarkLeftPx,
  timeMarkBoxPx,
  timeMarkGlyphLeftPx,
  timeRangeBoxPx,
  timeRangeEdgesPx,
  trackHeaderControls,
  trackIdAtClientY,
  trackKeyframeProperties,
  visualOrderedTracks,
  MIN_TIMELINE_END_PADDING_PX,
  MIN_TIMELINE_SECONDS,
  TIMELINE_END_PADDING_VIEWPORT_RATIO,
} from "./geometry";
import type { LayerSummary, TrackSummary } from "../ipc";
import { UI_METRICS } from "../settings/uiMetrics";

function layer(partial: Partial<LayerSummary>): LayerSummary {
  return {
    id: "L",
    kind: "VideoClip",
    label: null,
    t_start_us: 0,
    t_end_us: 1_000_000,
    enabled: true,
    locked: false,
    color_hint: "#888",
    params: { kind: "VideoClip" } as LayerSummary["params"],
    effects: [],
    ...partial,
  };
}

function track(partial: Partial<TrackSummary>): TrackSummary {
  return {
    id: "T",
    kind: "Video",
    label: null,
    enabled: true,
    locked: false,
    muted: false,
    solo: false,
    role: null,
    transient: false,
    layers: [],
    ...partial,
  };
}

describe("Time marks on device pixels", () => {
  // 100 %, the fractional Windows scales, and 2x.
  const DPRS = [1, 1.1, 1.25, 1.5, 1.75, 2];
  const PX_PER_SEC = 160 / 3; // a zoom where frames fall between pixels
  const TIMES = [0, 33_367, 1_000_000, 1_234_567, 2_500_000, 7_777_777];
  const onDevice = (cssPx: number, dpr: number) => Math.abs(cssPx * dpr - Math.round(cssPx * dpr)) < 1e-6;

  it("puts every mark on whole device pixels, the same weight at any time, within half a device pixel of its time", () => {
    for (const dpr of DPRS) {
      const widths = new Set<number>();
      for (const t of TIMES) {
        const box = timeMarkBoxPx(t, PX_PER_SEC, dpr);
        expect(onDevice(box.left, dpr) && onDevice(box.width, dpr), `dpr ${dpr} t ${t}`).toBe(true);
        expect(Math.abs(box.left - timeMarkLeftPx(t, PX_PER_SEC))).toBeLessThanOrEqual(0.5 / dpr + 1e-9);
        widths.add(Math.round(box.width * dpr));
      }
      expect(widths.size, `dpr ${dpr}`).toBe(1);
    }
  });

  it("spans a range from its earlier mark to the far side of its later mark, whichever end comes first", () => {
    for (const dpr of DPRS) {
      const lo = timeMarkBoxPx(1_000_000, PX_PER_SEC, dpr);
      const hi = timeMarkBoxPx(2_500_000, PX_PER_SEC, dpr);
      const want = { left: lo.left, width: hi.left + hi.width - lo.left };
      expect(timeRangeBoxPx(1_000_000, 2_500_000, PX_PER_SEC, dpr)).toEqual(want);
      expect(timeRangeBoxPx(2_500_000, 1_000_000, PX_PER_SEC, dpr)).toEqual(want);
    }
  });

  it("draws each end of a range on the outer side of its box, following the end through a backward drag", () => {
    for (const dpr of DPRS) {
      const box = timeRangeBoxPx(1_000_000, 2_500_000, PX_PER_SEC, dpr);
      const fwd = timeRangeEdgesPx(1_000_000, 2_500_000, PX_PER_SEC, dpr);
      const back = timeRangeEdgesPx(2_500_000, 1_000_000, PX_PER_SEC, dpr);
      expect(fwd.from.left).toBeCloseTo(box.left, 9);
      expect(fwd.to.left + fwd.to.width).toBeCloseTo(box.left + box.width, 9);
      expect(back).toEqual({ from: fwd.to, to: fwd.from });
      for (const e of [fwd.from, fwd.to]) expect(onDevice(e.left, dpr) && onDevice(e.width, dpr) && e.width > 0).toBe(true);
    }
  });

  it("centres a glyph on its mark's box, so on the frame that begins at its time, the film's start included", () => {
    const glyph = 8;
    for (const dpr of DPRS) {
      for (const t of TIMES) {
        const box = timeMarkBoxPx(t, PX_PER_SEC, dpr);
        expect(timeMarkGlyphLeftPx(t, PX_PER_SEC, dpr, glyph) + glyph / 2, `dpr ${dpr} t ${t}`).toBeCloseTo(box.left + box.width / 2, 9);
      }
    }
  });

  it("lays the two ends of a one-time range side by side as exactly one mark", () => {
    for (const dpr of DPRS) {
      const t = 1_234_567;
      const mark = timeMarkBoxPx(t, PX_PER_SEC, dpr);
      const { from, to } = timeRangeEdgesPx(t, t, PX_PER_SEC, dpr);
      expect(from.left).toBeCloseTo(mark.left, 9);
      expect(to.left).toBeCloseTo(from.left + from.width, 9);
      expect(from.width + to.width).toBeCloseTo(mark.width, 9);
    }
  });
});

describe("clamp", () => {
  it("clamps to bounds", () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
  });
});

describe("computeTimelineExtent", () => {
  it("gives a new project a longer ruler plus minimum edit padding", () => {
    const pxPerSec = 80;
    const widthPx = MIN_TIMELINE_SECONDS * pxPerSec + MIN_TIMELINE_END_PADDING_PX;
    expect(
      computeTimelineExtent({
        durationUs: 0,
        pxPerSec,
        viewportWidthPx: 0,
      }),
    ).toEqual({ widthPx, totalSec: widthPx / pxPerSec });
  });

  it("fills a wide viewport and keeps a viewport-proportional trailing NLE workspace", () => {
    const pxPerSec = 80;
    const viewportWidthPx = 1000;
    // The premise: the viewport is wider than the minimum ruler, and its
    // proportional padding beats the floor.
    expect(viewportWidthPx).toBeGreaterThan(MIN_TIMELINE_SECONDS * pxPerSec);
    expect(viewportWidthPx * TIMELINE_END_PADDING_VIEWPORT_RATIO).toBeGreaterThan(
      MIN_TIMELINE_END_PADDING_PX,
    );
    const widthPx = viewportWidthPx + viewportWidthPx * TIMELINE_END_PADDING_VIEWPORT_RATIO;
    expect(
      computeTimelineExtent({ durationUs: 0, pxPerSec, viewportWidthPx }),
    ).toEqual({ widthPx, totalSec: widthPx / pxPerSec });
  });

  it("adds pixel-stable trailing workspace after a long composition", () => {
    const pxPerSec = 80;
    const viewportWidthPx = 1000;
    const durationSec = 30;
    const widthPx =
      durationSec * pxPerSec + viewportWidthPx * TIMELINE_END_PADDING_VIEWPORT_RATIO;
    expect(
      computeTimelineExtent({
        durationUs: durationSec * 1_000_000,
        pxPerSec,
        viewportWidthPx,
      }),
    ).toEqual({ widthPx, totalSec: widthPx / pxPerSec });
  });
});

describe("layerOverlapClass", () => {
  it("classifies Audio vs everything else", () => {
    expect(layerOverlapClass(layer({ params: { kind: "Audio" } as never }))).toBe("audio");
    expect(layerOverlapClass(layer({ params: { kind: "Text" } as never }))).toBe("visual");
  });
});

describe("computeLayerSlices", () => {
  it("matches every opposite-class intersection in shuffled, nested and touching spans", () => {
    const spans: [number, number][] = [[20, 30], [3, 4], [1, 9], [9, 15], [3, 6], [0, 2], [10, 20], [27, 35], [0, 1]];
    const layers = spans.map(([start, end], i) => layer({
      id: String(i), t_start_us: start, t_end_us: end,
      params: { kind: i % 2 ? "Audio" : "VideoClip" } as never,
    }));
    const slices = computeLayerSlices(layers);
    for (const clip of layers) {
      const overlaps = layers.some(other => layerOverlapClass(other) !== layerOverlapClass(clip) &&
        other.t_start_us < clip.t_end_us && clip.t_start_us < other.t_end_us);
      expect(slices.get(clip.id)).toBe(overlaps ? (clip.params.kind === "Audio" ? "bottom" : "top") : "full");
    }
  });

  it("gives full slice when no opposite-class overlap", () => {
    const a = layer({ id: "a" });
    const slices = computeLayerSlices([a]);
    expect(slices.get("a")).toBe("full");
  });
  it("splits overlapping visual+audio into top/bottom", () => {
    const v = layer({ id: "v", t_start_us: 0, t_end_us: 2_000_000 });
    const a = layer({
      id: "a",
      params: { kind: "Audio" } as never,
      t_start_us: 1_000_000,
      t_end_us: 3_000_000,
    });
    const slices = computeLayerSlices([v, a]);
    expect(slices.get("v")).toBe("top");
    expect(slices.get("a")).toBe("bottom");
  });
  it("keeps non-overlapping pairs full", () => {
    const v = layer({ id: "v", t_start_us: 0, t_end_us: 1_000_000 });
    const a = layer({
      id: "a",
      params: { kind: "Audio" } as never,
      t_start_us: 2_000_000,
      t_end_us: 3_000_000,
    });
    const slices = computeLayerSlices([v, a]);
    expect(slices.get("v")).toBe("full");
    expect(slices.get("a")).toBe("full");
  });
  it("treats touching but non-overlapping layers (half-open intervals) as full", () => {
    const v = layer({ id: "v", t_start_us: 0, t_end_us: 1_000_000 });
    const a = layer({
      id: "a",
      params: { kind: "Audio" } as never,
      t_start_us: 1_000_000,
      t_end_us: 2_000_000,
    });
    const slices = computeLayerSlices([v, a]);
    expect(slices.get("v")).toBe("full");
    expect(slices.get("a")).toBe("full");
  });
});

describe("layerSliceRect", () => {
  it("a full slice takes the whole lane interior inside the row padding", () => {
    expect(layerSliceRect(trackHeightPx(), "full")).toEqual({
      top: 4,
      height: 48,
    });
  });

  it("a combined row splits the interior into halves that together fill it", () => {
    const top = layerSliceRect(trackHeightPx(), "top");
    const bottom = layerSliceRect(trackHeightPx(), "bottom");
    expect(top).toEqual({ top: 4, height: 23 });
    expect(bottom).toEqual({ top: 28, height: 24 });
    expect(bottom.top + bottom.height).toBe(
      layerSliceRect(trackHeightPx(), "full").height + 4,
    );
  });

  it("the top half holds its 8px floor at the minimum lane height, the bottom takes the remainder", () => {
    expect(layerSliceRect(minTrackHeightPx(), "full")).toEqual({ top: 4, height: 16 });
    expect(layerSliceRect(minTrackHeightPx(), "top")).toEqual({ top: 4, height: 8 });
    expect(layerSliceRect(minTrackHeightPx(), "bottom")).toEqual({ top: 13, height: 7 });
  });

  it("floors the interior at 8px for a lane height below the minimum", () => {
    // Unreachable through the resize handle, which clamps to minTrackHeightPx();
    // the floor is what keeps a stored or unmeasured height off zero.
    expect(layerSliceRect(10, "full")).toEqual({ top: 4, height: 8 });
    expect(layerSliceRect(0, "full")).toEqual({ top: 4, height: 8 });
    expect(layerSliceRect(0, "top")).toEqual({ top: 4, height: 8 });
  });

  it("leaves exactly 1px between the two halves at every lane height", () => {
    // That gap IS the midline separator: it is what makes the V and A chips of
    // a combined row read as hit-test independent, so the marquee's slice-aware
    // vertical test can promise that grazing the top half takes only the visual
    // layer. Any lane height that closed it would break both.
    for (const laneHeight of [0, 10, minTrackHeightPx(), 33, trackHeightPx(), 200]) {
      const top = layerSliceRect(laneHeight, "top");
      const bottom = layerSliceRect(laneHeight, "bottom");
      expect(bottom.top - (top.top + top.height)).toBe(1);
    }
  });
});

describe("visualOrderedTracks", () => {
  it("reverses data order and marks the role/extra boundary", () => {
    // Data order as production builds it: the reserved skeleton first, then the
    // lanes placement APPENDED. Reversed, the role-less tail is the top of the
    // screen, so the extra→role cut lands on the first role-stamped row below it.
    const aRoll = track({ id: "a-roll", role: "a-roll" as never });
    const bRoll = track({ id: "b-roll", role: "b-roll" as never });
    const spawned = track({ id: "spawned", role: null, transient: true });
    const out = visualOrderedTracks([aRoll, bRoll, spawned]);
    expect(out.map((v) => v.track.id)).toEqual(["spawned", "b-roll", "a-roll"]);
    // Extra→role cut: spawned is extra, b-roll is the first role-stamped row.
    expect(out.map((v) => v.isRoleSectionStart)).toEqual([false, true, false]);
  });
  it("produces isRoleSectionStart === false for every entry when all tracks have role: null", () => {
    const tracks = [
      track({ id: "t0", role: null }),
      track({ id: "t1", role: null }),
      track({ id: "t2", role: null }),
    ];
    const out = visualOrderedTracks(tracks);
    expect(out.every((v) => v.isRoleSectionStart === false)).toBe(true);
  });
});

describe("linkHue", () => {
  it("is deterministic, integer, in [0,360), and skips the 60-120 band for 20 ids", () => {
    for (let i = 0; i < 20; i++) {
      const id = `g-${i}`;
      const h = linkHue(id);
      expect(h).toBe(linkHue(id));
      expect(Number.isInteger(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(360);
      expect(h < 60 || h >= 120).toBe(true);
    }
  });
});

describe("indexLinks", () => {
  it("maps layer ids to link ids", () => {
    const idx = indexLinks([
      { id: "g1", layer_ids: ["a", "b"] },
    ]);
    expect(idx.get("a")).toBe("g1");
    expect(idx.get("b")).toBe("g1");
    expect(idx.get("c")).toBeUndefined();
  });
});

describe("indexLinkTabs", () => {
  const video = layer({ id: "V", kind: "VideoClip", t_start_us: 1_000_000 });
  const audio = layer({
    id: "A",
    kind: "Audio",
    t_start_us: 1_000_000,
    params: { kind: "Audio" } as LayerSummary["params"],
  });
  const overlay = layer({ id: "O", t_start_us: 3_000_000 });
  // Visual order: `top` above `combined` above `bottom`.
  const bottom = track({ id: "bottom", role: "a-roll", layers: [video, audio] });
  const combined = track({ id: "mid", role: "b-roll", layers: [overlay] });
  const hiddenLane = track({ id: "hidden", role: null, layers: [] });
  const link = { id: "L", layer_ids: ["A", "V", "O"] };

  it("anchors on the top-most rendered member and names no other member", () => {
    const tabs = indexLinkTabs([link], [combined, bottom], [combined, bottom]);
    expect([...tabs.keys()]).toEqual(["O"]);
    expect(tabs.get("O")).toEqual({ linkId: "L", hidden: [] });
  });

  it("inside one combined row the visual half anchors over the audio half", () => {
    const tabs = indexLinkTabs(
      [{ ...link, layer_ids: ["A", "V"] }],
      [bottom],
      [bottom],
    );
    expect([...tabs.keys()]).toEqual(["V"]);
  });

  it("counts members whose lane is not rendered, in link order, with their lane for the reveal", () => {
    const separated = track({ id: "hidden", role: null, layers: [audio] });
    const visible = track({ id: "bottom", role: "a-roll", layers: [video] });
    const tabs = indexLinkTabs(
      [{ ...link, layer_ids: ["A", "V", "O"] }],
      [visible],
      [visible, separated, combined],
    );
    expect(tabs.get("V")).toEqual({
      linkId: "L",
      hidden: [
        { layerId: "A", trackId: "hidden" },
        { layerId: "O", trackId: "mid" },
      ],
    });
  });

  it("counts nothing when every lane is rendered, and skips a link with no rendered member", () => {
    const all = [combined, bottom, hiddenLane];
    expect(indexLinkTabs([link], all, all).get("O")?.hidden).toEqual([]);
    expect(indexLinkTabs([link], [hiddenLane], all).size).toBe(0);
  });

  it("does not count a member that is in no lane at all", () => {
    const tabs = indexLinkTabs(
      [{ ...link, layer_ids: ["V", "gone"] }],
      [bottom],
      [bottom],
    );
    expect(tabs.get("V")?.hidden).toEqual([]);
  });
});

describe("formatRulerLabel", () => {
  it("formats mm:ss for >=1s steps", () => {
    expect(formatRulerLabel(65, 5)).toBe("1:05");
  });
  it("formats centiseconds for sub-second steps", () => {
    expect(formatRulerLabel(1.25, 0.5)).toBe("0:01.25");
  });
});

describe("clipDetail", () => {
  const m = UI_METRICS.timeline;
  const tierAt = (widthPx: number, uiScale = 1) => clipDetail(widthPx, uiScale);

  it("drops affordances in one direction as a chip narrows: label, trim, link, frame", () => {
    // Each width tells a strictly wider chip's story minus something, never
    // plus something.
    expect(m.layerSliverMax).toBeLessThan(m.layerLinkGlyphMin);
    expect(m.layerLinkGlyphMin).toBeLessThan(m.layerTrimMin);
    expect(m.layerTrimMin).toBeLessThan(m.layerLabelMin);
    expect(m.layerLabelMin).toBeLessThan(m.layerFullLabelMin);
    const widths = [1, m.layerSliverMax, m.layerLinkGlyphMin, m.layerTrimMin, m.layerLabelMin, m.layerFullLabelMin + 1];
    for (let i = 1; i < widths.length; i++) {
      const narrow = tierAt(widths[i - 1]!);
      const wide = tierAt(widths[i]!);
      expect(wide.sliver && !narrow.sliver).toBe(false);
      expect(wide.trimEdgePx).toBeGreaterThanOrEqual(narrow.trimEdgePx);
      expect(narrow.linkGlyph && !wide.linkGlyph).toBe(false);
      expect(narrow.label && !wide.label).toBe(false);
      expect(narrow.fullAffordances && !wide.fullAffordances).toBe(false);
    }
  });

  it("gives a trimmable chip a move grip between its edges at least as wide as either", () => {
    const d = tierAt(m.layerTrimMin);
    expect(d.trimEdgePx).toBeGreaterThan(0);
    expect(m.layerTrimMin - 2 * d.trimEdgePx).toBeGreaterThanOrEqual(d.trimEdgePx);
    expect(tierAt(m.layerTrimMin - 1).trimEdgePx).toBe(0);
  });

  it("scales every threshold with the layout theme", () => {
    expect(tierAt(m.layerTrimMin * 1.5, 1.5).trimEdgePx).toBe(m.trimEdgeZone * 1.5);
    expect(tierAt(m.layerTrimMin, 1.5).trimEdgePx).toBe(0);
    expect(tierAt(m.layerSliverMax, 1.5).sliver).toBe(true);
    expect(tierAt(m.layerLinkGlyphMin, 1.5).linkGlyph).toBe(false);
    expect(tierAt(m.layerLinkGlyphMin * 1.5, 1.5).linkGlyph).toBe(true);
  });
});

describe("keyframeXWithinClip", () => {
  it("maps a layer-local keyframe time to px within the clip width", () => {
    expect(keyframeXWithinClip(0, 4_000_000, 200)).toBe(0);
    expect(keyframeXWithinClip(2_000_000, 4_000_000, 200)).toBe(100);
    expect(keyframeXWithinClip(4_000_000, 4_000_000, 200)).toBe(200);
  });
  it("clamps out-of-range keyframes to the clip bounds", () => {
    expect(keyframeXWithinClip(-1_000_000, 4_000_000, 200)).toBe(0);
    expect(keyframeXWithinClip(5_000_000, 4_000_000, 200)).toBe(200);
  });
  it("returns 0 for a zero-duration clip", () => {
    expect(keyframeXWithinClip(1_000_000, 0, 200)).toBe(0);
  });
});

describe("keyframeHitTest", () => {
  const diamonds = [
    { id: "a", x: 10 },
    { id: "b", x: 100 },
  ];
  it("returns the id whose x is within the radius of pointerX", () => {
    expect(keyframeHitTest(diamonds, 12, 6)).toBe("a");
    expect(keyframeHitTest(diamonds, 103, 6)).toBe("b");
  });
  it("returns null when no diamond is within the radius", () => {
    expect(keyframeHitTest(diamonds, 50, 6)).toBeNull();
  });
  it("returns the nearest when two are within the radius", () => {
    expect(keyframeHitTest([{ id: "a", x: 10 }, { id: "b", x: 14 }], 11, 6)).toBe("a");
  });
});

describe("trackHeaderControls", () => {
  const audio = () =>
    layer({ id: "a", kind: "Audio", params: { kind: "Audio" } as LayerSummary["params"] });
  const video = () =>
    layer({ id: "v", kind: "VideoClip", params: { kind: "VideoClip" } as LayerSummary["params"] });

  it("pure visual track: eye only, no audio", () => {
    expect(trackHeaderControls(track({ layers: [video()] }))).toEqual({
      showEye: true,
      hasAudio: false,
    });
  });

  it("combined row (visual + audio): eye + audio", () => {
    expect(trackHeaderControls(track({ layers: [video(), audio()] }))).toEqual({
      showEye: true,
      hasAudio: true,
    });
  });

  it("pure audio lane: audio, no eye", () => {
    expect(trackHeaderControls(track({ layers: [audio()] }))).toEqual({
      showEye: false,
      hasAudio: true,
    });
  });

  it("empty track: eye only", () => {
    expect(trackHeaderControls(track({ layers: [] }))).toEqual({
      showEye: true,
      hasAudio: false,
    });
  });
});

describe("keyframeAbsoluteX", () => {
  it("maps t_start+t_us to absolute px", () => {
    // 50px/s: a key at t_us=2s on a clip starting at 1s → (1+2)s*50 = 150
    expect(keyframeAbsoluteX(1_000_000, 2_000_000, 50)).toBe(150);
  });
  it("handles out-of-range (negative) t_us", () => {
    expect(keyframeAbsoluteX(1_000_000, -2_000_000, 50)).toBe(-50);
  });
});

describe("trackKeyframeProperties", () => {
  const kfTrack = { mode: "Keyframed" as const, extrapolate: { before: "Hold" as const, after: "Hold" as const }, value: [{ id: "k", t_us: 0, value: 1, in: { x: 2 / 3, y: 2 / 3, mode: "Free" as const }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" as const }, continuity: "Broken" as const, segment: { kind: "Linear" as const } }] };
  const staticTrack = { mode: "Static" as const, value: 1 };
  it("returns the union of keyframed params across the track's layers, in descriptor order", () => {
    const track = {
      kind: "Video", layers: [
        { id: "a", kind: "VideoClip", params: { kind: "VideoClip", x: kfTrack, opacity: staticTrack } },
        { id: "b", kind: "VideoClip", params: { kind: "VideoClip", opacity: kfTrack } },
      ],
    } as unknown as import("../ipc").TrackSummary;
    expect(trackKeyframeProperties(track).map((d) => d.paramKey)).toEqual(["x", "opacity"]);
  });
  it("returns empty when no layer has a keyframed param", () => {
    const track = { kind: "Video", layers: [{ id: "a", kind: "VideoClip", params: { kind: "VideoClip", opacity: staticTrack } }] } as unknown as import("../ipc").TrackSummary;
    expect(trackKeyframeProperties(track)).toEqual([]);
  });
  it("a LINKED layer's keyed scale twins collapse to ONE composite lane, no scale_y", () => {
    const track = {
      kind: "Video", layers: [
        { id: "a", kind: "VideoClip", params: { kind: "VideoClip", scale_linked: true, scale_x: kfTrack, scale_y: kfTrack } },
      ],
    } as unknown as import("../ipc").TrackSummary;
    const props = trackKeyframeProperties(track);
    expect(props.map((d) => d.paramKey)).toEqual(["scale_x"]);
    expect(props[0]!.labelKey).toBe("property_panel.scale");
    expect(props[0]!.fanOutKeys).toEqual(["scale_x", "scale_y"]);
  });
  it("mixed track: the lane label follows the layer that actually keyed the param", () => {
    const track = {
      kind: "Video", layers: [
        // Linked but nothing keyed — must not steal the label from the keyed neighbour.
        { id: "a", kind: "VideoClip", params: { kind: "VideoClip", scale_linked: true, scale_x: staticTrack, scale_y: staticTrack } },
        { id: "b", kind: "VideoClip", params: { kind: "VideoClip", scale_linked: false, scale_x: kfTrack, scale_y: kfTrack } },
      ],
    } as unknown as import("../ipc").TrackSummary;
    const props = trackKeyframeProperties(track);
    expect(props.map((d) => d.labelKey)).toEqual(["property_panel.scale_x", "property_panel.scale_y"]);
  });
});

describe("playheadFrameShadowPx", () => {
  it("hides the shadow when a frame spans fewer pixels than the floor", () => {
    // 30 fps at the 80 px/s default zoom: one frame is ~2.7 px.
    expect(playheadFrameShadowPx(1_000_000, 30, 1, 80)).toBeNull();
  });

  it("spans exactly the displayed frame at frame-level zoom", () => {
    // Frame 30 at 30 fps, 400 px/s: [1_000_000, 1_033_333) → 13.33 px.
    const shadow = playheadFrameShadowPx(1_000_000, 30, 1, 400)!;
    expect(shadow.leftPx).toBeCloseTo(400, 6);
    expect(shadow.widthPx).toBeCloseTo(13.3332, 4);
  });

  it("anchors a mid-frame time to the DISPLAYED frame's start", () => {
    const shadow = playheadFrameShadowPx(1_010_000, 30, 1, 400)!;
    expect(shadow.leftPx).toBeCloseTo(400, 6);
  });

  it("uses exact grid boundaries at fractional rates", () => {
    // 29.97 frame 1: [33_367, 66_733) — 33_366 µs, not the nominal 33_367.
    const shadow = playheadFrameShadowPx(33_367, 30_000, 1001, 400)!;
    expect(shadow.leftPx).toBeCloseTo(13.3468, 4);
    expect(shadow.widthPx).toBeCloseTo(13.3464, 4);
  });

  it("returns null on degenerate inputs", () => {
    expect(playheadFrameShadowPx(0, 0, 1, 400)).toBeNull();
    expect(playheadFrameShadowPx(0, 30, 1, 0)).toBeNull();
  });
});

describe("trackIdAtClientY", () => {
  // Six 56px lanes where t2 is expanded: its keyframe sub-lanes occupy the
  // 72px band at [112, 184). This is the shape that broke the old arithmetic
  // offset table — it placed t3 at y=112 and so answered "t4" for a pointer
  // sitting squarely on t3.
  const rows = [
    { trackId: "t1", top: 0, bottom: 56 },
    { trackId: "t2", top: 56, bottom: 112 },
    { trackId: "t3", top: 184, bottom: 240 },
    { trackId: "t4", top: 240, bottom: 296 },
    { trackId: "t5", top: 296, bottom: 352 },
    { trackId: "t6", top: 352, bottom: 408 },
  ];

  it("resolves a lane below an expanded track to that lane, not the next one", () => {
    expect(trackIdAtClientY(rows, 212)).toBe("t3");
    expect(trackIdAtClientY(rows, 268)).toBe("t4");
    expect(trackIdAtClientY(rows, 380)).toBe("t6");
  });

  it("gives the keyframe sub-lane band to the track that owns it", () => {
    // Mid-drag over t2's sub-lanes stays on t2 rather than punching a hole
    // that would snap the ghost back to its origin track.
    expect(trackIdAtClientY(rows, 112)).toBe("t2");
    expect(trackIdAtClientY(rows, 150)).toBe("t2");
    expect(trackIdAtClientY(rows, 183)).toBe("t2");
  });

  it("puts a lane's top edge on the lane itself", () => {
    expect(trackIdAtClientY(rows, 184)).toBe("t3");
    expect(trackIdAtClientY(rows, 0)).toBe("t1");
  });

  it("returns null outside the stack so the caller keeps the origin track", () => {
    expect(trackIdAtClientY(rows, -1)).toBeNull();
    expect(trackIdAtClientY(rows, 408)).toBeNull();
    expect(trackIdAtClientY(rows, 900)).toBeNull();
  });

  it("does not depend on registration order", () => {
    const shuffled = [...rows.slice(3), ...rows.slice(0, 3)].reverse();
    expect(trackIdAtClientY(shuffled, 212)).toBe("t3");
    expect(trackIdAtClientY(shuffled, 150)).toBe("t2");
  });

  it("never invents a hit when layout is unmeasured", () => {
    // jsdom has no layout engine: every rect reads as zero. Answer null
    // rather than handing back an arbitrary lane.
    const unmeasured = rows.map((r) => ({ ...r, top: 0, bottom: 0 }));
    expect(trackIdAtClientY(unmeasured, 0)).toBeNull();
    expect(trackIdAtClientY(unmeasured, 30)).toBeNull();
    expect(trackIdAtClientY([], 30)).toBeNull();
  });
});

// A Group clip's two right-edge affordances (ADR 0052 §6). Overhang is legal in
// state, so the block has to be able to DRAW it — which is the only reason this
// arithmetic exists outside the mutation layer.
describe("sourceWindowTail", () => {
  it("draws nothing when the window exactly fills the source", () => {
    expect(
      sourceWindowTail({ srcInUs: 0, srcOutUs: 2_000_000, sourceDurationUs: 2_000_000 }),
    ).toEqual({ overhangFromFraction: null, hasUnusedTail: false });
  });

  it("marks an unused tail when the source runs longer than the window", () => {
    expect(
      sourceWindowTail({ srcInUs: 0, srcOutUs: 1_000_000, sourceDurationUs: 2_000_000 }),
    ).toEqual({ overhangFromFraction: null, hasUnusedTail: true });
  });

  // The window maps 1:1 onto the clip, so the hatch starts where the source
  // ends as a fraction of the WINDOW, not of the source.
  it("puts the hatch where the source runs out", () => {
    expect(
      sourceWindowTail({ srcInUs: 0, srcOutUs: 4_000_000, sourceDurationUs: 3_000_000 }),
    ).toEqual({ overhangFromFraction: 0.75, hasUnusedTail: false });
    // A trimmed-in window measures the fraction from its own start.
    expect(
      sourceWindowTail({ srcInUs: 1_000_000, srcOutUs: 5_000_000, sourceDurationUs: 3_000_000 }),
    ).toEqual({ overhangFromFraction: 0.5, hasUnusedTail: false });
  });

  // Delete enough inside a Group and its duration falls behind the window's
  // own start. Nothing renders anywhere on the clip, and a negative fraction
  // would place the hatch off the left edge.
  it("hatches the whole clip once the window starts past the end", () => {
    expect(
      sourceWindowTail({ srcInUs: 4_000_000, srcOutUs: 6_000_000, sourceDurationUs: 1_000_000 }),
    ).toEqual({ overhangFromFraction: 0, hasUnusedTail: false });
  });

  // A guessed affordance is worse than none: hatching an unprobed clip would
  // claim it renders nothing.
  it("draws neither affordance for an unknown source length", () => {
    expect(
      sourceWindowTail({ srcInUs: 0, srcOutUs: 1_000_000, sourceDurationUs: null }),
    ).toEqual({ overhangFromFraction: null, hasUnusedTail: false });
  });

  it("draws neither affordance for a degenerate window", () => {
    expect(
      sourceWindowTail({ srcInUs: 500, srcOutUs: 500, sourceDurationUs: 1_000_000 }),
    ).toEqual({ overhangFromFraction: null, hasUnusedTail: false });
  });
});
