// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import "../i18n";
import type { Change, ChangedRange, ReviewView } from "../../shared/review";
import type { LayerSummary, TrackSummary } from "../ipc";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { useAgentActivity } from "../agent/activityStore";
import type { TackView } from "../../shared/agent-activity";
import { usePlayheadStore } from "../state/playheadStore";
import { resetReviewForTests, useReview } from "../agent/reviewStore";
import { buildReviewHighlight } from "../agent/reviewHighlight";
import { useProjectStore } from "../state/projectStore";
import { clearLayerSelection, layerIdsOf, currentSelection } from "../state/selectionStore";
import { ROOT_ID, compositionFixture, groupLayerFixture, summaryFixture } from "../testing/summaryFixture";
import { Timeline } from "./Timeline";
import { mergeCuts } from "./ReviewMarks";
import { uiPixels } from "../settings/layoutTheme";
import { UI_METRICS } from "../settings/uiMetrics";
import { rangeKey, selectChange, selectTack, setReviewFocus, setReviewHover, useReviewFocus } from "../agent/reviewFocus";
import { DEFAULT_PX_PER_SEC, headerColumnPx, RULER_HEIGHT_PX, timeMarkBoxPx } from "./geometry";

// The changes' clip decorations (ADR 0115) are paint inside boxes that
// already exist: turning them on must not move or size a clip or a lane, and
// must not take a press from the clip under them.

