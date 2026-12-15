import { describe, expect, it } from "vitest";
// `snapFrameRound` IS the actor's snap: `main/state/snap.ts` re-exports this
// same leaf-backed function, so asserting against it here asserts against the
// integer a committed clip edge is stored as. Imported through the renderer
// surface because tsconfig.web.json owns no reference to the main project.
import {
  approxFrameDurUs,
  formatTimecode,
  frameIndexRound,
  snapFrameRound as actorSnap,
} from "../frames";
import {
  MARKER_MIN_REGION_PX,
  TACK_CHIP_GAP_PX,
  computeLaneMarkers,
  computeRulerModel,
  groupLaneTacks,
  windowLaneTacks,
  type LaneTackSource,
  type LaneMarkerSource,
  type RulerModel,
  type RulerModelInput,
  type RulerTick,
} from "./rulerModel";
import { FRAME_MODE_THRESHOLD_PX, TIMELINE_OVERSCAN_PX, TIMELINE_SCROLL_QUANTUM_PX } from "../../shared/tuning";
import { UI_METRICS } from "../settings/uiMetrics";

/// The spec's rate matrix — the broadcast fractional rates and their integer
/// twins.
const RATES: [number, number][] = [
  [24_000, 1001],
  [24, 1],
  [25, 1],
  [30_000, 1001],
  [30, 1],
  [50, 1],
  [60_000, 1001],
  [60, 1],
];

/// Frame indices the ruler must be exact at: a dense head where index
/// off-by-ones live, then 1 min / 1 h at 30 and 60 fps — the range where a
/// nominal-frame-duration ruler has drifted a whole timecode frame.
const TARGET_FRAMES = [0, 1, 2, 1799, 1800, 107_999];
const TARGET_FRAME_24H = 5_183_999;

/// 2000 px/s is MAX_PX_PER_SEC (geometry.ts) — frame mode at every rate in the
/// matrix, and the zoom at which tick drift is most visible.
const MAX_ZOOM_PX_PER_SEC = 2000;

const US_PER_SEC = 1_000_000;
const VIEWPORT_PX = 1200;

it.each([100, 1500])('spaces larger ruler labels without shifting time coordinates at %s px/s', (pxPerSec) => {
  const input = { fpsNum: 30, fpsDen: 1, pxPerSec, totalSec: 30, scrollLeftPx: 0, viewportWidthPx: 1200 };
  const baseline = computeRulerModel(input);
  const relaxed = computeRulerModel({ ...input, uiScale: 1.65 });
  const labels = relaxed.ticks.filter(tick => tick.label !== undefined);
  expect(labels.length).toBeLessThan(baseline.ticks.filter(tick => tick.label !== undefined).length);
  const { rulerMajorSpacing, rulerMajorSpacingFrameMode } = UI_METRICS.timeline;
  expect(labels[1]!.xPx - labels[0]!.xPx).toBeGreaterThanOrEqual(
    (relaxed.mode === 'frame' ? rulerMajorSpacingFrameMode : rulerMajorSpacing) * 1.65,
  );
  for (const tick of relaxed.ticks) {
    expect(tick.xPx).toBeCloseTo(tick.tUs / 1_000_000 * pxPerSec, 8);
  }
});

/// Canonical grid µs, computed in BigInt so the expectation does NOT inherit the
/// double-precision ceiling the leaf's i128 math exists to avoid. Mirrors the D2
/// output policy — half-up `round(frame * 1e6 * den / num)` — independently of
/// the implementation under test.
function canonicalUs(frame: number, num: number, den: number): number {
  const n = BigInt(num);
  const numer = BigInt(frame) * 1_000_000n * BigInt(den);
  return Number((numer + n / 2n) / n);
}

function tickAt(model: RulerModel, frame: number): RulerTick {
  const tk = model.ticks.find((t) => t.frame === frame);
  if (!tk) throw new Error(`no tick for frame ${frame} in the painted window`);
  return tk;
}

