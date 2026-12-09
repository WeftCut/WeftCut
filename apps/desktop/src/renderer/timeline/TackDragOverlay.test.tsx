// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";

import { TackDragOverlay } from "./TackDragOverlay";
import { TackMarks } from "./TackMarks";
import { RULER_HEIGHT_PX } from "./geometry";
import type { TackPointerSource } from "./tackPointerTime";
import { armTackDrag, disarmTackDrag, openTackComposeAt, useTackComposeStore } from "../agent/tackCompose";

const S = 1_000_000;
// 100 px per second on a 30 fps axis, canvas starting at client x = 50.
const LEFT = 50;
const PX_PER_SEC = 100;

/// A clip from 2 s to 4 s, for the snap cases.
const CLIP_TRACKS = [{
  id: "t1",
  name: "V1",
  role: null,
  transient: true,
  muted: false,
  locked: false,
  layers: [{ id: "l1", t_start_us: 2 * S, t_end_us: 4 * S, label: null, enabled: true, locked: false, color_hint: "", params: { kind: "Color", color: { r: 0, g: 0, b: 0, a: 255 } }, effects: [] }],
}] as never;

function setup(snap: Partial<TackPointerSource> = {}) {
  const canvasRef = createRef<HTMLDivElement>();
  const pointer: TackPointerSource = {
    canvasRef, pxPerSec: PX_PER_SEC, fpsNum: 30, fpsDen: 1,
    snapTracks: [], links: [], linkByLayerId: new Map(), snapEnabled: false, snapStrengthPx: 8, ...snap,
  };
  render(
    <div ref={canvasRef}>
      <TackDragOverlay compositionId="comp" {...pointer} />
      <TackMarks compositionId="comp" {...pointer} />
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

  it("shows the frame under the pointer as one line and a ruler timecode flag, then a range flag while dragging", () => {
    armTackDrag();
    setup();
    expect(screen.queryByTestId("timeline-tack-drag-flag")).toBeNull();
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) });
    // One element from the ruler's label band to the lane's foot, so the part
    // in the ruler and the part over the clips are drawn alike.
    const line = screen.getByTestId("timeline-tack-drag-flag");
    expect(line.textContent).toBe("00:00:02:00");
    expect(line.style.bottom).toBe("0px");
    expect(line.style.opacity).toBe("");
    expect(screen.getByTestId("timeline-tack-drag-flag").parentElement!.querySelectorAll("[aria-hidden]")).toHaveLength(1);
    fireEvent.pointerLeave(layer()!);
    expect(screen.queryByTestId("timeline-tack-drag-flag")).toBeNull();
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) });
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(2), pointerId: 1 });
    expect(screen.getByTestId("timeline-tack-drag-range")).toBeTruthy();
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00");
    fireEvent.pointerMove(layer()!, { clientX: atSec(5), pointerId: 1 });
    expect(screen.getByTestId("timeline-tack-drag-flag").textContent).toBe("00:00:02:00 – 00:00:05:00");
  });

  it("marks the line and its ruler flag as snapped when landing on a clip edge", () => {
    armTackDrag();
    setup({ snapTracks: CLIP_TRACKS, snapEnabled: true });
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) + 3 });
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

