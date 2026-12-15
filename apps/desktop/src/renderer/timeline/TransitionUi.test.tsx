// @vitest-environment jsdom
// Timeline transition UI: chip render/selection/Delete, the chip's two-edge
// drag (spec D6), the cut context menu, and the insufficient-handle error
// surface. Geometry math is unit-tested in transitions.test.ts (+ the golden
// pair); this covers the wiring (same style as Timeline.interaction.test.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import "../i18n"; // initialize i18next so t(key) resolves in chrome
import type { LayerSummary, LinkSummary, TrackSummary, TransitionSummary } from "../ipc";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { setTimelineScrollLeftPx } from "../state/timelineScrollStore";
import { useShortcuts } from "../shortcuts/useShortcuts";
import { deleteTimelineSelection } from "./deleteTimelineSelection";
import { Timeline } from "./Timeline";
import {
  clearLayerSelection,
  currentSelection,
  layerIdsOf,
  primaryLayerIdOf,
  setLayerSelection,
  transitionIdOf,
} from "../state/selectionStore";
import { setActiveRegion } from "../focus/focusRegionStore";
import { registerTransport, releaseTransport } from "../state/playbackStore";
import { playheadTimeUs, setPlayheadTimeUs } from "../state/playheadStore";
import { useLayerDragStore } from "./layerDragStore";

const ipcMocks = vi.hoisted(() => ({
  addTransition: vi.fn().mockResolvedValue("new-transition"),
  updateTransition: vi.fn().mockResolvedValue(undefined),
  removeTransition: vi.fn().mockResolvedValue(undefined),
  // Layer mutations mocked only to PIN that chip gestures never reach them
  // (the window-capture contract).
  moveLayer: vi.fn().mockResolvedValue(undefined),
  trimLayer: vi.fn().mockResolvedValue(undefined),
  logEmit: vi.fn().mockResolvedValue(undefined),
  viewStateGet: vi.fn().mockResolvedValue({
    composition_tabs: [],
    active_composition_id: null,
    track_heights: {},
    expanded_tracks: [],
  }),
  viewStateSet: vi.fn().mockResolvedValue(undefined),
}));

// jsdom does not implement PointerEvent; alias it to MouseEvent (same shim
// as Timeline.interaction.test.tsx).
if (typeof window !== "undefined" && !window.PointerEvent) {
  (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;
}

vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return {
    ...actual,
    addTransition: ipcMocks.addTransition,
    updateTransition: ipcMocks.updateTransition,
    removeTransition: ipcMocks.removeTransition,
    moveLayer: ipcMocks.moveLayer,
    trimLayer: ipcMocks.trimLayer,
    logEmit: ipcMocks.logEmit,
    viewStateGet: ipcMocks.viewStateGet,
    viewStateSet: ipcMocks.viewStateSet,
  };
});

function colorLayer(id: string, label: string, tStartUs: number, tEndUs: number): LayerSummary {
  return {
    id,
    label,
    t_start_us: tStartUs,
    t_end_us: tEndUs,
    kind: "Color",
    color_hint: "#4488cc",
    enabled: true,
    locked: false,
    params: {
      kind: "Color",
      color: { mode: "Static", value: { r: 0, g: 0, b: 0, a: 255 } },
      width: 1920,
      height: 1080,
    },
    effects: [],
  };
}

function makeTrack(layers: LayerSummary[]): TrackSummary {
  return {
    id: "track-1",
    kind: "Video",
    label: "S1",
    enabled: true,
    locked: false,
    muted: false,
    solo: false,
    role: "a-roll",
    transient: false,
    layers,
  };
}

// Adjacent hard cut at 2s (no transition yet).
const layerA = colorLayer("layer-a", "Clip A", 0, 2_000_000);
const layerB = colorLayer("layer-b", "Clip B", 2_000_000, 4_000_000);