/// A window centred on `frame`, with one frame of row slack past it so the
/// target is never the clipped trailing tick.
function modelAroundFrame(
  frame: number,
  num: number,
  den: number,
  pxPerSec = MAX_ZOOM_PX_PER_SEC,
): RulerModel {
  const tUs = canonicalUs(frame, num, den);
  const xPx = (tUs / US_PER_SEC) * pxPerSec;
  return computeRulerModel({
    fpsNum: num,
    fpsDen: den,
    pxPerSec,
    totalSec: canonicalUs(frame + 1, num, den) / US_PER_SEC,
    scrollLeftPx: Math.max(0, xPx - VIEWPORT_PX / 2),
    viewportWidthPx: VIEWPORT_PX,
  });
}

describe("frame-mode tick times", () => {
  for (const [num, den] of RATES) {
    it(`${num}/${den}: tick i is the actor's snapped time for frame i`, () => {
      // Frame 107_999 is where a ruler stepping by a nominal frame duration
      // (`i * approxFrameDurUs`) has drifted more than a whole frame at 30 fps,
      // and would carry the wrong timecode label.
      for (const i of TARGET_FRAMES) {
        const model = modelAroundFrame(i, num, den);
        expect(model.mode).toBe("frame");
        const tk = tickAt(model, i);
        const expected = canonicalUs(i, num, den);
        expect(tk.tUs).toBe(expected);
        expect(tk.tUs).toBe(actorSnap(expected, num, den));
        // The pixel identity the acceptance calls out follows from the µs one.
        expect(tk.xPx).toBe((expected / US_PER_SEC) * MAX_ZOOM_PX_PER_SEC);
      }
    });
  }

  it("stays exact at the 24 h end of the grid", () => {
    const model = modelAroundFrame(TARGET_FRAME_24H, 60, 1);
    const expected = canonicalUs(TARGET_FRAME_24H, 60, 1);
    expect(tickAt(model, TARGET_FRAME_24H).tUs).toBe(expected);
    expect(tickAt(model, TARGET_FRAME_24H).tUs).toBe(actorSnap(expected, 60, 1));
  });

  it("puts a committed clip edge on its own tick an hour in", () => {
    // What the actor stores when an edge is dropped near the one-hour mark.
    const edgeUs = actorSnap(3_600_000_000, 30_000, 1001);
    const frame = frameIndexRound(edgeUs, 30_000, 1001);
    expect(tickAt(modelAroundFrame(frame, 30_000, 1001), frame).tUs).toBe(
      edgeUs,
    );
  });

  it("keeps minor ticks at every frame and majors on the stride", () => {
    const model = computeRulerModel({
      fpsNum: 30_000,
      fpsDen: 1001,
      pxPerSec: 2000,
      totalSec: 3,
      scrollLeftPx: 0,
      viewportWidthPx: 6000,
    });
    expect(model.majorSec).toBe(0);
    // 2000 px/s at 29.97 is ~66.7 px/frame, so a 2-frame major stride is the
    // smallest that clears the frame-mode major target.
    expect(model.strideFrames).toBe(2);
    for (const tk of model.ticks) expect(tk.isMajor).toBe(tk.frame % 2 === 0);
    // Every frame of the row is present, plus the trailing clipped tick.
    const last = model.ticks[model.ticks.length - 1]!;
    const penultimate = model.ticks[model.ticks.length - 2]!;
    expect(last.tUs).toBeGreaterThanOrEqual(3_000_000);
    expect(penultimate.tUs).toBeLessThan(3_000_000);
  });
});