const ipc = vi.hoisted(() => ({
  viewStateGet: vi.fn().mockResolvedValue({ composition_tabs: [], active_composition_id: null, track_heights: {}, expanded_tracks: [] }),
  viewStateSet: vi.fn().mockResolvedValue(undefined),
  logEmit: vi.fn().mockResolvedValue(undefined),
  reviewView: vi.fn().mockRejectedValue(new Error("no backend")),
}));
vi.mock("../ipc", async (importOriginal) => ({ ...(await importOriginal<typeof import("../ipc")>()), ...ipc }));
if (typeof window !== "undefined" && !window.PointerEvent) {
  (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;
}

const S = 1_000_000;
const clip = (id: string, s: number, e: number): LayerSummary => ({
  id, label: id, t_start_us: s, t_end_us: e, kind: "Color", color_hint: "#4488cc", enabled: true, locked: false,
  params: { kind: "Color", color: { mode: "Static", value: { r: 0, g: 0, b: 0, a: 1 } }, width: 1920, height: 1080 }, effects: [],
});
const group = groupLayerFixture({ id: "group-clip", compositionId: "grp", tStartUs: 6 * S, tEndUs: 8 * S });
const track: TrackSummary = {
  id: "track-1", kind: "Video", label: "V1", enabled: true, locked: false, muted: false, solo: false, role: "a-roll", transient: false,
  layers: [clip("added", 0, S), clip("edited", S, 2 * S), clip("moved", 2 * S, 3 * S), clip("shifted", 4 * S, 5 * S), group],
};
const other: TrackSummary = { ...track, id: "track-2", role: null, label: "V2", layers: [] };
const change = (patch: Partial<Change> & Pick<Change, 'id'>): Change => ({
  class: "added", details: [], composition_id: ROOT_ID, ranges: [], ...patch,
});
const view: ReviewView = {
  version: { session: 1, revision: 1, baseline_revision: 1 }, content_revision: 1, has_baseline: true,
  unreviewed: [
    change({ id: "Layer:added" }),
    change({ id: "Layer:edited", class: "modified" }),
    change({ id: "Layer:moved", class: "modified" }),
    change({ id: "Layer:shifted", class: "modified" }),
    change({ id: "Layer:gone", class: "removed", before_ranges: [{ composition_id: ROOT_ID, track_id: "track-2", t_start_us: 3 * S, t_end_us: 4 * S }] }),
    change({ id: "Layer:inner", composition_id: "grp" }),
  ],
  decorations: [{ layer_id: "group-clip", composition_id: ROOT_ID, t_start_us: 6 * S, t_end_us: 8 * S, change_ids: ["Layer:inner"] }],
  ranges: [],
};

function renderTimeline() {
  return render(
    <Timeline compositionId={null} tracks={[track, other]} links={[]} transitions={[]} durationUs={10 * S}
      fpsNum={30} fpsDen={1} bladeMode={false} media={[]} readinessOf={() => ({ ready: true })}
      onExitBlade={vi.fn()} onSeek={vi.fn()} onMutated={vi.fn().mockResolvedValue(undefined)} />,
  );
}
const q = (c: HTMLElement, sel: string) => [...c.querySelectorAll<HTMLElement>(sel)];
/** Every clip block's and lane's box, as the decorations must leave them. */
const geometry = (c: HTMLElement) => ({
  blocks: q(c, "[data-layer-id]").map((b) => [b.dataset.layerId, b.style.left, b.style.top, b.style.width, b.style.height, b.className]),
  lanes: q(c, '[data-testid="track-lane"]').map((l) => [l.dataset.trackId, l.style.height, l.className]),
});

beforeEach(() => {
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockReturnValue(headerColumnPx() + 10 * DEFAULT_PX_PER_SEC);
  resetReviewForTests();
  clearLayerSelection();
  useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AllTracks" } }));
  useProjectStore.getState().apply(summaryFixture({
    root: { tracks: [track, other], duration_us: 10 * S },
    groups: [compositionFixture({ id: "grp", duration_us: 2 * S })],
  }));
  useAgentActivity.setState({ tacksShown: true, changesShown: true });
  useReview.getState().apply(view);
  return () => width.mockRestore();
});
afterEach(() => { cleanup(); resetReviewForTests(); });

describe("Review clip decorations", () => {
  it("marks added and modified clips — a move or a translation is a modification — ghosts the removed one on its surviving track, badges the Group", () => {
    const { container } = renderTimeline();
    const marks = Object.fromEntries(q(container, '[data-testid="review-clip-mark"]').map((m) => [m.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId, m.dataset.reviewMark]));
    expect(marks).toEqual({ added: "added", edited: "modified", moved: "modified", shifted: "modified" });
    const ghosts = q(container, '[data-testid="review-ghost"]');
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]!.closest<HTMLElement>('[data-testid="track-lane"]')!.dataset.trackId).toBe("track-2");
    // At its baseline place: starts at 3 s and lasts 1 s, whatever the zoom.
    const [left, width] = [parseFloat(ghosts[0]!.style.left), parseFloat(ghosts[0]!.style.width)];
    expect(width).toBeGreaterThan(0);
    expect(left).toBeCloseTo(3 * width);
    const badge = q(container, '[data-testid="review-group-badge"]');
    expect(badge).toHaveLength(1);
    expect(badge[0]!.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId).toBe("group-clip");
    expect(badge[0]!.textContent).toBe("1");
    expect(badge[0]!.getAttribute("aria-label")).toBe("Contains 1 unreviewed change");
  });

  it("counting a selected activity's changes, the Group badge does not call them unreviewed", () => {
    const { container } = renderTimeline();
    act(() => useReview.setState({ activity: {
      activityId: "a", historyIds: ["op"], effect: "applied", status: "ready", reverted: false, count: 1,
      highlight: buildReviewHighlight([view.unreviewed[5]!], view.decorations),
    } }));
    const [badge] = q(container, '[data-testid="review-group-badge"]');
    expect(badge!.getAttribute("aria-label")).toBe("Contains 1 change");
  });

  it("never takes pointer events and never changes clip or lane geometry", () => {
    const { container } = renderTimeline();
    const decorated = geometry(container);
    const paints = q(container, '[data-testid="review-clip-mark"], [data-testid="review-ghost"], [data-testid="review-group-badge"]');
    expect(paints.length).toBe(6);
    // A ghost takes the click (it focuses its change) and nothing else — see
    // "a ghost click focuses its change".
    for (const p of paints) if (p.dataset.testid !== "review-ghost") expect(p.className.split(/\s+/)).toContain("pointer-events-none");
    act(() => useAgentActivity.setState({ changesShown: false }));
    expect(q(container, '[data-testid="review-clip-mark"], [data-testid="review-ghost"], [data-testid="review-group-badge"]')).toHaveLength(0);
    expect(geometry(container)).toEqual(decorated);
    // A change focused from the list shows anyway: asked for, not standing.
    act(() => selectChange("Layer:edited"));
    expect(q(container, '[data-testid="review-clip-mark"]').map((m) => m.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId)).toEqual(["edited"]);
    act(() => selectChange("Layer:gone"));
    expect(q(container, '[data-testid="review-ghost"]').map((g) => g.dataset.changeId)).toEqual(["Layer:gone"]);
    expect(q(container, '[data-testid="review-clip-mark"]')).toHaveLength(0);
  });

  it("a press on a decorated clip still selects that clip", () => {
    const { container } = renderTimeline();
    const mark = q(container, '[data-testid="review-clip-mark"]').find((m) => m.dataset.reviewMark === "modified")!;
    fireEvent.pointerDown(mark, { button: 0, pointerId: 1, clientX: 150, clientY: 10 });
    fireEvent.pointerUp(mark, { button: 0, pointerId: 1, clientX: 150, clientY: 10 });
    expect([...layerIdsOf(currentSelection())]).toEqual(["edited"]);
  });

  it("approval removes every highlight in the same update", () => {
    const { container } = renderTimeline();
    act(() => { useReview.getState().apply({ ...view, version: { ...view.version, baseline_revision: 2 }, unreviewed: [] }); });
    expect(q(container, '[data-testid="review-clip-mark"], [data-testid="review-ghost"], [data-testid="review-group-badge"]')).toHaveLength(0);
  });

  describe("a mark is as loud as the film difference it plays in", () => {
    const range = (ids: string[], patch: Partial<ChangedRange> = {}): ChangedRange => ({
      composition_id: ROOT_ID, class: "modified", t_start_us: 0, t_end_us: 5 * S, before_start_us: 0, before_end_us: 5 * S,
      change_ids: ids as ChangedRange["change_ids"], ...patch,
    });
    // "shifted" slid with a ripple: the range over its stretch names others.
    const weighed: ReviewView = { ...view, version: { ...view.version, revision: 2 }, ranges: [
      range(["Layer:added"], { class: "added" }), range(["Layer:edited"]), range(["Layer:moved"], { only: "sync", sync_offset_us: 2 * S }),
    ] };
    const weights = (c: HTMLElement) => Object.fromEntries(q(c, '[data-testid="review-clip-mark"]').map((m) => [m.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId, m.dataset.reviewWeight]));
    const block = (c: HTMLElement, id: string) => c.querySelector<HTMLElement>(`[data-layer-id="${id}"]`)!;

    it("is full where a range lists its change, soft where only a loose sync range does, quiet where none does", () => {
      act(() => { useReview.getState().apply(weighed); });
      const { container } = renderTimeline();
      expect(weights(container)).toEqual({ added: "full", edited: "full", moved: "soft", shifted: "quiet" });
    });

    it("its clip's tooltip says how little plays differently, a full one nothing more", () => {
      act(() => { useReview.getState().apply(weighed); });
      const { container } = renderTimeline();
      expect(block(container, "shifted").title).toContain("plays the same");
      expect(block(container, "moved").title).toContain("out of sync only");
      expect(block(container, "edited").title).not.toMatch(/plays the same|out of sync only/);
    });

    it("a quiet clip focused is still the one pointed at, and the others still step back", () => {
      act(() => { useReview.getState().apply(weighed); });
      const { container } = renderTimeline();
      act(() => selectChange("Layer:shifted"));
      const mark = (id: string) => block(container, id).querySelector<HTMLElement>('[data-testid="review-clip-mark"]')!;
      expect(block(container, "shifted").querySelector('[data-testid="review-focus-outline"]')).not.toBeNull();
      expect([mark("shifted").dataset.reviewWeight, mark("shifted").dataset.pointed, mark("shifted").dataset.recede]).toEqual(["quiet", "true", undefined]);
      expect(mark("edited").dataset.recede).toBe("true");
    });
  });
});