// Post-add state under EXTEND placement (reachable via placement:'extend' /
// the chip's right edge): A borrowed 0.5s of tail, the transition rides it.
const extendedA = colorLayer("layer-a", "Clip A", 0, 2_500_000);
const transition: TransitionSummary = {
  id: "tr-1",
  from_layer: "layer-a",
  to_layer: "layer-b",
  duration_us: 500_000,
  kind: { kind: "Wipe", direction: "left" },
  extended_us: 500_000,
};

function renderTimeline(overrides: {
  durationUs?: number;
  tracks?: TrackSummary[];
  transitions?: TransitionSummary[];
  links?: LinkSummary[];
  onMutated?: () => Promise<void>;
}) {
  return render(
    <Timeline
      compositionId={null}
      tracks={overrides.tracks ?? [makeTrack([layerA, layerB])]}
      links={overrides.links ?? []}
      {...(overrides.transitions ? { transitions: overrides.transitions } : {})}
      durationUs={overrides.durationUs ?? 5_000_000}

      fpsNum={30}
      fpsDen={1}
      bladeMode={false}
      media={[]}
      readinessOf={() => ({ ready: true })}
      onExitBlade={vi.fn()}
      onSeek={vi.fn()}
      onMutated={overrides.onMutated ?? vi.fn().mockResolvedValue(undefined)}
    />,
  );
}

beforeEach(() => {
  clearLayerSelection();
  // No region by default: a leaked one would arm the chip's Delete preemptor
  // for tests that never meant to exercise the keyboard.
  setActiveRegion(null);
  ipcMocks.addTransition.mockClear();
  ipcMocks.updateTransition.mockClear();
  ipcMocks.removeTransition.mockClear();
  ipcMocks.moveLayer.mockClear();
  ipcMocks.trimLayer.mockClear();
  ipcMocks.logEmit.mockClear();
  useAppSettingsStore.setState((s) => ({
    settings: { ...s.settings, display_mode: "AllTracks" },
  }));
});
afterEach(() => {
  // The clip drag is module state (`layerDragStore.ts`): a gesture left in
  // flight would be handed to the next test.
  useLayerDragStore.getState().end();
  cleanup();
});

describe("transition chip", () => {
  it("renders over the incoming layer's head: left at its start, width = duration", () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    const chip = container.querySelector(
      '[data-testid="transition-chip"]',
    ) as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.dataset.transitionId).toBe("tr-1");
    // 80 px/s: cut at 2s → 160px; 0.5s duration → 40px.
    expect(chip.style.left).toBe("160px");
    expect(chip.style.width).toBe("40px");
  });

  it("click selects the chip and deselects layers; selecting a layer evicts the chip", () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    setLayerSelection("layer-a", ["layer-a"]);
    const chip = container.querySelector(
      '[data-testid="transition-chip"]',
    ) as HTMLElement;

    fireEvent.pointerDown(chip, { button: 0 });
    fireEvent.click(chip);
    expect(transitionIdOf(currentSelection())).toBe("tr-1");
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
    expect(layerIdsOf(currentSelection()).size).toBe(0);

    // Selecting a layer evicts the chip selection (mutual exclusion).
    setLayerSelection("layer-b", ["layer-b"]);
    expect(transitionIdOf(currentSelection())).toBeNull();
  });

  it("lane background click deselects the chip", () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(
      container.querySelector('[data-testid="transition-chip"]')!,
      { button: 0 },
    );
    expect(transitionIdOf(currentSelection())).toBe("tr-1");

    // 360 px is 4.5 s at 80 px/s: trailing space after clip B, not a gap, so
    // the press clears rather than selecting anything.
    const lane = container.querySelector('[data-testid="track-lane"]')!;
    fireEvent.pointerDown(lane, { button: 0, clientX: 360 });
    fireEvent.pointerUp(window, { clientX: 360 });
    expect(transitionIdOf(currentSelection())).toBeNull();
  });

  it.each(["deleteSelected", "rippleDeleteSelected"] as const)("remaps %s on a selected transition", async (id) => {
    setActiveRegion("timeline");
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
      onMutated,
    });
    const chip = container.querySelector(
      '[data-testid="transition-chip"]',
    ) as HTMLElement;
    fireEvent.pointerDown(chip, { button: 0 });
    expect(transitionIdOf(currentSelection())).toBe("tr-1");

    renderHook(() => useShortcuts({
      handlers: { [id]: () => deleteTimelineSelection(id === "rippleDeleteSelected", onMutated) },
      overrides: { [id]: ["F3"] },
    }));
    fireEvent.keyDown(window, { key: "Delete", shiftKey: id === "rippleDeleteSelected" });
    expect(ipcMocks.removeTransition).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "F3" });
    await waitFor(() => {
      expect(ipcMocks.removeTransition).toHaveBeenCalledWith("tr-1");
      expect(onMutated).toHaveBeenCalled();
    });
    expect(transitionIdOf(currentSelection())).toBeNull();
  });

  it("Delete does nothing when no chip is selected", () => {
    setActiveRegion("timeline");
    renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    expect(transitionIdOf(currentSelection())).toBeNull();
    const settle = vi.fn();
    renderHook(() => useShortcuts({
      handlers: { deleteSelected: () => deleteTimelineSelection(false, settle) },
    }));
    fireEvent.keyDown(window, { key: "Delete" });
    expect(settle).not.toHaveBeenCalled();
    expect(ipcMocks.removeTransition).not.toHaveBeenCalled();
  });
});

