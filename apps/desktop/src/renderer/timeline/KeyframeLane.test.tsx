// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "../i18n";
import type { TrackSummary } from "../ipc";
import { HOLD_EXTRAPOLATION, inIdentity, outIdentity } from "../../shared/keyframe";
import { clearKeyframeFocus, setKeyframeFocus } from "../keyframe/focusStore";
import { KeyframeLane, KeyframeLaneHeaders } from "./KeyframeLane";

afterEach(() => { cleanup(); clearKeyframeFocus(); });

it("renders matching effect headers and curve rows without mounting the effect inspector", () => {
  const paramKey = "effects[blur-a].params[strength]";
  const track = { id: "track-a", layers: [{
    id: "layer-a", kind: "Text", label: "Title A", t_start_us: 0, t_end_us: 2_000_000,
    params: { kind: "Text" }, effects: [{ id: "blur-a", kind: "blur", enabled: true, params: {
      strength: { mode: "Keyframed", extrapolate: HOLD_EXTRAPOLATION, value: [{
        id: "effect-key", t_us: 0, value: 23, in: inIdentity(), out: outIdentity(),
        continuity: "Broken", segment: { kind: "Linear" },
      }] },
    } }],
  }] } as unknown as TrackSummary;
  setKeyframeFocus("layer-a", paramKey);
  const register = vi.fn(), commit = vi.fn();
  const { container, rerender } = render(<>
    <KeyframeLaneHeaders track={track} compositionId={null} fpsNum={30} fpsDen={1}
      visible onCommitParamTrack={commit} />
    <KeyframeLane compositionId={null} viewportWidthPx={800} track={track} pxPerSec={100} registerSubLaneEl={register} onCommitParamTrack={commit} />
  </>);
  expect(screen.getByText("Blur #1 · Strength").title).toBe("Title A · Blur #1 · Strength");
  expect(screen.getAllByTestId("kf-sublane")).toHaveLength(1);
  expect(container.querySelector('[data-kf-id="effect-key"]')).not.toBeNull();
  expect(register).toHaveBeenCalledWith("track-a", paramKey, true, expect.any(HTMLElement));
  const removed = { ...track, layers: track.layers.map((l) => ({ ...l, effects: [] })) };
  rerender(<KeyframeLane compositionId={null} viewportWidthPx={800} track={removed} pxPerSec={100} registerSubLaneEl={register} onCommitParamTrack={commit} />);
  expect(screen.queryByTestId("kf-sublane")).toBeNull();
});

it("draws a colour row's diamonds and end marks only for keys inside the layer's span", () => {
  const key = (id: string, t_us: number, r: number) => ({
    id, t_us, value: { r, g: 0, b: 0, a: 255 }, in: inIdentity(), out: outIdentity(), continuity: "Broken", segment: { kind: "Linear" },
  });
  const track = { id: "track-a", layers: [{
    id: "layer-a", kind: "Color", label: null, t_start_us: 0, t_end_us: 2_000_000, effects: [],
    params: { kind: "Color", width: 1, height: 1, color: { mode: "Keyframed", extrapolate: { before: "Loop", after: "Loop" },
      value: [key("before", -1_000_000, 0), key("in", 500_000, 128), key("past", 3_000_000, 255)] } },
  }] } as unknown as TrackSummary;
  setKeyframeFocus("layer-a", "color");
  const { container } = render(<KeyframeLane compositionId={null} viewportWidthPx={800} track={track} pxPerSec={100} registerSubLaneEl={vi.fn()} onCommitParamTrack={vi.fn()} />);
  expect([...container.querySelectorAll(".kf-sublane-diamond")].map((e) => e.getAttribute("data-kf-id"))).toEqual(["in"]);
  expect(container.querySelectorAll('[data-testid="kf-extrap"]')).toHaveLength(0);
});

