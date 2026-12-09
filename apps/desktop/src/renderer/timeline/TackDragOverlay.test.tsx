// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";

import { TackDragOverlay } from "./TackDragOverlay";
import { TackMarks } from "./TackMarks";
import { armTackDrag, disarmTackDrag, useTackComposeStore } from "../agent/tackCompose";

const S = 1_000_000;
// 100 px per second on a 30 fps axis, canvas starting at client x = 50.
const LEFT = 50;
const PX_PER_SEC = 100;

function setup() {
  const canvasRef = createRef<HTMLDivElement>();
  render(
    <div ref={canvasRef}>
      <TackDragOverlay compositionId="comp" canvasRef={canvasRef} pxPerSec={PX_PER_SEC} fpsNum={30} fpsDen={1}
        snapTracks={[]} links={[]} linkByLayerId={new Map()} snapEnabled={false} snapStrengthPx={8} />
      <TackMarks compositionId="comp" pxPerSec={PX_PER_SEC} fpsNum={30} fpsDen={1} />
    </div>,
  );
  canvasRef.current!.getBoundingClientRect = () => ({ left: LEFT, top: 0, right: 2000, bottom: 200, width: 1950, height: 200, x: LEFT, y: 0, toJSON: () => ({}) });
}
const atSec = (sec: number) => LEFT + sec * PX_PER_SEC;
const layer = () => screen.queryByTestId("timeline-tack-drag");

describe("TackDragOverlay", () => {
  beforeEach(() => useTackComposeStore.setState({ place: null, text: "", dragArmed: false, preview: null, anchor: null }));
  afterEach(cleanup);

  it("takes no press until armed", () => {
    setup();
    expect(layer()).toBeNull();
    act(() => armTackDrag());
    expect(layer()).not.toBeNull();
  });

  it("a drag picks the range on this Panel's composition, either direction, and ends the drag", () => {
    armTackDrag();
    setup();
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(1), pointerId: 1 });
    expect(screen.getByTestId("timeline-tack-drag-range")).toBeTruthy();
    fireEvent.pointerUp(layer()!, { clientX: atSec(1), pointerId: 1 });
    expect(useTackComposeStore.getState()).toMatchObject({ place: { compositionId: "comp", tUs: 1 * S, endTUs: 3 * S }, dragArmed: false });
    expect(layer()).toBeNull();
  });

  it("draws each end of a drawn range as one line from the ruler to the lane's foot, on the band's outer edge", () => {
    armTackDrag();
    setup();
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(1), pointerId: 1 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(3), pointerId: 1 });
    const band = screen.getByTestId("timeline-tack-drag-range");
    const start = screen.getByTestId("timeline-tack-drag-anchor");
    const end = screen.getByTestId("timeline-tack-drag-flag");
    const px = (v: string) => parseFloat(v);
    for (const line of [start, end]) {
      // One element through the ruler and down beside the band: its two
      // parts cannot round to different device pixels.
      expect(px(line.style.top)).toBeLessThan(px(band.style.top));
      expect(line.style.bottom).toBe("0px");
    }
    expect(px(start.style.left)).toBe(px(band.style.left));
    expect(px(end.style.left) + px(end.style.width)).toBe(px(band.style.left) + px(band.style.width));
  });

  it("takes the pointer only: what it points at is drawn among the Time marks, not in its own layer", () => {
    armTackDrag();
    setup();
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(1), pointerId: 1 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(3), pointerId: 1 });
    expect(layer()!.childElementCount).toBe(0);
    for (const id of ["timeline-tack-drag-range", "timeline-tack-drag-anchor", "timeline-tack-drag-flag"]) {
      expect(layer()!.contains(screen.getByTestId(id)), id).toBe(false);
    }
  });

  it("a click without travel picks the one frame under it", () => {
    armTackDrag();
    setup();
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(2) + 1, pointerId: 1 });
    fireEvent.pointerUp(layer()!, { clientX: atSec(2) + 2, pointerId: 1 });
    expect(useTackComposeStore.getState().place).toEqual({ compositionId: "comp", tUs: 2 * S, endTUs: null });
  });

  it("shows a vertical guide and ruler timecode flag on hover, then switches to a range flag while dragging", () => {
    armTackDrag();
    setup();
    expect(screen.queryByTestId("timeline-tack-drag-guide")).toBeNull();
    expect(screen.queryByTestId("timeline-tack-drag-flag")).toBeNull();
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) });
    expect(screen.getByTestId("timeline-tack-drag-guide")).toBeTruthy();
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00");
    fireEvent.pointerLeave(layer()!);
    expect(screen.queryByTestId("timeline-tack-drag-guide")).toBeNull();
    expect(screen.queryByTestId("timeline-tack-drag-flag")).toBeNull();
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) });
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(2), pointerId: 1 });
    expect(screen.queryByTestId("timeline-tack-drag-guide")).toBeNull();
    expect(screen.getByTestId("timeline-tack-drag-range")).toBeTruthy();
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00");
    fireEvent.pointerMove(layer()!, { clientX: atSec(5), pointerId: 1 });
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00 – 00:00:05:00");
  });

  it("marks the vertical guide and ruler flag as snapped when landing on a clip edge", () => {
    armTackDrag();
    const canvasRef = createRef<HTMLDivElement>();
    const snapTracks = [{
      id: "t1",
      name: "V1",
      role: null,
      transient: true,
      muted: false,
      locked: false,
      layers: [{ id: "l1", t_start_us: 2 * S, t_end_us: 4 * S, label: null, enabled: true, locked: false, color_hint: "", params: { kind: "Color", color: { r: 0, g: 0, b: 0, a: 255 } }, effects: [] }],
    }] as never;
    render(
      <div ref={canvasRef}>
        <TackDragOverlay compositionId="comp" canvasRef={canvasRef} pxPerSec={PX_PER_SEC} fpsNum={30} fpsDen={1}
          snapTracks={snapTracks} links={[]} linkByLayerId={new Map()} snapEnabled={true} snapStrengthPx={8} />
        <TackMarks compositionId="comp" pxPerSec={PX_PER_SEC} fpsNum={30} fpsDen={1} />
      </div>,
    );
    canvasRef.current!.getBoundingClientRect = () => ({ left: LEFT, top: 0, right: 2000, bottom: 200, width: 1950, height: 200, x: LEFT, y: 0, toJSON: () => ({}) });
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) + 3 });
    expect(screen.getByTestId("timeline-tack-drag-guide").getAttribute("data-snapped")).toBe("true");
    expect(screen.getByTestId("timeline-tack-drag-flag").getAttribute("data-snapped")).toBe("true");
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00");
  });

  it("Esc and a right press put the timeline back without a prompt", () => {
    armTackDrag();
    setup();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ place: null, dragArmed: false });
    act(() => armTackDrag());
    fireEvent.pointerDown(layer()!, { button: 2, clientX: atSec(2), pointerId: 1 });
    expect(useTackComposeStore.getState()).toMatchObject({ place: null, dragArmed: false });
    act(() => disarmTackDrag());
  });
});