describe("chip two-edge drag (spec D6)", () => {
  // Extend fixture (top of file): window [2M, 2.5M] at 80 px/s → chip left
  // 160px, width 40px; A [0, 2.5M], B [2M, 4M], e = 500k → S = 2M. Color
  // participants → infinite tail (the finite-tail clamp is golden-pinned).
  // The drag maps by pointer DELTA, so no getBoundingClientRect mock is needed
  // (zones are real children; jsdom's zero-rects never enter the math).
  const zone = (container: HTMLElement, side: "left" | "right") =>
    container.querySelector(
      `[data-testid="transition-chip-edge-${side}"]`,
    ) as HTMLElement;
  const chipEl = (container: HTMLElement) =>
    container.querySelector('[data-testid="transition-chip"]') as HTMLElement;

  it.each(["commit", "cancel"])("keeps a transition edge drag until %s, then releases only the chip", async ending => {
    const long = { ...layerB, t_end_us: 60_000_000 };
    const { container } = renderTimeline({
      durationUs: long.t_end_us, tracks: [makeTrack([extendedA, long])], transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 200 });
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(chipEl(container)).not.toBeNull();
    fireEvent.pointerMove(window, { clientX: 240, clientY: 30 });
    if (ending === "cancel") fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => { fireEvent.pointerUp(window, { clientX: 240, clientY: 30 }); });
    expect(ipcMocks.updateTransition).toHaveBeenCalledTimes(ending === "commit" ? 1 : 0);
    expect(chipEl(container)).toBeNull();
    expect(container.querySelector(`[data-layer-id="${long.id}"]`)).not.toBeNull();
    act(() => setTimelineScrollLeftPx(null, 0));
    expect(chipEl(container)).not.toBeNull();
  });

  it("left edge commits ONCE with (d′ = A.end − L, current e explicit) — and no layer mutation ever fires", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
      onMutated,
    });
    // Grabbing "B's head" (the 6px band at the window start) gets the chip's
    // left edge — the window-capture contract for bare participant edges.
    fireEvent.pointerDown(zone(container, "left"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: 140, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 30 }); // L → 1.5M (frame 45)
    fireEvent.pointerUp(window, { clientX: 120, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledTimes(1);
      expect(onMutated).toHaveBeenCalled();
    });
    expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
      transitionId: "tr-1",
      durationUs: 1_000_000, // A.end 2.5M − L 1.5M
      extendedUs: 500_000, // the CURRENT e — what pins A.end
    });
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(transitionIdOf(currentSelection())).toBe("tr-1");
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
  });

  it("right edge dragged right commits ONCE with the explicit borrow (R − B.start, R − S)", async () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 240, clientY: 30 }); // R → 3M (frame 90)
    fireEvent.pointerUp(window, { clientX: 240, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledTimes(1);
    });
    expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
      transitionId: "tr-1",
      durationUs: 1_000_000, // R 3M − B.start 2M
      extendedUs: 1_000_000, // R − S(2M): the borrow grows
    });
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
  });

  it("right edge dragged left past S sends a NEGATIVE extendedUs — the genuine tail trim rides the same commit", async () => {
    // Overlap fixture: pure placement, window [1M, 2M], S = A.end = 2M.
    const overlapA = colorLayer("layer-a", "Clip A", 0, 2_000_000);
    const overlapB = colorLayer("layer-b", "Clip B", 1_000_000, 3_000_000);
    const overlapTr: TransitionSummary = {
      ...transition,
      duration_us: 1_000_000,
      extended_us: 0,
    };
    const { container } = renderTimeline({
      tracks: [makeTrack([overlapA, overlapB])],
      transitions: [overlapTr],
    });
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: 136, clientY: 30 }); // R → 1.7M (frame 51)
    fireEvent.pointerUp(window, { clientX: 136, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledTimes(1);
    });
    expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
      transitionId: "tr-1",
      durationUs: 700_000, // R 1.7M − B.start 1M
      extendedUs: -300_000, // R − S(2M) < 0: trim A's real tail
    });
  });

  it("the ghost never exceeds the clamps: a far-left left-edge drag renders at min(len_A, len_B) and commits the clamp", async () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "left"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: -240, clientY: 30 }); // raw L = −3M
    // Clamped ghost: L = A.end − min(2.5M, 2M) = 0.5M → left 40px, width 160px.
    expect(chipEl(container).style.left).toBe("40px");
    expect(chipEl(container).style.width).toBe("160px");
    fireEvent.pointerUp(window, { clientX: -240, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
        transitionId: "tr-1",
        durationUs: 2_000_000,
        extendedUs: 500_000,
      });
    });
    // Gesture over: the ghost collapses back to summary geometry.
    expect(chipEl(container).style.left).toBe("160px");
    expect(chipEl(container).style.width).toBe("40px");
  });

  it("an edge drag stops at the transition a participant already plays on its other edge", async () => {
    // x | A | B | y with a transition at every cut. Dragging the A→B window
    // past x's end would run B into x, and past y's start A into y: clips
    // with no transition between them, which the commit refuses.
    const x = colorLayer("layer-x", "Clip X", 0, 1_000_000);
    const a = colorLayer("layer-a", "Clip A", 500_000, 2_500_000);
    const y = colorLayer("layer-y", "Clip Y", 3_500_000, 5_000_000);
    const fade = (id: string, from: string, to: string): TransitionSummary => ({
      id, from_layer: from, to_layer: to, duration_us: 500_000, kind: { kind: "Crossfade" }, extended_us: 0,
    });
    const { container } = renderTimeline({
      tracks: [makeTrack([x, a, layerB, y])],
      transitions: [fade("tr-x", "layer-x", "layer-a"), transition, fade("tr-y", "layer-b", "layer-y")],
    });
    const chip = container.querySelector('[data-transition-id="tr-1"]') as HTMLElement;
    const edge = (side: "left" | "right") =>
      chip.querySelector(`[data-testid="transition-chip-edge-${side}"]`) as HTMLElement;

    fireEvent.pointerDown(edge("left"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: -240, clientY: 30 });
    expect(chip.style.left).toBe("80px"); // x.end, 1.0M
    fireEvent.pointerUp(window, { clientX: -240, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
        transitionId: "tr-1",
        durationUs: 1_500_000, // A.end 2.5M − x.end 1.0M
        extendedUs: 500_000,
      });
    });

    ipcMocks.updateTransition.mockClear();
    fireEvent.pointerDown(edge("right"), { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 1000, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 1000, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
        transitionId: "tr-1",
        durationUs: 1_500_000, // y.start 3.5M − B.start 2.0M
        extendedUs: 1_500_000, // y.start − S(2.0M)
      });
    });
  });

  it("the left edge stops where the incoming clip's own outgoing transition leaves no more room", async () => {
    // A | B | C with B→C 1 s: growing A→B moves B left and carries C with it,
    // so B may give the window only the 1 s B→C leaves; past that C would
    // land inside A.
    const c = colorLayer("layer-c", "Clip C", 3_000_000, 5_000_000);
    const bc: TransitionSummary = {
      id: "tr-bc", from_layer: "layer-b", to_layer: "layer-c", duration_us: 1_000_000, kind: { kind: "Crossfade" }, extended_us: 0,
    };
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB, c])],
      transitions: [transition, bc],
    });
    const chip = container.querySelector('[data-transition-id="tr-1"]') as HTMLElement;
    const edge = chip.querySelector('[data-testid="transition-chip-edge-left"]') as HTMLElement;
    fireEvent.pointerDown(edge, { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: -240, clientY: 30 });
    expect(chip.style.left).toBe("120px"); // A.end 2.5M − 1M
    fireEvent.pointerUp(window, { clientX: -240, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({
        transitionId: "tr-1",
        durationUs: 1_000_000,
        extendedUs: 500_000,
      });
    });
  });

  it("both edges stop where the sound crossfade the transition carries runs out of room", async () => {
    // v1 | v2 with their sound a1 | a2 crossfading over 1 s, half of a2: the
    // picture window [1.5M, 2.0M] at 80 px/s is chip left 120px. Growing the
    // window grows the crossfade by as much, so each edge may move out 1 s,
    // short of the picture's own room (v1's start, v2's end).
    const video = (id: string, tStartUs: number, tEndUs: number): LayerSummary => ({
      ...colorLayer(id, id, tStartUs, tEndUs),
      kind: "VideoClip",
      params: {
        kind: "VideoClip", media_id: "media-1", media_label: "clip.mov", src_in_us: 0, src_out_us: tEndUs - tStartUs,
        x: { mode: "Static", value: 0 }, y: { mode: "Static", value: 0 },
        scale_x: { mode: "Static", value: 1 }, scale_y: { mode: "Static", value: 1 }, scale_linked: true,
        rotation_deg: { mode: "Static", value: 0 }, anchor_x: { mode: "Static", value: 0.5 }, anchor_y: { mode: "Static", value: 0.5 },
        opacity: { mode: "Static", value: 1 }, speed: 1, flip_h: false, flip_v: false, fade_in_us: 0, fade_out_us: 0,
      },
    } as LayerSummary);
    const sound = (id: string, tStartUs: number, tEndUs: number): LayerSummary => ({
      ...colorLayer(id, id, tStartUs, tEndUs),
      kind: "Audio",
      params: {
        kind: "Audio", media_id: "media-1", media_label: "clip.mov", src_in_us: 0, src_out_us: tEndUs - tStartUs,
        gain_db: { mode: "Static", value: 0 }, pan: { mode: "Static", value: 0 },
        fade_in_us: 0, fade_out_us: 0, mute: false, role: "dialogue",
      },
    } as LayerSummary);
    const fade = (id: string, from: string, to: string, durationUs: number, extendedUs: number): TransitionSummary => ({
      id, from_layer: from, to_layer: to, duration_us: durationUs, kind: { kind: "Crossfade" }, extended_us: extendedUs,
    });
    const soundTrack: TrackSummary = { ...makeTrack([sound("a1", 0, 2_500_000), sound("a2", 1_500_000, 3_500_000)]), id: "track-2", kind: "Audio" };
    const { container } = renderTimeline({
      tracks: [makeTrack([video("v1", 0, 2_000_000), video("v2", 1_500_000, 3_500_000)]), soundTrack],
      transitions: [fade("tr-1", "v1", "v2", 500_000, 0), fade("tr-sound", "a1", "a2", 1_000_000, 500_000)],
      links: [{ id: "l1", layer_ids: ["v1", "a1"] }, { id: "l2", layer_ids: ["v2", "a2"] }],
    });
    const chip = container.querySelector('[data-transition-id="tr-1"]') as HTMLElement;
    const edge = (side: "left" | "right") =>
      chip.querySelector(`[data-testid="transition-chip-edge-${side}"]`) as HTMLElement;

    fireEvent.pointerDown(edge("left"), { button: 0, clientX: 120 });
    fireEvent.pointerMove(window, { clientX: -400, clientY: 30 });
    expect(chip.style.left).toBe("40px"); // 0.5M: a2 would start there, the crossfade all of a2
    fireEvent.pointerUp(window, { clientX: -400, clientY: 30 });
    await waitFor(() => {
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({ transitionId: "tr-1", durationUs: 1_500_000, extendedUs: 0 });
    });

    ipcMocks.updateTransition.mockClear();
    fireEvent.pointerDown(edge("right"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: 1000, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 1000, clientY: 30 });
    await waitFor(() => {
      // R = 3.0M: a1's tail would end on a2's end.
      expect(ipcMocks.updateTransition).toHaveBeenCalledWith({ transitionId: "tr-1", durationUs: 1_500_000, extendedUs: 1_000_000 });
    });
  });

  it("a stationary pointer never commits — pointerup without movement and a sub-frame wiggle are both no-ops", () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 200 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 30 });
    // +1px = 12.5ms — rounds back to the starting frame boundary.
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 201, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 201, clientY: 30 });
    expect(ipcMocks.updateTransition).not.toHaveBeenCalled();
  });

  it("pointerdown on the chip BODY over the window swallows the gesture: no layer trim/move/select, no commit", () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    // 180px = mid-window, over B's head material; the chip sits above both
    // blocks, so only IT sees the pointer.
    fireEvent.pointerDown(chipEl(container), { button: 0, clientX: 180 });
    fireEvent.pointerMove(window, { clientX: 260, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 260, clientY: 30 });
    expect(ipcMocks.updateTransition).not.toHaveBeenCalled();
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(transitionIdOf(currentSelection())).toBe("tr-1");
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
  });

  it("right edge drives the monitor to the LAST KEPT frame from the first effective move and restores on release", async () => {
    const seek = vi.fn();
    const pause = vi.fn();
    const transport = { play() {}, pause, seek, isPlaying: () => false };
    registerTransport(transport);
    setPlayheadTimeUs(300_000);
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "right"), { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 240, clientY: 30 }); // R → 3M
    // Out-style boundary: show the last kept frame (89 @ 30fps), not R itself.
    expect(pause).toHaveBeenCalled();
    expect(seek).toHaveBeenCalledWith(2_966_667, "preview");
    fireEvent.pointerUp(window, { clientX: 240, clientY: 30 });
    // Playhead line AND monitor return to the park position.
    expect(playheadTimeUs()).toBe(300_000);
    expect(seek).toHaveBeenLastCalledWith(300_000);
    await waitFor(() => expect(ipcMocks.updateTransition).toHaveBeenCalled());
    releaseTransport(transport);
  });

  it("left edge drives the monitor to the boundary frame itself (in-style)", () => {
    const seek = vi.fn();
    const transport = { play() {}, pause() {}, seek, isPlaying: () => false };
    registerTransport(transport);
    setPlayheadTimeUs(300_000);
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    fireEvent.pointerDown(zone(container, "left"), { button: 0, clientX: 160 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 30 }); // L → 1.5M
    expect(seek).toHaveBeenCalledWith(1_500_000, "preview");
    fireEvent.pointerUp(window, { clientX: 120, clientY: 30 });
    expect(playheadTimeUs()).toBe(300_000);
    releaseTransport(transport);
  });

  it("blade mode makes the whole chip — zones included — transparent to pointer events", () => {
    const { container } = render(
      <Timeline
        compositionId={null}
        tracks={[makeTrack([extendedA, layerB])]}
        links={[]}
        transitions={[transition]}
        durationUs={5_000_000}

        fpsNum={30}
        fpsDen={1}
        bladeMode
        media={[]}
        readinessOf={() => ({ ready: true })}
        onExitBlade={vi.fn()}
        onSeek={vi.fn()}
        onMutated={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const chip = chipEl(container);
    expect(chip.className).toContain("pointer-events-none");
  });
});