describe("one value axis per row, shared by every clip in it", () => {
  const key = (id: string, t_us: number, value: number) => ({
    id, t_us, value, in: inIdentity(), out: outIdentity(), continuity: "Broken", segment: { kind: "Linear" },
  });
  const clip = (id: string, t0: number, t1: number, paramKey: string, keys: ReturnType<typeof key>[]) => ({
    id, kind: "VideoClip", label: null, t_start_us: t0, t_end_us: t1, effects: [],
    params: { kind: "VideoClip", [paramKey]: { mode: "Keyframed", extrapolate: HOLD_EXTRAPOLATION, value: keys } },
  });
  function row(paramKey: string, layers: ReturnType<typeof clip>[]) {
    const track = { id: "track-a", layers } as unknown as TrackSummary;
    setKeyframeFocus(layers[0]!.id, paramKey);
    const { container } = render(<KeyframeLane compositionId={null} viewportWidthPx={800} track={track} pxPerSec={100} registerSubLaneEl={vi.fn()} onCommitParamTrack={vi.fn()} />);
    const height = parseFloat((container.querySelector('[data-testid="kf-sublane"]') as HTMLElement).style.height);
    const dotY = (id: string) => parseFloat((container.querySelector(`.kf-sublane-diamond[data-kf-id="${id}"]`) as HTMLElement).style.top);
    return { container, height, dotY };
  }

  it("the two halves of a split ramp meet at the cut", () => {
    // Opacity 0 → 1 over 4 s cut at 2 s; each half carries the whole track.
    const { container } = row("opacity", [
      clip("left", 0, 2_000_000, "opacity", [key("l0", 0, 0), key("l1", 4_000_000, 1)]),
      clip("right", 2_000_000, 4_000_000, "opacity", [key("r0", -2_000_000, 0), key("r1", 2_000_000, 1)]),
    ]);
    const atCut = [...container.querySelectorAll('[data-testid="kf-curve-graph"]')].map((svg) =>
      [...svg.querySelectorAll("polyline")].flatMap((p) => p.getAttribute("points")!.split(" ").map((s) => s.split(",").map(Number)))
        .find(([x]) => x === 200)![1]);
    expect(atCut).toHaveLength(2);
    expect(atCut[0]).toBeCloseTo(atCut[1]!, 9);
  });

  it("a property with a declared range draws every clip on that range: opacity 0.2 and 0.8 sit apart", () => {
    const { height, dotY } = row("opacity", [
      clip("low", 0, 1_000_000, "opacity", [key("lo", 0, 0.2)]),
      clip("high", 1_000_000, 2_000_000, "opacity", [key("hi", 0, 0.8)]),
    ]);
    // On 0–1 padded by a tenth each side, 0.6 of value is half the row.
    expect(dotY("lo") - dotY("hi")).toBeCloseTo(height / 2, 6);
  });

  it("a declared range grows to hold what leaves it: an Elastic overshoot past full opacity stays in the lane", () => {
    const elastic = { ...key("e0", 0, 0), segment: { kind: "Elastic", dir: "Out", amplitude: 1, period: 0.3 } };
    const { container, height } = row("opacity", [
      clip("v", 0, 1_000_000, "opacity", [elastic as ReturnType<typeof key>, key("e1", 1_000_000, 1)]),
    ]);
    const ys = [...container.querySelectorAll('[data-testid="kf-curve-graph"] polyline')]
      .flatMap((p) => p.getAttribute("points")!.split(" ").map((pt) => Number(pt.split(",")[1])));
    expect(ys.length).toBeGreaterThan(2);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeLessThanOrEqual(height);
  });

  it("a property with no declared range draws every clip on the union of what the row shows", () => {
    const { height, dotY } = row("rotation_deg", [
      clip("a", 0, 1_000_000, "rotation_deg", [key("a0", 0, 0), key("a1", 1_000_000, 10)]),
      clip("b", 1_000_000, 2_000_000, "rotation_deg", [key("b0", 0, 100), key("b1", 1_000_000, 110)]),
    ]);
    // 0…110 padded by 11 each side: 132 degrees over the row.
    expect(dotY("a1")).toBeCloseTo((111 / 132) * height, 6);
    expect(dotY("b0")).toBeCloseTo((21 / 132) * height, 6);
  });
});