describe("viewport-bounded tick count", () => {
  /// The acceptance criterion: at one zoom and one viewport, composition length
  /// must not enter the count.
  const DURATIONS: [string, number][] = [
    ["10 s", 10],
    ["1 h", 3600],
    ["24 h", 86_400],
  ];

  function countsAcrossDurations(
    common: Omit<RulerModelInput, "totalSec">,
  ): number[] {
    return DURATIONS.map(
      ([, totalSec]) => computeRulerModel({ ...common, totalSec }).ticks.length,
    );
  }

  /// The most ticks `stepPx` apart the painted window can hold: the viewport
  /// plus an overscan each side, and one tick at or past each edge.
  const windowTickCeiling = (stepPx: number): number =>
    Math.ceil((VIEWPORT_PX + 2 * TIMELINE_OVERSCAN_PX) / stepPx) + 2;

  /// 60 fps at max zoom: 33.3 px a frame.
  const MAX_ZOOM_FRAME_PX_60 = MAX_ZOOM_PX_PER_SEC / 60;

  it("frame mode: 10 s, 1 h and 24 h paint the same node count", () => {
    for (const scrollLeftPx of [0, 5000]) {
      const counts = countsAcrossDurations({
        fpsNum: 60,
        fpsDen: 1,
        pxPerSec: MAX_ZOOM_PX_PER_SEC,
        scrollLeftPx,
        viewportWidthPx: VIEWPORT_PX,
      });
      expect(new Set(counts).size).toBe(1);
      expect(counts[0]).toBeLessThanOrEqual(windowTickCeiling(MAX_ZOOM_FRAME_PX_60));
    }
  });

  it("second mode: 10 s, 1 h and 24 h paint the same node count", () => {
    const common = {
      fpsNum: 60,
      fpsDen: 1,
      // 5 px/frame — below the frame-mode threshold, and high enough that the
      // 10 s row is still wider than the window.
      pxPerSec: 300,
      scrollLeftPx: 0,
      viewportWidthPx: VIEWPORT_PX,
    };
    const counts = countsAcrossDurations(common);
    expect(new Set(counts).size).toBe(1);
    const model = computeRulerModel({ ...common, totalSec: 86_400 });
    expect(model.mode).toBe("second");
    const minorStepPx = model.ticks[1]!.xPx - model.ticks[0]!.xPx;
    expect(counts[0]).toBeLessThanOrEqual(windowTickCeiling(minorStepPx));
  });

  it("allocates no frame-sized array for a 24 h 60 fps grid", () => {
    // The row holds 5_184_000 frames; the model may hold only the window.
    const model = computeRulerModel({
      fpsNum: 60,
      fpsDen: 1,
      pxPerSec: MAX_ZOOM_PX_PER_SEC,
      totalSec: 86_400,
      scrollLeftPx: 1_000_000,
      viewportWidthPx: VIEWPORT_PX,
    });
    expect(model.mode).toBe("frame");
    expect(model.ticks.length).toBeLessThanOrEqual(windowTickCeiling(MAX_ZOOM_FRAME_PX_60));
  });

  it("keeps the painted window over the viewport at every scroll offset", () => {
    // The window is built from a scroll offset quantized to
    // TIMELINE_SCROLL_QUANTUM_PX, so it can lag the true offset by just under a
    // quantum. The overscan is what absorbs that — assert the invariant, then
    // assert the coverage it buys.
    expect(TIMELINE_OVERSCAN_PX).toBeGreaterThanOrEqual(TIMELINE_SCROLL_QUANTUM_PX);
    for (const trueScrollLeftPx of [0, 1, 199, 200, 5321, 40_000]) {
      const quantized =
        Math.floor(trueScrollLeftPx / TIMELINE_SCROLL_QUANTUM_PX) *
        TIMELINE_SCROLL_QUANTUM_PX;
      const model = computeRulerModel({
        fpsNum: 60,
        fpsDen: 1,
        pxPerSec: MAX_ZOOM_PX_PER_SEC,
        totalSec: 3600,
        scrollLeftPx: quantized,
        viewportWidthPx: VIEWPORT_PX,
      });
      const xs = model.ticks.map((t) => t.xPx);
      expect(Math.min(...xs)).toBeLessThanOrEqual(trueScrollLeftPx);
      expect(Math.max(...xs)).toBeGreaterThanOrEqual(
        trueScrollLeftPx + VIEWPORT_PX,
      );
    }
  });
});

describe("windowing is a pure restriction of the whole-row grid", () => {
  /// The regression windowing could introduce: a windowed tick that differs
  /// from the tick the un-windowed grid would have put there. Scrolling the
  /// window across a short row must reproduce the whole-row set exactly.
  function assertWindowsReproduceRow(
    base: Omit<RulerModelInput, "scrollLeftPx" | "viewportWidthPx">,
  ): void {
    const rowPx = base.totalSec * base.pxPerSec;
    const whole = computeRulerModel({
      ...base,
      scrollLeftPx: 0,
      viewportWidthPx: rowPx,
      overscanPx: 0,
    });
    const byFrame = new Map(whole.ticks.map((t) => [t.frame, t]));
    const seen = new Set<number>();
    // A step that is not a divisor of the tick pitch, so windows straddle ticks.
    for (let scrollLeftPx = 0; scrollLeftPx <= rowPx; scrollLeftPx += 137) {
      const model = computeRulerModel({
        ...base,
        scrollLeftPx,
        viewportWidthPx: 300,
      });
      expect(model.mode).toBe(whole.mode);
      expect(model.strideFrames).toBe(whole.strideFrames);
      expect(model.majorSec).toBe(whole.majorSec);
      for (const tk of model.ticks) {
        expect(byFrame.get(tk.frame)).toEqual(tk);
        seen.add(tk.frame);
      }
    }
    expect(seen.size).toBe(whole.ticks.length);
  }

  it("frame mode", () => {
    assertWindowsReproduceRow({
      fpsNum: 30_000,
      fpsDen: 1001,
      pxPerSec: 2000,
      totalSec: 3,
    });
  });

  it("second mode", () => {
    assertWindowsReproduceRow({
      fpsNum: 30,
      fpsDen: 1,
      pxPerSec: 80,
      totalSec: 10,
    });
  });
});