describe("cut context menu", () => {
  /// The menu's one transition row. Its nine alternatives live in the submenu
  /// a click on it opens.
  const addTransitionRow = () => screen.findByRole("menuitem", { name: "Add transition" });
  async function openAddTransition() {
    fireEvent.click(await addTransitionRow());
  }

  it("right-click near the seam offers Add transition; crossfade dispatches with the frame-snapped 1s default", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { getByText } = renderTimeline({ onMutated });
    const blockA = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    // Seam at 2s = 160px at 80 px/s (canvas rect is 0 in jsdom).
    fireEvent.contextMenu(blockA, { clientX: 160, clientY: 30 });

    // One row in the clip's menu; the alternatives only once it is opened.
    await addTransitionRow();
    expect(screen.queryByRole("menuitem", { name: "Crossfade" })).toBeNull();
    await openAddTransition();
    const crossfadeItem = await screen.findByRole("menuitem", { name: "Crossfade" });
    for (const kind of ["Wipe", "Slide"]) {
      for (const direction of ["Left", "Right", "Up", "Down"]) {
        expect(screen.getByRole("menuitem", { name: `${kind} · ${direction}` })).toBeTruthy();
      }
    }

    fireEvent.click(crossfadeItem);
    await waitFor(() => {
      expect(ipcMocks.addTransition).toHaveBeenCalledWith({
        fromLayerId: "layer-a",
        toLayerId: "layer-b",
        durationUs: 1_000_000, // 30 whole frames at 30 fps
        kind: "Crossfade",
      });
      expect(onMutated).toHaveBeenCalled();
    });
  });

  it("wipe entries carry their direction", async () => {
    const { getByText } = renderTimeline({});
    const blockA = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.contextMenu(blockA, { clientX: 160, clientY: 30 });

    await openAddTransition();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Wipe · Up" }));
    await waitFor(() => {
      expect(ipcMocks.addTransition).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "Wipe", direction: "up" }),
      );
    });
  });

  it("right-click away from the seam shows no Add transition entries", async () => {
    const { getByText } = renderTimeline({});
    const blockA = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    // 80px = 1s — far outside the 6px tolerance band around the 160px seam.
    fireEvent.contextMenu(blockA, { clientX: 80, clientY: 30 });

    await screen.findByText("Rename"); // menu is open
    expect(screen.queryByRole("menuitem", { name: "Add transition" })).toBeNull();
  });

  it("a seam whose participant is too short for the default duration offers no Add transition entries", async () => {
    // Outgoing clip is 0.5s < the 1s default at 30 fps — the kernel's
    // eligibility (`overlapAddFits`) drops the cut, so the menu never
    // dangles an add the mutation would refuse. Prevention first (#18).
    const shortA = colorLayer("layer-a", "Clip A", 0, 500_000);
    const longB = colorLayer("layer-b", "Clip B", 500_000, 4_000_000);
    // Right-click the LONG clip (the 40px-wide short one renders no label to
    // grab): the hit test runs against the whole track, so the seam at its
    // head is reachable from either side.
    const { getByText } = renderTimeline({ tracks: [makeTrack([shortA, longB])] });
    const blockB = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    // Seam at 0.5s = 40px at 80 px/s.
    fireEvent.contextMenu(blockB, { clientX: 40, clientY: 30 });

    await screen.findByText("Rename"); // menu is open
    expect(screen.queryByRole("menuitem", { name: "Add transition" })).toBeNull();
    expect(ipcMocks.addTransition).not.toHaveBeenCalled();
  });

  it("a structured add refusal surfaces through the status log — never a silent clamp", async () => {
    // TransitionParticipantsShareLink — a refusal this surface can actually
    // spring (the overlap-default add never handle-checks; its reachable
    // refusals are shared link and a moved member crossing t = 0).
    ipcMocks.addTransition.mockRejectedValueOnce(
      new Error(
        '{"error":"TransitionParticipantsShareLink","from":"layer-a","to":"layer-b"}',
      ),
    );
    const { getByText } = renderTimeline({});
    const blockA = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.contextMenu(blockA, { clientX: 160, clientY: 30 });

    await openAddTransition();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Crossfade" }));
    await waitFor(() => {
      expect(ipcMocks.logEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          // The curated refusal copy names both participants
          // (errors/formatCommandError.ts).
          message: expect.stringContaining("same link"),
        }),
      );
    });
  });
});