describe("the draft range's ends", () => {
  beforeEach(() => useTackComposeStore.setState({ place: null, pick: 0, toWords: 0, text: "", dragArmed: false, preview: null, anchor: null }));
  afterEach(cleanup);

  const grip = (end: "start" | "end") =>
    screen.getAllByTestId("timeline-tack-draft-grip").find((el) => el.dataset.end === end)!;
  const placeNow = () => useTackComposeStore.getState().place;
  const drawn = () => {
    openTackComposeAt({ compositionId: "comp", tUs: 1 * S, endTUs: 3 * S });
    return useTackComposeStore.getState().pick;
  };

  it("move one end each, the other staying, and the card's pick with them", () => {
    const pick = drawn();
    setup();
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(4.5), pointerId: 1 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 4.5 * S });
    fireEvent.pointerUp(grip("end"), { clientX: atSec(4.5), pointerId: 1 });
    // The start dragged past the end: the end stays, and the two swap names.
    fireEvent.pointerDown(grip("start"), { button: 0, clientX: atSec(1), pointerId: 2 });
    fireEvent.pointerMove(grip("start"), { clientX: atSec(6), pointerId: 2 });
    fireEvent.pointerUp(grip("start"), { clientX: atSec(6), pointerId: 2 });
    expect(placeNow()).toMatchObject({ compositionId: "comp", tUs: 4.5 * S, endTUs: 6 * S });
    expect(useTackComposeStore.getState().pick).toBe(pick);
  });

  it("make a point of a range when one end meets the other, and pull a point open again", () => {
    drawn();
    setup();
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(1), pointerId: 1 });
    fireEvent.pointerUp(grip("end"), { clientX: atSec(1), pointerId: 1 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: null });
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(1), pointerId: 2 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(0.5), pointerId: 2 });
    fireEvent.pointerUp(grip("end"), { clientX: atSec(0.5), pointerId: 2 });
    expect(placeNow()).toMatchObject({ tUs: 0.5 * S, endTUs: 1 * S });
  });

  it("snap the moving end to a clip edge in reach, and show it in the snap colour", () => {
    drawn();
    setup({ snapTracks: CLIP_TRACKS, snapEnabled: true });
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(4) + 3, pointerId: 1 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 4 * S });
    const edges = screen.getAllByTestId("timeline-tack-draft-edge");
    expect(edges.map((el) => el.dataset.snapped ?? null)).toEqual([null, "true"]);
    fireEvent.pointerUp(grip("end"), { clientX: atSec(4) + 3, pointerId: 1 });
    expect(screen.getAllByTestId("timeline-tack-draft-edge").some((el) => el.dataset.snapped)).toBe(false);
  });

  it("put the range back on Escape mid-drag, and keep the draft", () => {
    drawn();
    setup();
    fireEvent.pointerDown(grip("start"), { button: 0, clientX: atSec(1), pointerId: 1 });
    fireEvent.pointerMove(grip("start"), { clientX: atSec(2), pointerId: 1 });
    // Taken before anything under the window reads it: the card would drop
    // the draft on it.
    const seen = vi.fn();
    document.body.addEventListener("keydown", seen);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.body.dispatchEvent(escape); });
    document.body.removeEventListener("keydown", seen);
    expect(seen).not.toHaveBeenCalled();
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });
    // The drag is over: the pointer moving on changes nothing.
    fireEvent.pointerMove(grip("start"), { clientX: atSec(2.5), pointerId: 1 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });
  });

  it("give the keyboard back to the words when let go, the press having taken it to the timeline", () => {
    drawn();
    setup();
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(4), pointerId: 1 });
    expect(useTackComposeStore.getState().toWords).toBe(0);
    fireEvent.pointerUp(grip("end"), { clientX: atSec(4), pointerId: 1 });
    expect(useTackComposeStore.getState().toWords).toBeGreaterThan(0);
  });

  it("end a drag the grip did not see end: N arming or the window losing the focus puts the range back", () => {
    drawn();
    setup();
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 1 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(5), pointerId: 1 });
    act(() => armTackDrag());
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });
    // No drag is left listening: Escape now only disarms N.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ dragArmed: false, place: { tUs: 1 * S, endTUs: 3 * S } });
    expect(screen.getAllByTestId("timeline-tack-draft-edge").some((el) => el.dataset.snapped)).toBe(false);

    fireEvent.pointerDown(grip("start"), { button: 0, clientX: atSec(1), pointerId: 2 });
    fireEvent.pointerMove(grip("start"), { clientX: atSec(2), pointerId: 2 });
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });
    fireEvent.pointerMove(grip("start"), { clientX: atSec(2.5), pointerId: 2 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });

    // A pointer the system took away: the range goes back, the keyboard to the words.
    const toWords = useTackComposeStore.getState().toWords;
    fireEvent.pointerDown(grip("end"), { button: 0, clientX: atSec(3), pointerId: 3 });
    fireEvent.pointerMove(grip("end"), { clientX: atSec(4), pointerId: 3 });
    fireEvent.pointerCancel(grip("end"), { pointerId: 3 });
    expect(placeNow()).toMatchObject({ tUs: 1 * S, endTUs: 3 * S });
    expect(useTackComposeStore.getState().toWords).toBeGreaterThan(toWords);
  });

  it("give way to a new range N is drawing: one fill on screen, the band kept as the card's anchor", () => {
    drawn();
    setup();
    act(() => armTackDrag());
    // Armed, before the press: the draft still shows where it is.
    fireEvent.pointerMove(layer()!, { clientX: atSec(2) });
    expect(screen.getByTestId("timeline-tack-draft").style.visibility).toBe("");
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(2), pointerId: 1 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(5), pointerId: 1 });
    expect(screen.getByTestId("timeline-tack-draft").style.visibility).toBe("hidden");
    expect(screen.queryAllByTestId("timeline-tack-draft-edge")).toEqual([]);
    expect(useTackComposeStore.getState().anchor).toBe(screen.getByTestId("timeline-tack-draft"));
    fireEvent.pointerUp(layer()!, { clientX: atSec(5), pointerId: 1 });
    expect(placeNow()).toMatchObject({ tUs: 2 * S, endTUs: 5 * S });
    expect(screen.getByTestId("timeline-tack-draft").style.visibility).toBe("");
    expect(screen.getAllByTestId("timeline-tack-draft-edge")).toHaveLength(2);
  });

  it("stay with their words when N is given up before a new range is drawn, and go when one is", () => {
    drawn();
    act(() => useTackComposeStore.setState({ text: "hold it" }));
    setup();
    act(() => armTackDrag());
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(4), pointerId: 1 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(6), pointerId: 1 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ place: { tUs: 1 * S, endTUs: 3 * S }, text: "hold it" });
    act(() => armTackDrag());
    fireEvent.pointerDown(layer()!, { button: 0, clientX: atSec(4), pointerId: 2 });
    fireEvent.pointerMove(layer()!, { clientX: atSec(6), pointerId: 2 });
    fireEvent.pointerUp(layer()!, { clientX: atSec(6), pointerId: 2 });
    expect(useTackComposeStore.getState()).toMatchObject({ place: { tUs: 4 * S, endTUs: 6 * S }, text: "" });
  });

  it("take the pointer from the ruler down, leaving the ruler to the playhead, and not while N is armed", () => {
    drawn();
    setup();
    for (const end of ["start", "end"] as const) {
      expect(grip(end).style.top).toBe(`${RULER_HEIGHT_PX}px`);
      expect(grip(end).style.bottom).toBe("0px");
    }
    act(() => armTackDrag());
    expect(screen.queryAllByTestId("timeline-tack-draft-grip")).toEqual([]);
    act(() => disarmTackDrag());
  });
});