describe("regime selection", () => {
  const at = (pxPerSec: number, num: number, den: number): RulerModel =>
    computeRulerModel({
      fpsNum: num,
      fpsDen: den,
      pxPerSec,
      totalSec: 10,
      scrollLeftPx: 0,
      viewportWidthPx: VIEWPORT_PX,
    });

  it("switches at FRAME_MODE_THRESHOLD_PX per frame, using the nominal frame width", () => {
    // The zoom at which one nominal frame spans the threshold.
    const threshold = (fps: number) => (FRAME_MODE_THRESHOLD_PX * US_PER_SEC) / approxFrameDurUs(fps, 1);
    expect(at(threshold(30) * 1.001, 30, 1).mode).toBe("frame");
    expect(at(threshold(30) * 0.999, 30, 1).mode).toBe("second");
    // Same density at 60 fps needs twice the zoom.
    expect(at(threshold(30) * 1.001, 60, 1).mode).toBe("second");
    expect(at(threshold(60) * 1.001, 60, 1).mode).toBe("frame");
  });

  it("stays on the second ladder for a degenerate fps", () => {
    expect(at(2000, 0, 1).mode).toBe("second");
    expect(at(2000, 30, 0).mode).toBe("second");
  });

  it("has no layout to compute at a non-positive zoom", () => {
    expect(at(0, 30, 1).ticks).toEqual([]);
  });

  it("keeps the second-mode ladder and its trailing half-step", () => {
    // 100/80 px target → the 2 s major, 0.4 s minors, majors every 5th tick.
    const model = computeRulerModel({
      fpsNum: 30,
      fpsDen: 1,
      pxPerSec: 80,
      totalSec: 10,
      scrollLeftPx: 0,
      viewportWidthPx: 800,
    });
    expect(model.mode).toBe("second");
    expect(model.majorSec).toBe(2);
    expect(model.ticks.map((t) => t.tUs).slice(0, 3)).toEqual([
      0, 400_000, 800_000,
    ]);
    expect(model.ticks.filter((t) => t.isMajor).map((t) => t.tUs)).toEqual([
      0, 2_000_000, 4_000_000, 6_000_000, 8_000_000, 10_000_000,
    ]);
    const last = model.ticks[model.ticks.length - 1]!;
    expect(last.tUs).toBe(10_000_000);
    expect(last.xPx).toBe(800);
    // A row ending 0.1 s short of the 10 s major still gets it: the half-step
    // reaches 10.1 s. Without it the last tick would be 9.6 s.
    const shortRow = computeRulerModel({
      fpsNum: 30,
      fpsDen: 1,
      pxPerSec: 80,
      totalSec: 9.9,
      scrollLeftPx: 0,
      viewportWidthPx: 800,
    });
    expect(shortRow.majorSec).toBe(2);
    expect(shortRow.ticks.at(-1)!.tUs).toBe(10_000_000);
  });
});