describe("chip context menu", () => {
  // Fixture: `transition` is Wipe·left, 0.5 s, at the 2 s cut (see top of
  // file).
  //
  // Coverage split: submenu CONTENT interactions are not exercised here —
  // Base UI opens a submenu through hover-intent machinery (pointerType
  // detection → the parent popup's `allowMouseEnter` → open delay) that jsdom
  // cannot drive. The pick semantics live as pure functions in transitions.ts
  // (`transitionKindUpdateArgs` & co.), unit-tested in transitions.test.ts;
  // this suite pins what the menu SHOWS and the flat-item paths.
  function openChipMenu(container: HTMLElement) {
    const chip = container.querySelector(
      '[data-testid="transition-chip"]',
    ) as HTMLElement;
    fireEvent.contextMenu(chip, { clientX: 170, clientY: 30 });
  }

  it("right-click opens the chip menu (not the layer menu) with all four entries", async () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    openChipMenu(container);

    await screen.findByTestId("transition-chip-menu");
    expect(transitionIdOf(currentSelection())).toBe("tr-1");
    // Swallowed before the layer surface underneath saw it.
    expect(screen.queryByText("Rename")).toBeNull();
    expect(screen.getByText("Kind")).toBeTruthy();
    expect(screen.getByText("Direction")).toBeTruthy();
    expect(screen.getByText("Duration")).toBeTruthy();
    expect(screen.getByText("Delete transition")).toBeTruthy();
  });

  it("hides the Direction submenu entirely for a Crossfade transition", async () => {
    const crossfadeTr: TransitionSummary = {
      ...transition,
      kind: { kind: "Crossfade" },
    };
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [crossfadeTr],
    });
    openChipMenu(container);

    await screen.findByTestId("transition-chip-menu");
    expect(screen.getByText("Kind")).toBeTruthy();
    expect(screen.queryByText("Direction")).toBeNull();
  });

  it("Delete transition removes and clears the chip selection", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
      onMutated,
    });
    openChipMenu(container);

    fireEvent.click(await screen.findByText("Delete transition"));
    await waitFor(() => {
      expect(ipcMocks.removeTransition).toHaveBeenCalledWith("tr-1");
      expect(onMutated).toHaveBeenCalled();
    });
    expect(transitionIdOf(currentSelection())).toBeNull();
  });

  it("the menu closes when the timeline scrolls under it", async () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    openChipMenu(container);
    await screen.findByTestId("transition-chip-menu");

    const viewport = screen.getByTestId("timeline-track-viewport");
    viewport.scrollTop = 20;
    fireEvent.scroll(viewport);
    await waitFor(() => {
      expect(screen.queryByTestId("transition-chip-menu")).toBeNull();
    });
    // Closing must not have committed anything.
    expect(ipcMocks.updateTransition).not.toHaveBeenCalled();
    expect(ipcMocks.removeTransition).not.toHaveBeenCalled();
  });

  it("keeps the menu open for a queued notification, menu scrolling and another panel's scroll", async () => {
    const { container } = renderTimeline({
      tracks: [makeTrack([extendedA, layerB])],
      transitions: [transition],
    });
    openChipMenu(container);
    await screen.findByTestId("transition-chip-menu");

    fireEvent.scroll(screen.getByTestId("timeline-track-viewport"));
    const popup = screen.getByTestId("transition-chip-menu");
    popup.scrollTop = 20;
    fireEvent.scroll(popup);
    const otherPanel = document.createElement("div");
    document.body.append(otherPanel);
    try {
      otherPanel.scrollTop = 20;
      fireEvent.scroll(otherPanel);
      expect(screen.getByTestId("transition-chip-menu")).toBeTruthy();
    } finally { otherPanel.remove(); }
  });
});
