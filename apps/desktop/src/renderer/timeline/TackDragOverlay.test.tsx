// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";

import { TackDragOverlay } from "./TackDragOverlay";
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
    </div>,
  );
  canvasRef.current!.getBoundingClientRect = () => ({ left: LEFT, top: 0, right: 2000, bottom: 200, width: 1950, height: 200, x: LEFT, y: 0, toJSON: () => ({}) });
}
const atSec = (sec: number) => LEFT + sec * PX_PER_SEC;
const layer = () => screen.queryByTestId("timeline-tack-drag");

describe("TackDragOverlay", () => {
  beforeEach(() => useTackComposeStore.setState({ place: null, dragArmed: false }));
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
    expect(useTackComposeStore.getState()).toEqual({ place: { compositionId: "comp", tUs: 1 * S, endTUs: 3 * S }, dragArmed: false });
    expect(layer()).toBeNull();
  });

  it("a click without travel picks the one frame under it", () => {
    armTackDrag();
    setup();
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(2) + 1, pointerId: 1 });
    fireEvent.pointerUp(layer()!, { clientX: atSec(2) + 2, pointerId: 1 });
    expect(useTackComposeStore.getState().place).toEqual({ compositionId: "comp", tUs: 2 * S, endTUs: null });
  });

  it("Esc and a right press put the timeline back without a prompt", () => {
    armTackDrag();
    setup();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useTackComposeStore.getState()).toEqual({ place: null, dragArmed: false });
    act(() => armTackDrag());
    fireEvent.pointerDown(layer()!, { button: 2, clientX: atSec(2), pointerId: 1 });
    expect(useTackComposeStore.getState()).toEqual({ place: null, dragArmed: false });
    act(() => disarmTackDrag());
  });
});