describe("the two grids agree across the frame-mode threshold", () => {
  /// Acceptance: zooming through the threshold must not jump tick positions.
  /// The regime flips at `FRAME_MODE_THRESHOLD_PX` per frame, and both regimes
  /// map time to px with the same `tUs / 1e6 * pxPerSec`.
  for (const [num, den] of RATES) {
    it(`${num}/${den}: flips to frame ticks at the threshold, same time on the same pixel`, () => {
      const frameDurUs = approxFrameDurUs(num, den);
      const thresholdPxPerSec = (FRAME_MODE_THRESHOLD_PX * US_PER_SEC) / frameDurUs;
      const common = {
        fpsNum: num,
        fpsDen: den,
        totalSec: 60,
        scrollLeftPx: 0,
        viewportWidthPx: VIEWPORT_PX,
      };
      const below = computeRulerModel({
        ...common,
        pxPerSec: thresholdPxPerSec * 0.999,
      });
      const above = computeRulerModel({
        ...common,
        pxPerSec: thresholdPxPerSec * 1.001,
      });
      expect(below.mode).toBe("second");
      expect(above.mode).toBe("frame");

      // Same time → same pixel, in both regimes.
      for (const [model, pxPerSec] of [
        [below, thresholdPxPerSec * 0.999],
        [above, thresholdPxPerSec * 1.001],
      ] as const) {
        for (const tk of model.ticks) {
          expect(tk.xPx).toBeCloseTo((tk.tUs / US_PER_SEC) * pxPerSec, 6);
        }
      }
    });
  }
});

describe("labels", () => {
  it("labels frame-mode majors with the timecode of their canonical time", () => {
    const model = modelAroundFrame(1800, 30_000, 1001);
    const tk = tickAt(model, 1800);
    expect(tk.isMajor).toBe(true);
    expect(tk.label).toBe(formatTimecode(tk.tUs, 30_000, 1001));
    // Minors carry no label — the component keys its <span> off the field.
    expect(model.ticks.find((t) => !t.isMajor)?.label).toBeUndefined();
  });

  it("labels second-mode majors with mm:ss", () => {
    const model = computeRulerModel({
      fpsNum: 30,
      fpsDen: 1,
      pxPerSec: 80,
      totalSec: 10,
      scrollLeftPx: 0,
      viewportWidthPx: 800,
    });
    expect(
      model.ticks.filter((t) => t.isMajor).map((t) => t.label),
    ).toEqual(["0:00", "0:02", "0:04", "0:06", "0:08", "0:10"]);
  });
});

// ===== Markers =============================================================

/// 1000 px/s throughout, so 1 ms of marker time is exactly 1 px of row and every
/// expectation below can be read as a distance.
const MARKER_PX_PER_SEC = 1000;

function marker(
  over: Partial<LaneMarkerSource> & Pick<LaneMarkerSource, "id" | "t_us">,
): LaneMarkerSource {
  return {
    end_t_us: null,
    label: "",
    color_hint: "#ff0000",
    anchor_layer: null,
    hibernating: false,
    ...over,
  };
}

/// Zero overscan by default, so a windowing expectation is about the interval the
/// case names rather than about `TIMELINE_OVERSCAN_PX`. The one case that is about
/// the overscan passes its own.
function markersIn(
  markers: LaneMarkerSource[],
  over: Partial<Parameters<typeof computeLaneMarkers>[0]> = {},
) {
  return computeLaneMarkers({
    markers,
    pxPerSec: MARKER_PX_PER_SEC,
    scrollLeftPx: 0,
    viewportWidthPx: 1000,
    overscanPx: 0,
    ...over,
  });
}