describe("Review focus on the editor timeline", () => {
  const tack = (patch: Partial<TackView> = {}): TackView => ({
    id: "t1", session_id: null, connection_id: "c", client: "C", activity_id: "a", author: "agent", seen_at: null, replies: [], awaiting: "user", kind: "issue", label: "Pause", body: "", status: "open",
    range: { composition_id: ROOT_ID, t_us: S, end_t_us: 2 * S }, created_at: "",
    composition_id: ROOT_ID, t_us: S, end_t_us: 2 * S, outdated: false, follows: { layer_id: "edited", src_us: 0, t_us: S }, ...patch,
  });
  beforeEach(() => {
    useAgentActivity.setState({
      snapshot: { workspace_id: "w", revision: 1, session: null, sessions: [], activities: [], evicted: 0, lock_reason: null, checkpoints: [], tacks: [tack()] },
      tab: "activity",
    });
    useReviewFocus.setState({ focus: null, hover: null });
  });
  const washes = (c: HTMLElement) => q(c, '[data-testid="review-focus-wash"]');
  const outlines = (c: HTMLElement) => Object.fromEntries(q(c, '[data-testid="review-focus-outline"]').map((o) => [o.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId, o.dataset.focus]));

  it("a focused tack washes its range as one column on the Time mark overlay, and rings the clip it follows", () => {
    const { container } = renderTimeline();
    const before = geometry(container);
    act(() => selectTack("t1"));
    // One box from the ruler's foot down, not a piece per row: the rows'
    // pieces stepped against each other at their edges.
    const [w, ...rest] = washes(container);
    expect(rest).toHaveLength(0);
    expect(w!.closest('[data-testid="timeline-time-mark-overlay"]')).not.toBeNull();
    expect([w!.dataset.kind, w!.style.top]).toEqual(["tack", `${RULER_HEIGHT_PX}px`]);
    expect(w!.className.split(/\s+/)).toContain("bottom-0");
    // Exactly its span, as the ruler's band and the clips sit: no end mark's
    // width past it.
    expect([parseFloat(w!.style.left), parseFloat(w!.style.width)]).toEqual([DEFAULT_PX_PER_SEC, DEFAULT_PX_PER_SEC]);
    expect(outlines(container)).toEqual({ edited: "tack" });
    expect(geometry(container)).toEqual(before);
  });

  it("a point tack is a line, and the switches off leave a focused one's line and ring", () => {
    useAgentActivity.setState((s) => ({ snapshot: { ...s.snapshot!, tacks: [tack({ end_t_us: null })] } }));
    const { container } = renderTimeline();
    act(() => selectTack("t1"));
    // One line down the timeline, and the ring on the clip it follows, before the switch.
    expect(washes(container)).toHaveLength(1);
    expect(washes(container)[0]!.dataset.point).toBe("true");
    expect(outlines(container)).toEqual({ edited: "tack" });
    // Both switches off: a focus was asked for, so its line and ring stay.
    act(() => useAgentActivity.setState({ tacksShown: false, changesShown: false }));
    expect(washes(container)).toHaveLength(1);
    expect(outlines(container)).toEqual({ edited: "tack" });
  });

  it("a focused change rings its clips and washes no stretch of the clock; the other marks step back", () => {
    useReview.getState().apply({ ...view, version: { ...view.version, revision: 2 },
      unreviewed: view.unreviewed.map((c) => (c.id === "Layer:edited" ? { ...c, ranges: [{ composition_id: ROOT_ID, track_id: null, t_start_us: S, t_end_us: 2 * S }] } : c)) });
    const { container } = renderTimeline();
    act(() => selectChange("Layer:edited"));
    expect(outlines(container)).toEqual({ edited: "change" });
    expect(washes(container)).toHaveLength(0);
    const recede = Object.fromEntries(q(container, '[data-testid="review-clip-mark"]').map((m) => [m.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId, m.dataset.recede ?? null]));
    expect(recede).toEqual({ added: "true", edited: null, moved: "true", shifted: "true" });
    expect(q(container, '[data-testid="review-ghost"]')[0]!.dataset.recede).toBe("true");
  });

  it("a hovered change row rings its clips thinly; a focused removal rings its ghost", () => {
    const { container } = renderTimeline();
    // The hovered row is in the Changes tab.
    act(() => useAgentActivity.setState({ tab: "changes" }));
    act(() => setReviewHover({ kind: "change", source: "review", id: "Layer:shifted" }));
    expect(outlines(container)).toEqual({ shifted: "hover" });
    expect(washes(container)).toHaveLength(0);
    act(() => selectChange("Layer:gone"));
    const ghost = q(container, '[data-testid="review-ghost"]')[0]!;
    expect([ghost.dataset.focus, ghost.dataset.recede]).toEqual(["change", undefined]);
  });

  it("a pointed-at ghost lifts over the clips as an edge that takes no press; otherwise it sits under them and takes the click", () => {
    // A ripple closed up over it: a current clip occupies its baseline place.
    const covered = { ...other, layers: [clip("closed-up", 3 * S, 4 * S)] };
    const { container } = render(
      <Timeline compositionId={null} tracks={[track, covered]} links={[]} transitions={[]} durationUs={10 * S}
        fpsNum={30} fpsDen={1} bladeMode={false} media={[]} readinessOf={() => ({ ready: true })}
        onExitBlade={vi.fn()} onSeek={vi.fn()} onMutated={vi.fn().mockResolvedValue(undefined)} />,
    );
    const ghost = () => q(container, '[data-testid="review-ghost"]')[0]!;
    expect(ghost().dataset.raised).toBeUndefined();
    expect(ghost().className.split(/\s+/)).toEqual(expect.arrayContaining(["cursor-pointer"]));
    expect(ghost().className).not.toContain("z-[3]");
    act(() => useAgentActivity.setState({ tab: "changes" }));
    act(() => setReviewHover({ kind: "change", source: "review", id: "Layer:gone" }));
    expect(ghost().dataset.raised).toBe("true");
    act(() => setReviewHover(null));
    act(() => selectChange("Layer:gone"));
    expect(ghost().dataset.raised).toBe("true");
    expect(ghost().className.split(/\s+/)).toEqual(expect.arrayContaining(["pointer-events-none", "z-[3]"]));
    // Focused, it is named in its corner — the removed twin of a move's "before" box —
    // and nothing washes over the clip now there: that would say it was removed.
    expect(ghost().textContent).toBe("Removed 3.0 – 4.0 s");
    expect(q(container, '[data-testid="review-focus-wash"]')).toHaveLength(0);
    act(() => setReviewHover({ kind: "change", source: "review", id: "Layer:gone" }));
    act(() => setReviewFocus(null));
    expect(ghost().textContent).toBe("");
    // The clip it lies over keeps its press.
    const block = q(container, '[data-layer-id="closed-up"]')[0]!;
    fireEvent.pointerDown(block, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(block, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.click(block);
    expect([...layerIdsOf(currentSelection())]).toEqual(["closed-up"]);
  });

  it("a removal shows a lane-top edge over the clips across its baseline stretch, but for while it is focused; it takes no press", () => {
    const { container } = renderTimeline();
    const [edge] = q(container, '[data-testid="review-ghost-edge"]');
    const ghost = q(container, '[data-testid="review-ghost"]')[0]!;
    expect(edge!.closest<HTMLElement>('[data-testid="track-lane"]')!.dataset.trackId).toBe("track-2");
    expect([edge!.style.left, edge!.style.width]).toEqual([ghost.style.left, ghost.style.width]);
    expect(edge!.className.split(/\s+/)).toEqual(expect.arrayContaining(["pointer-events-none", "top-0", "z-[3]"]));
    // Another change focused: it steps back with the other marks.
    act(() => selectChange("Layer:edited"));
    expect(edge!.dataset.recede).toBe("true");
    // Focused itself, its named box says it once.
    act(() => selectChange("Layer:gone"));
    expect(q(container, '[data-testid="review-ghost-edge"]')).toHaveLength(0);
    act(() => setReviewFocus(null));
    expect(q(container, '[data-testid="review-ghost-edge"]')).toHaveLength(1);
  });

  it("a removed clip's footprint washes nothing while its own lane shows its ghost; with that lane gone it washes the column", () => {
    const { container } = renderTimeline();
    act(() => selectChange("Layer:gone"));
    expect(washes(container)).toHaveLength(0);
    const gone = { ...view.unreviewed[4]!, before_ranges: [{ composition_id: ROOT_ID, track_id: "no-such-track", t_start_us: 3 * S, t_end_us: 4 * S }] };
    act(() => { useReview.getState().apply({ ...view, version: { ...view.version, revision: 3 }, unreviewed: [gone] }); });
    expect(washes(container).map((w) => w.dataset.historical)).toEqual(["true"]);
  });

  it("under an activity's highlight a ghost says where the clip was before that call", () => {
    const { container } = renderTimeline();
    expect(q(container, '[data-testid="review-ghost"]')[0]!.title).toContain("baseline position");
    act(() => useReview.setState({ activity: { activityId: "a", historyIds: [], effect: null, status: "ready", reverted: false, count: 1,
      highlight: buildReviewHighlight([view.unreviewed[4]!], []) } as never }));
    expect(q(container, '[data-testid="review-ghost"]')[0]!.title).toBe("Removed clip, position before this call 00:00:03:00 – 00:00:04:00");
  });

  it("a ghost click focuses its change; a clip click selects that clip and lets the focus go", () => {
    const { container } = renderTimeline();
    fireEvent.click(q(container, '[data-testid="review-ghost"]')[0]!);
    expect(useAgentActivity.getState().tab).toBe("changes");
    expect(useReviewFocus.getState().focus).toEqual({ kind: "change", source: "review", id: "Layer:gone" });
    const block = q(container, '[data-layer-id="added"]')[0]!;
    fireEvent.pointerDown(block, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(block, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.click(block);
    expect([...layerIdsOf(currentSelection())]).toEqual(["added"]);
    expect(useReviewFocus.getState().focus).toBeNull();
  });

  it("brings a focused range into view by scrolling, never by moving the playhead", () => {
    const { container, getByTestId } = renderTimeline();
    const viewport = getByTestId("timeline-track-viewport");
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 300 });
    const playhead = usePlayheadStore.getState();
    act(() => selectChange("Layer:shifted"));
    // The change has no range; nothing to reveal, nothing moved.
    expect(viewport.scrollLeft).toBe(0);
    act(() => selectChange("Layer:gone"));
    // A removal has no current range: what it reveals is its baseline footprint, its ghost.
    expect(washes(container)).toHaveLength(0);
    const wash = q(container, '[data-testid="review-ghost"]')[0]!;
    const [left, width] = [parseFloat(wash.style.left), parseFloat(wash.style.width)];
    expect(viewport.scrollLeft).toBeGreaterThan(0);
    expect(viewport.scrollLeft).toBeLessThanOrEqual(left);
    expect(viewport.scrollLeft + viewport.clientWidth).toBeGreaterThan(left + width);
    expect(usePlayheadStore.getState()).toBe(playhead);
  });

  it("a focused change dims every other clip; a press elsewhere on the lanes ends the focus, one on its clip keeps it", () => {
    const { container } = renderTimeline();
    const dimmed = () => q(container, '[data-testid="review-spotlight-dim"]').map((d) => d.closest<HTMLElement>("[data-layer-id]")!.dataset.layerId).sort();
    expect(dimmed()).toEqual([]);
    act(() => selectChange("Layer:moved"));
    expect(dimmed()).toEqual(["added", "edited", "group-clip", "shifted"]);
    // A tack's focus or a hover dims nothing.
    act(() => useReviewFocus.setState({ focus: null, hover: { kind: "change", source: "review", id: "Layer:moved" } }));
    expect(dimmed()).toEqual([]);
    act(() => useReviewFocus.setState({ hover: null }));
    act(() => selectChange("Layer:moved"));
    fireEvent.pointerDown(q(container, '[data-layer-id="moved"]')[0]!);
    expect(useReviewFocus.getState().focus).toEqual({ kind: "change", source: "review", id: "Layer:moved" });
    fireEvent.pointerDown(q(container, '[data-layer-id="added"]')[0]!);
    expect(useReviewFocus.getState().focus).toBeNull();
    expect(dimmed()).toEqual([]);
    act(() => selectChange("Layer:moved"));
    fireEvent.pointerDown(q(container, '[data-testid="track-lane"]')[0]!);
    expect(useReviewFocus.getState().focus).toBeNull();
    // A focused tack also releases on a press elsewhere on the lanes, keeping focus on its followed clip.
    act(() => selectTack("t1"));
    fireEvent.pointerDown(q(container, '[data-layer-id="edited"]')[0]!);
    expect(useReviewFocus.getState().focus).toEqual({ kind: "tack", id: "t1" });
    fireEvent.pointerDown(q(container, '[data-testid="track-lane"]')[0]!);
    expect(useReviewFocus.getState().focus).toBeNull();
  });
});

describe("Changed ranges on the ruler", () => {
  // The Review lane exists once an agent session has run, and the ranges with it.
  const ranged: ReviewView = {
    ...view, version: { ...view.version, revision: 3 }, content_revision: 3,
    ranges: [
      { composition_id: ROOT_ID, class: "modified", t_start_us: S, t_end_us: 2 * S, before_start_us: S, before_end_us: 2 * S, change_ids: ["Layer:edited"] },
      { composition_id: ROOT_ID, class: "removed", t_start_us: 3 * S, t_end_us: 3 * S, before_start_us: 3 * S, before_end_us: 4 * S, change_ids: ["Layer:gone"] },
    ],
  };
  beforeEach(() => {
    useAgentActivity.setState({
      snapshot: { workspace_id: "w", revision: 1, session: null, sessions: [{ id: "s1", reason: "Tighten" } as never], activities: [], evicted: 0, lock_reason: null, checkpoints: [], tacks: [] },
    });
    useReviewFocus.setState({ focus: null, hover: null });
    useReview.getState().apply(ranged);
  });
  const painted = (c: HTMLElement) => q(c, '[data-testid="timeline-ruler-range"]');

  it("paints on the ruler row, not in the Review lane, and follows the Changes switch, not the Tacks one", () => {
    const { container } = renderTimeline();
    const ranges = painted(container);
    expect(ranges.map((r) => [r.dataset.changeClass, r.dataset.cut ?? null])).toEqual([["modified", null], ["removed", "true"]]);
    const lane = container.querySelector('[data-testid="timeline-review-lane"]')!;
    for (const r of ranges) expect(lane.contains(r)).toBe(false);
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;
    expect(ranges[0]!.parentElement!.parentElement).toBe(ruler.parentElement);
    act(() => useAgentActivity.setState({ tacksShown: false }));
    expect(painted(container)).toHaveLength(2);
    act(() => useAgentActivity.setState({ tacksShown: true, changesShown: false }));
    expect(painted(container)).toHaveLength(0);
    // The focused range shows with it off, alone.
    act(() => selectChange("Layer:gone"));
    expect(painted(container).map((r) => r.dataset.changeClass)).toEqual(["removed"]);
  });

  it("a press on a range scrubs as the bare ruler does and focuses nothing; a double press focuses the range", () => {
    const onSeek = vi.fn();
    const { container } = render(
      <Timeline compositionId={null} tracks={[track, other]} links={[]} transitions={[]} durationUs={10 * S}
        fpsNum={30} fpsDen={1} bladeMode={false} media={[]} readinessOf={() => ({ ready: true })}
        onExitBlade={vi.fn()} onSeek={onSeek} onMutated={vi.fn().mockResolvedValue(undefined)} />,
    );
    const [range] = painted(container);
    fireEvent.pointerDown(range!, { button: 0, clientX: 200 });
    fireEvent.pointerUp(window, { clientX: 200 });
    fireEvent.click(range!);
    expect(onSeek).toHaveBeenCalled();
    expect(useReviewFocus.getState().focus).toBeNull();
    fireEvent.doubleClick(range!);
    expect(useReviewFocus.getState().focus).toMatchObject({ kind: "range", id: rangeKey(ranged.ranges[0]!), step: null });
    // Selected as itself; its clips outlined, the rest receding.
    expect(painted(container).map((r) => r.dataset.selected ?? null)).toEqual(["true", null]);
    const outlined = q(container, '[data-testid="review-focus-outline"]').map((o) => o.closest<HTMLElement>("[data-layer-id]")?.dataset.layerId);
    expect(outlined).toEqual(["edited"]);
  });

  it("a right press focuses the range before the ruler's menu opens, so its rows act on it", () => {
    const { container } = renderTimeline();
    const cut = painted(container)[1]!;
    fireEvent.contextMenu(cut, { clientX: 300, clientY: 10 });
    expect(useReviewFocus.getState().focus).toMatchObject({ kind: "range", id: rangeKey(ranged.ranges[1]!) });
  });

  it("a focused cut point's ▼ shares its centre with the focus's line under it", () => {
    const { container } = renderTimeline();
    fireEvent.doubleClick(painted(container)[1]!);
    const cut = painted(container)[1]!;
    const [line] = q(container, '[data-testid="review-focus-wash"]');
    expect(line!.dataset.point).toBe("true");
    const cutCentre = parseFloat(cut.style.left) + parseFloat(cut.style.borderLeftWidth);
    expect(parseFloat(cut.style.borderLeftWidth)).toBe(parseFloat(cut.style.borderRightWidth));
    expect(cutCentre).toBeCloseTo(parseFloat(line!.style.left) + parseFloat(line!.style.width) / 2);
  });

  it("a change points at the ranges it makes differ, never at one it plays the same in", () => {
    // "edited" causes the first and last; the middle one plays it the same,
    // made by "moved".
    const at = (start: number, patch: Partial<ChangedRange>): ChangedRange => ({
      composition_id: ROOT_ID, class: "modified", t_start_us: start, t_end_us: start + S, before_start_us: start, before_end_us: start + S,
      change_ids: ["Layer:edited"], ...patch,
    });
    const [first, middle, last] = [at(S, {}), at(3 * S, { change_ids: ["Layer:edited", "Layer:moved"], same_ids: ["Layer:edited"] }), at(5 * S, {})];
    useReview.getState().apply({ ...ranged, version: { ...ranged.version, revision: 4 }, content_revision: 4, ranges: [first!, middle!, last!] });
    useAgentActivity.setState({ tab: "changes" });
    const { container } = renderTimeline();
    const flags = (key: "hovered" | "selected") => painted(container).map((r) => r.dataset[key] ?? null);

    act(() => setReviewHover({ kind: "change", source: "review", id: "Layer:edited" }));
    expect(flags("hovered")).toEqual(["true", null, "true"]);
    // With its range open, a row of it raises no band: the range already
    // washes, and its badges name the others.
    act(() => setReviewFocus({ kind: "range", source: "review", id: rangeKey(first!), range: first!, step: null }));
    expect(flags("hovered")).toEqual([null, null, null]);
    // A badge raises the one range it names.
    act(() => setReviewHover({ kind: "range", source: "review", id: rangeKey(last!), range: last!, step: "Layer:edited" }));
    expect(flags("hovered")).toEqual([null, null, "true"]);

    // Focused, it selects the same ranges, and only those show with the
    // Changes switch off.
    act(() => { setReviewHover(null); selectChange("Layer:edited"); });
    expect(flags("selected")).toEqual(["true", null, "true"]);
    act(() => useAgentActivity.setState({ changesShown: false }));
    expect(flags("selected")).toEqual(["true", "true"]);
  });

  it("marks a range out of sync by how it reads, its onset glyph only where it has room", () => {
    const sync = { class: "modified", source: "review", sync_offset_us: 2 * S, sound_lag_us: 2 * S, sound_role: "music" } as const;
    useReview.getState().apply({
      ...ranged, version: { ...ranged.version, revision: 4 }, content_revision: 4,
      ranges: [
        { ...sync, change_ids: ["Layer:edited"], composition_id: ROOT_ID, t_start_us: 2 * S, t_end_us: 6 * S, before_start_us: 2 * S, before_end_us: 6 * S, only: "sync" },
        { ...sync, change_ids: ["Layer:edited"], composition_id: ROOT_ID, t_start_us: 7 * S, t_end_us: 7 * S + 1, before_start_us: 7 * S, before_end_us: 7 * S + 1, only: "sync", sync_bound: true },
        { ...sync, change_ids: ["Layer:edited"], composition_id: ROOT_ID, t_start_us: 8 * S, t_end_us: 9 * S, before_start_us: 8 * S, before_end_us: 9 * S },
      ],
    });
    const { container } = renderTimeline();
    const ranges = painted(container);
    expect(ranges.map((r) => [r.dataset.sync, r.querySelector(".ruler-range-sync-glyph") !== null])).toEqual([
      ["loose", true], ["bound", false], ["mixed", true],
    ]);
    expect(ranges[0]!.title).toBe("Out of sync · 4.0 s · Music 2.0 s later than picture");
  });
});

describe("Pure change marks", () => {
  it("hangs a trim cut from the lane top on its Time mark, at its size, focusing its change and following the switch", () => {
    const trimmed = change({ id: "Layer:edited", class: "modified", ranges: [{ composition_id: ROOT_ID, track_id: "track-1", t_start_us: S, t_end_us: 2 * S }],
      details: [{ type: "trim", side: "start", delta_us: -S }, { type: "trim", side: "end", delta_us: -S }] });
    const extended = change({ id: "Layer:moved", class: "modified", details: [{ type: "trim", side: "end", delta_us: S }] });
    useReview.getState().apply({ ...view, version: { ...view.version, revision: 2 }, unreviewed: [trimmed, extended, view.unreviewed[4]!] });
    const { container } = renderTimeline();
    const before = geometry(container);
    const cuts = () => q(container, '[data-testid="review-cut"]');
    const marks = cuts();
    expect(marks).toHaveLength(2);
    const pxPerSec = parseFloat(q(container, '[data-layer-id="added"]')[0]!.style.width);
    const metrics = UI_METRICS.timeline.review.cutMark;
    marks.forEach((mark, i) => {
      expect(mark.closest('[data-layer-id]')).toBeNull();
      const lane = mark.closest<HTMLElement>('[data-testid="track-lane"]')!;
      expect(lane.dataset.trackId).toBe('track-1');
      // Centred on the Time mark at the cut, as the focus's line there is drawn.
      const line = timeMarkBoxPx((i + 1) * S, pxPerSec, window.devicePixelRatio);
      expect(parseFloat(mark.style.left) + parseFloat(mark.style.width) / 2).toBeCloseTo(line.left + line.width / 2);
      expect([parseFloat(mark.style.width), parseFloat(mark.style.height)]).toEqual([uiPixels(metrics.width), uiPixels(metrics.height)]);
      expect(mark.className.split(/\s+/)).toEqual(expect.arrayContaining(['top-0', 'z-[3]', 'cursor-pointer']));
      expect(mark.title).toBe('Modified: Cut 1.0 s from the start · Cut 1.0 s from the end');
      expect(mark.getAttribute('aria-label')).toBe(mark.title);
      for (const block of lane.querySelectorAll('[data-layer-id]')) {
        expect(block.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    });
    fireEvent.click(marks[0]!);
    expect(useAgentActivity.getState().tab).toBe('changes');
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'change', source: 'review', id: 'Layer:edited' });
    act(() => selectChange('Layer:gone'));
    expect(cuts()).toHaveLength(2);
    expect(cuts().every(m => m.dataset.recede === 'true')).toBe(true);
    act(() => useAgentActivity.setState({ changesShown: false }));
    expect(cuts()).toHaveLength(0);
    expect(geometry(container)).toEqual(before);
    act(() => useAgentActivity.setState({ changesShown: true }));
    expect(cuts()).toHaveLength(2);
    act(() => { useReview.getState().apply({ ...view, version: { ...view.version, revision: 3 }, unreviewed: [] }); });
    expect(cuts()).toHaveLength(0);
  });
  it("chains cuts closer than the merge distance at each zoom and draws a group at its first cut's frame", () => {
    const at = (tUs: number) => ({ changeId: `c${tUs}`, layerId: 'l', compositionId: ROOT_ID, trackId: 'track-1', tUs, kind: 'trim' as const });
    const list = [at(0), at(0.05 * S), at(0.1 * S), at(S)];
    expect(mergeCuts(list, 100, 6).map(g => [g.tUs, g.cuts.length])).toEqual([[0, 3], [S, 1]]);
    expect(mergeCuts(list, 200, 6).map(g => g.cuts.length)).toEqual([1, 1, 1, 1]);
  });
  it("shows baseline frames only for the focused entity and never inferred cuts", () => {
    const moved = change({ id: "Layer:moved", class: "modified", details: [{ type: "time", field: "start", from_us: 4 * S, to_us: 2 * S }],
      ranges: [{ composition_id: ROOT_ID, track_id: null, t_start_us: 2 * S, t_end_us: 3 * S }],
      before_ranges: [{ composition_id: ROOT_ID, track_id: "track-2", t_start_us: 4 * S, t_end_us: 5 * S }] });
    useReview.getState().apply({ ...view, version: { ...view.version, revision: 2 }, unreviewed: [moved] });
    const { container } = renderTimeline();
    expect(q(container, '[data-testid="review-was"]')).toHaveLength(0);
    act(() => selectChange("Layer:moved"));
    const frames = q(container, '[data-testid="review-was"]');
    expect(frames).toHaveLength(1);
    // Over the clip now in its place, as paint only, named as the place it was.
    expect(frames[0]!.className.split(/\s+/)).toEqual(expect.arrayContaining(["pointer-events-none", "z-[3]"]));
    expect(frames[0]!.textContent).toBe("Before 4.0 – 5.0 s");
    expect(frames[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(frames[0]!.closest<HTMLElement>('[data-testid="track-lane"]')!.dataset.trackId).toBe("track-2");
    expect(q(container, '[data-testid="review-cut"]')).toHaveLength(0);
    expect(q(container, '[data-layer-id="moved"]')[0]!.title).toContain("Start 4.0 → 2.0 s");
    act(() => setReviewFocus(null));
    expect(q(container, '[data-testid="review-was"]')).toHaveLength(0);
  });
});