describe("marker windowing", () => {
  it("emits only the markers the window can show", () => {
    const views = markersIn([
      marker({ id: "before", t_us: 500_000 }),
      marker({ id: "inside", t_us: 1_500_000 }),
      marker({ id: "after", t_us: 4_000_000 }),
    ], { scrollLeftPx: 1000, viewportWidthPx: 1000 });
    expect(views.map((v) => v.id)).toEqual(["inside"]);
    // The count follows the window, never the project: a shot-detection sweep
    // drops hundreds of markers in one commit.
    const many = Array.from({ length: 500 }, (_, i) =>
      marker({ id: `m${i}`, t_us: i * 1_000_000 }),
    );
    expect(
      markersIn(many, { scrollLeftPx: 0, viewportWidthPx: 1000 }).map((v) => v.id),
    ).toEqual(["m0", "m1"]);
  });

  it("keeps a region that only overlaps the window at one edge", () => {
    // Both regions start or end outside the 1000–2000 px window but cross it.
    const views = markersIn([
      marker({ id: "straddles-left", t_us: 200_000, end_t_us: 1_200_000 }),
      marker({ id: "straddles-right", t_us: 1_800_000, end_t_us: 3_000_000 }),
      marker({ id: "spans-both", t_us: 0, end_t_us: 5_000_000 }),
      marker({ id: "clear-of-it", t_us: 3_500_000, end_t_us: 3_600_000 }),
    ], { scrollLeftPx: 1000, viewportWidthPx: 1000 });
    expect(views.map((v) => v.id)).toEqual([
      "spans-both",
      "straddles-left",
      "straddles-right",
    ]);
  });

  it("paints the overscan the ticks already use", () => {
    // Scrolled so the window's left edge sits at 1000 px, clear of the row
    // head that would clamp it.
    const scrollLeftPx = 1000 + TIMELINE_OVERSCAN_PX;
    const usAtPx = (px: number) => (px * US_PER_SEC) / MARKER_PX_PER_SEC;
    const painted = { scrollLeftPx, viewportWidthPx: 1000, overscanPx: TIMELINE_OVERSCAN_PX };
    const inOverscan = markersIn([marker({ id: "m", t_us: usAtPx(1001) })], painted);
    expect(inOverscan.map((v) => v.id)).toEqual(["m"]);
    const pastIt = markersIn([marker({ id: "m", t_us: usAtPx(999) })], painted);
    expect(pastIt).toEqual([]);
  });

  it("has no layout to compute at a non-positive zoom", () => {
    expect(markersIn([marker({ id: "m", t_us: 0 })], { pxPerSec: 0 })).toEqual([]);
  });

  // A hibernating marker is anchored at source its clip no longer shows, so it
  // has no position on this timeline — not a position that must be hidden. It
  // stays in state and revives on its own when the clip's window covers it.
  it("emits no view for a hibernating marker, wherever the window sits", () => {
    const views = markersIn([
      marker({ id: "awake", t_us: 100_000 }),
      marker({
        id: "asleep",
        t_us: 200_000,
        anchor_layer: "clip-1",
        hibernating: true,
      }),
    ]);
    expect(views.map((v) => v.id)).toEqual(["awake"]);
  });

  it("counts a hibernating region out too, at either edge of the window", () => {
    const views = markersIn(
      [
        marker({
          id: "asleep",
          t_us: 0,
          end_t_us: 5_000_000,
          hibernating: true,
        }),
      ],
      { scrollLeftPx: 1000, viewportWidthPx: 1000 },
    );
    expect(views).toEqual([]);
  });
});

describe("marker geometry", () => {
  it("puts a point marker's mark on its own time", () => {
    const [view] = markersIn([marker({ id: "m", t_us: 500_000 })]);
    expect(view).toMatchObject({ xPx: 500, widthPx: 0, shape: "point" });
    // A point has no range to report, so the tooltip has no end to print.
    expect(view!.endTUs).toBeNull();
  });

  it("spans a region marker from its start to its end", () => {
    const [view] = markersIn([
      marker({ id: "m", t_us: 200_000, end_t_us: 700_000 }),
    ]);
    expect(view).toMatchObject({
      xPx: 200,
      widthPx: 500,
      shape: "region",
      endTUs: 700_000,
    });
  });

  it("degrades a region under the threshold to the point shape", () => {
    const [view] = markersIn([
      marker({ id: "m", t_us: 1_000_000, end_t_us: 1_002_000 }),
    ]);
    expect(view!.shape).toBe("point");
    expect(view!.widthPx).toBe(0);
    // The lie is about the SHAPE only — the tooltip still gets the real range.
    expect(view!.endTUs).toBe(1_002_000);
  });

  it("anchors a degraded region at its exact start, neither centred nor widened", () => {
    const [view] = markersIn([
      marker({ id: "m", t_us: 1_000_000, end_t_us: 1_002_000 }),
    ]);
    expect(view!.xPx).toBe(1000);
  });

  it("switches shape exactly at the threshold width", () => {
    const at = (widthUs: number) =>
      markersIn([marker({ id: "m", t_us: 0, end_t_us: widthUs })])[0]!.shape;
    const thresholdUs = MARKER_MIN_REGION_PX * 1000;
    expect(at(thresholdUs)).toBe("region");
    expect(at(thresholdUs - 1)).toBe("point");
  });

  it("re-earns the bar when the zoom makes the region wide enough", () => {
    const short = [marker({ id: "m", t_us: 0, end_t_us: 2_000 })];
    expect(markersIn(short, { pxPerSec: 1000 })[0]!.shape).toBe("point");
    expect(markersIn(short, { pxPerSec: 2000 })[0]!.shape).toBe("region");
  });

  it("treats a non-advancing end as a point", () => {
    // Defensive: a zero-length or inverted region has no range to report, so it
    // must not produce a `start – start` tooltip.
    for (const end of [1_000_000, 900_000]) {
      const [view] = markersIn([
        marker({ id: "m", t_us: 1_000_000, end_t_us: end }),
      ]);
      expect(view).toMatchObject({ shape: "point", widthPx: 0, endTUs: null });
    }
  });
});

describe("marker ordering and payload", () => {
  it("orders by time, so a later marker paints over an earlier one", () => {
    const views = markersIn([
      marker({ id: "c", t_us: 900_000 }),
      marker({ id: "a", t_us: 100_000 }),
      marker({ id: "b", t_us: 500_000 }),
    ]);
    expect(views.map((v) => v.id)).toEqual(["a", "b", "c"]);
  });

  it("breaks a same-time tie deterministically", () => {
    const z = marker({ id: "z", t_us: 100_000 });
    const a = marker({ id: "a", t_us: 100_000 });
    const ids = (markers: LaneMarkerSource[]) => markersIn(markers).map((v) => v.id);
    // Either input order gives the same answer, so the tie is not left to the
    // input's order.
    expect([ids([z, a]), ids([a, z])]).toEqual([["a", "z"], ["a", "z"]]);
  });

  // Solid is anchored, hollow is free — so the tie has to survive as a boolean
  // the lane can paint, not as the anchor id itself, which names a layer the
  // lane never looks up.
  it("reports whether a marker follows a layer", () => {
    const [free, tied] = markersIn([
      marker({ id: "free", t_us: 100_000 }),
      marker({ id: "tied", t_us: 200_000, anchor_layer: "clip-1" }),
    ]);
    expect(free!.anchored).toBe(false);
    expect(tied!.anchored).toBe(true);
  });

  // A label runs right until its neighbour's x and stops there; past it, it
  // would read as the neighbour's name.
  it("gives each label the room its neighbour has not claimed", () => {
    const views = markersIn([
      marker({ id: "a", t_us: 100_000 }),
      marker({ id: "b", t_us: 250_000 }),
      marker({ id: "c", t_us: 900_000 }),
    ]);
    expect(views.map((v) => v.labelRoomPx)).toEqual([150, 650, null]);
  });

  it("leaves the last mark in the window unbounded", () => {
    // Nothing follows it, so nothing clips it — the row runs on past its label.
    const [only] = markersIn([marker({ id: "m", t_us: 100_000 })]);
    expect(only!.labelRoomPx).toBeNull();
  });

  it("measures the room from the marks that are PAINTED, not the ones stored", () => {
    // A hibernating neighbour is not on screen, so it cannot clip anything.
    const views = markersIn([
      marker({ id: "a", t_us: 100_000 }),
      marker({ id: "asleep", t_us: 200_000, hibernating: true }),
      marker({ id: "c", t_us: 400_000 }),
    ]);
    expect(views.map((v) => v.labelRoomPx)).toEqual([300, null]);
  });

  it("carries the authored colour and label through untouched", () => {
    const [view] = markersIn([
      marker({
        id: "m",
        t_us: 100_000,
        label: "needs VO",
        color_hint: "#0a1b2c",
      }),
    ]);
    expect(view).toMatchObject({
      id: "m",
      label: "needs VO",
      color: "#0a1b2c",
      tUs: 100_000,
    });
  });
});

describe("review lane grouping", () => {
  const MIN = 13;
  const GROUP = 26;
  const tk = (id: string, t_us: number | null, end_t_us: number | null = null, kind: LaneTackSource["kind"] = "note"): LaneTackSource =>
    ({ id, author: "agent", kind, t_us, end_t_us, label: id });
  const group = (tacks: LaneTackSource[], pxPerSec = 100) =>
    groupLaneTacks({ tacks, pxPerSec, minChipPx: MIN, minGroupPx: GROUP });
  const ids = (groups: ReturnType<typeof group>) => groups.map((g) => g.members.map((m) => m.id));

  /// A deterministic jumble of points, short and long ranges, many overlapping.
  function jumble(n: number): LaneTackSource[] {
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    return Array.from({ length: n }, (_, i) => {
      const t = Math.round(next() * 20_000_000);
      const kind = next();
      return tk(`t${i}`, t, kind < 0.3 ? null : t + Math.round(next() * (kind < 0.6 ? 50_000 : 3_000_000)));
    });
  }

  it("never lets two chips touch, and accounts for every placed tack once", () => {
    const tacks = [...jumble(200), tk("unplaced", null)];
    const groups = group(tacks);
    for (let i = 1; i < groups.length; i++) {
      expect(groups[i]!.xPx).toBeGreaterThanOrEqual(groups[i - 1]!.xPx + groups[i - 1]!.widthPx + TACK_CHIP_GAP_PX);
    }
    // Each chip covers every member it stands for.
    for (const g of groups) for (const m of g.members) expect(m.xPx + m.widthPx).toBeLessThanOrEqual(g.xPx + g.widthPx + 1e-9);
    expect(ids(groups).flat().sort()).toEqual(tacks.filter((t) => t.t_us !== null).map((t) => t.id).sort());
  });

  it("is a function of the tack set, not of the order it arrives in", () => {
    const tacks = jumble(60);
    expect(group([...tacks].reverse())).toEqual(group(tacks));
    // Same start: id breaks the tie, whichever is listed first.
    expect(ids(group([tk("b", 0, 1_000_000), tk("a", 0, 1_000_000)]))).toEqual([["a", "b"]]);
  });

  it("gives a point and a too-short range the minimum chip width", () => {
    const groups = group([tk("point", 1_000_000), tk("short", 3_000_000, 3_010_000), tk("range", 5_000_000, 6_000_000)]);
    expect(groups.map((g) => [ids([g])[0], g.xPx, g.widthPx, g.members[0]!.endTUs])).toEqual([
      [["point"], 100, MIN, null], [["short"], 300, MIN, 3_010_000], [["range"], 500, 100, 6_000_000],
    ]);
    // Grouped by that visual width: a second point 5 px on would sit on the
    // first's chip, so the two share one.
    expect(ids(group([tk("p1", 1_000_000), tk("p2", 1_050_000)]))).toEqual([["p1", "p2"]]);
    // Zoomed in far enough, the same two part.
    expect(ids(group([tk("p1", 1_000_000), tk("p2", 1_050_000)], 1000))).toEqual([["p1"], ["p2"]]);
  });

  it("groups overlapping runs over their union, wearing the most pressing kind", () => {
    const groups = group([
      tk("whole", 0, 4_000_000, "note"), tk("inner", 1_000_000, 2_000_000, "question"), tk("tail", 3_500_000, 5_000_000, "issue"),
      tk("apart", 8_000_000, 9_000_000, "question"),
    ]);
    expect(groups.map((g) => [ids([g])[0], g.kind, g.xPx, g.widthPx])).toEqual([
      [["whole", "inner", "tail"], "issue", 0, 500],
      [["apart"], "question", 800, 100],
    ]);
  });

  it("widens a group to fit its count, taking in what that width reaches", () => {
    // Two points 1 px apart: their union is MIN + 1 wide, the group GROUP.
    // A third point inside that width joins rather than touching it.
    const groups = group([tk("a", 0), tk("b", 10_000), tk("c", 200_000)]);
    expect(ids(groups)).toEqual([["a", "b", "c"]]);
    expect(groups[0]!.widthPx).toBe(Math.max(GROUP, 20 + MIN));
  });

  it("culls after grouping, so what joins a group does not change with the scroll", () => {
    const groups = group([tk("a", 0, 100_000_000), tk("b", 50_000_000, 51_000_000), tk("far", 120_000_000, 121_000_000)]);
    const atStart = windowLaneTacks(groups, { scrollLeftPx: 0, viewportWidthPx: 1000, overscanPx: 0 });
    const atFar = windowLaneTacks(groups, { scrollLeftPx: 11_500, viewportWidthPx: 1000, overscanPx: 0 });
    expect(ids(atStart)).toEqual([["a", "b"]]);
    expect(ids(atFar)).toEqual([["far"]]);
  });
});
