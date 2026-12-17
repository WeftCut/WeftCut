import { PreviewAudioEngine } from "../render/audio/PreviewAudioEngine";
import type { AudioGraph } from "../render/audio/AudioGraph";
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Ticker } from "pixi.js";
import { PlaybackEngine } from "../render/PlaybackEngine";
import type { Compositor } from "../render/Compositor";
import { timeUsAtFrame } from "../frames";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useShortcuts } from "../shortcuts/useShortcuts";
import { useEscapeRestoresPanel } from "../workspace/useEscapeRestoresPanel";
import "../i18n"; // initialize i18next so t(key) resolves in chrome
import type {
  AnimTrack,
  CompositionSummary,
  LinkSummary,
  LayerSummary,
  MarkerSummary,
  MediaSummary,
  Rgba,
  TrackSummary,
  TransitionSummary,
} from "../ipc";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { Timeline } from "./Timeline";
import { AttributePanel } from "../panels/AttributePanel";
import { TransitionChip } from "./TransitionChip";
import {
  MEDIA_DRAG_CURSOR_OFFSET_PX,
  MEDIA_DRAG_TYPE,
  compositionDragPayload,
  mediaDragPayload,
  useMediaDragStore,
} from "./mediaDrag";
import { SPAWN_TRACK_ID } from "./placement";
import { useLayerDragStore } from "./layerDragStore";
import {
  clearLayerSelection,
  currentSelection,
  layerIdsOf,
  primaryLayerIdOf,
  usePrimaryLayerId,
  setLayerSelection,
  setTransitionSelection,
  transitionIdOf,
} from "../state/selectionStore";
import {
  openComposition,
  useCompositionAnchorStore,
} from "../state/compositionAnchorStore";
import { registerTimelineSurface } from "./timelineSurfaces";
import { deleteSelectedKeyframes } from "./keyframeBatch";
import {
  clearKeyframeSelection,
  getSelectedKeyframes,
  selectKeyframe,
  setKeyframeSelection,
} from "../keyframe/selectionStore";
import {
  clearKeyframeFocus,
  setKeyframeFocus,
  useKeyframeFocusStore,
} from "../keyframe/focusStore";
import { clearTrackPreview, setTrackPreview } from "../keyframe/easingPreviewStore";
import { playheadTimeUs, setPlayheadTimeUs } from "../state/playheadStore";
import {
  setTimelineScrollLeftPx,
  timelineScrollLeftPx,
} from "../state/timelineScrollStore";
import { setActiveRegion } from "../focus/focusRegionStore";
import { beginGroupRename, beginLayerRename, endRename } from "./renameStore";
import { setTool } from "../state/toolStore";
import { setLinkOverride } from "../state/linkOverrideStore";
import { listCommands, registerCommandProvider, shortcutHandler } from "../commands/registry";
import { groupSelected } from "../commands/groupCommands";
import { canGroupSelection } from "./groupEligibility";
import { canDescribeSelection, describeTarget } from "../describe/describeEligibility";
import { registerTransport, releaseTransport } from "../state/playbackStore";
import { registerRevealCollapse, registerRevealTrack } from "../state/navigation";
import { EMPTY_FOCUS_PAINT, useFocusPaint, type FocusPaint } from "../agent/reviewFocus";
import { useProjectStore } from "../state/projectStore";
import {
  setRegionFocus,
  useAudioRegionFocusStore,
} from "../state/audioRegionFocusStore";
import {
  armRegionSelect,
  useAudioRegionArmStore,
} from "./audioRegionArmStore";
import {
  compositionFixture,
  groupLayerFixture,
  summaryFixture,
} from "../testing/summaryFixture";
import {
  trackHeightPx,
  computeTimelineExtent,
  DEFAULT_PX_PER_SEC,
  DROP_STRIP_HEIGHT_PX,
  headerColumnPx,
} from "./geometry";
import { UI_METRICS } from "../settings/uiMetrics";

const ipcMocks = vi.hoisted(() => ({
  addMediaLayer: vi.fn().mockResolvedValue(undefined),
  addTrack: vi.fn().mockResolvedValue("spawned-track"),
  addGroupLayer: vi.fn().mockResolvedValue("placed-group-layer"),
  moveLayer: vi.fn().mockResolvedValue(undefined),
  moveLayers: vi.fn().mockResolvedValue(undefined),
  moveLayersToNewTrack: vi.fn().mockResolvedValue("raised-track"),
  moveTrack: vi.fn().mockResolvedValue(undefined),
  // Answers with one clone per id it was handed, so the pending-ghost swap
  // has a real id per subject.
  pasteLayers: vi.fn((layerIds: string[]) =>
    Promise.resolve({
      clones: layerIds.map((source) => ({ source, clone: `${source}::clone` })),
    }),
  ),
  trimLayer: vi.fn().mockResolvedValue(undefined),
  splitLayerLinked: vi.fn().mockResolvedValue(undefined),
  linksCreate: vi.fn().mockResolvedValue("link-created"),
  linksDissolve: vi.fn().mockResolvedValue(undefined),
  groupsRename: vi.fn().mockResolvedValue(undefined),
  groupsCreate: vi.fn().mockResolvedValue({ composition_id: "new-group", layer_id: "new-group-layer" }),
  setLayersEnabled: vi.fn().mockResolvedValue(undefined),
  updateLayerParamTrack: vi.fn().mockResolvedValue(undefined),
  updateLayerParamTracks: vi.fn().mockResolvedValue(undefined),
  updateParamTracksMulti: vi.fn().mockResolvedValue(undefined),
  logEmit: vi.fn().mockResolvedValue(undefined),
  viewStateGet: vi.fn().mockResolvedValue({
    composition_tabs: [],
    active_composition_id: null,
    track_heights: {},
    expanded_tracks: [],
  }),
  viewStateSet: vi.fn().mockResolvedValue(undefined),
}));

// Inert where the DOM environment provides PointerEvent (current jsdom does);
// kept as a fallback alias to MouseEvent so fireEvent.pointerDown still carries
// a usable .button / .clientX where it doesn't (same shim the
// KeyframeCurveGraph test uses).
if (typeof window !== "undefined" && !window.PointerEvent) {
  (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;
}

// useTimelineView loads/saves view.json over the backend IPC on mount. There is no
// backend runtime under jsdom, so stub just those two calls; keep every other
// ipc export real (types, helpers).
vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return {
    ...actual,
    addMediaLayer: ipcMocks.addMediaLayer,
    addTrack: ipcMocks.addTrack,
    moveLayer: ipcMocks.moveLayer,
    moveLayers: ipcMocks.moveLayers,
    moveLayersToNewTrack: ipcMocks.moveLayersToNewTrack,
    moveTrack: ipcMocks.moveTrack,
    pasteLayers: ipcMocks.pasteLayers,
    trimLayer: ipcMocks.trimLayer,
    splitLayerLinked: ipcMocks.splitLayerLinked,
    linksCreate: ipcMocks.linksCreate,
    linksDissolve: ipcMocks.linksDissolve,
    groupsCreate: ipcMocks.groupsCreate,
    groupsRename: ipcMocks.groupsRename,
    setLayersEnabled: ipcMocks.setLayersEnabled,
    updateLayerParamTrack: ipcMocks.updateLayerParamTrack,
    updateLayerParamTracks: ipcMocks.updateLayerParamTracks,
    updateParamTracksMulti: ipcMocks.updateParamTracksMulti,
    logEmit: ipcMocks.logEmit,
    viewStateGet: ipcMocks.viewStateGet,
    viewStateSet: ipcMocks.viewStateSet,
  };
});
// The drop's lane spawn and its Group-placement sibling both go through the
// composition-scoped wrappers.
vi.mock("../ipc/compositionScoped", () => ({
  addTrackIn: ipcMocks.addTrack,
  addGroupLayerIn: ipcMocks.addGroupLayer,
}));

// The clip drag is module state (`layerDragStore.ts`), so a test that leaves a
// gesture in flight would hand it to the next one.
afterEach(() => {
  useLayerDragStore.getState().end();
  clearTrackPreview();
});

const MOD_FLAGS = { ctrlKey: true, metaKey: true };
const NO_MOD_FLAGS = { ctrlKey: false, metaKey: false };

const staticNum = (value: number) => ({ mode: "Static" as const, value });

const layer: LayerSummary = {
  id: "layer-1",
  label: "Clip A",
  t_start_us: 0,
  t_end_us: 2_000_000,
  kind: "Color",
  color_hint: "#4488cc",
  enabled: true,
  locked: false,
  params: { kind: "Color", color: { mode: "Static", value: { r: 0, g: 0, b: 0, a: 1 } }, width: 1920, height: 1080 },
  effects: [],
};

const track: TrackSummary = {
  id: "track-1",
  kind: "Video",
  label: "S1",
  enabled: true,
  locked: false,
  muted: false,
  solo: false,
  role: "a-roll",
  transient: false,
  layers: [layer],
};

const tinyVideoLayer: LayerSummary = {
  id: "video-1",
  label: "Tiny Video",
  t_start_us: 0,
  t_end_us: 100_000,
  kind: "VideoClip",
  color_hint: "#5588aa",
  enabled: true,
  locked: false,
  params: {
    kind: "VideoClip",
    media_id: "media-1",
    media_label: "media.mov",
    src_in_us: 0,
    src_out_us: 100_000,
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

const tinyVideoTrack: TrackSummary = {
  ...track,
  layers: [tinyVideoLayer],
};

const linkedLayer: LayerSummary = {
  ...layer,
  id: "layer-2",
  label: "Clip B",
  t_start_us: 2_000_000,
  t_end_us: 4_000_000,
  color_hint: "#cc8844",
};

const linkedTrack: TrackSummary = {
  ...track,
  layers: [layer, linkedLayer],
};

const link: LinkSummary = {
  id: "link-1",
  layer_ids: [layer.id, linkedLayer.id],
};

const sourceMedia: MediaSummary = {
  id: "media-source",
  label: "Source clip",
  path: "C:/media/source.mp4",
  kind: "Video",
  duration_us: 3_000_000,
  width: 1920,
  height: 1080,
  size_bytes: 1024,
  available: true,
  decode_route: { route: "bypass" },
  codec: "h264",
  pix_fmt: "yuv420p",
};

function renderTimeline(overrides: {
  /// The Panel's own composition. Null — the unbound row — unless a case is
  /// about which composition a gesture reaches.
  compositionId?: string | null;
  selectedLayerId?: string | null;
  onSeek?: () => void;
  bladeMode?: boolean;
  tracks?: TrackSummary[];
  links?: LinkSummary[];
  transitions?: TransitionSummary[];
  media?: MediaSummary[];
  onMutated?: () => Promise<void>;
  fpsNum?: number;
  fpsDen?: number;
  durationUs?: number;
  revealedTrackId?: string | null;
}) {
  renderHook(() => useShortcuts({ lookup: shortcutHandler }));
  const onSeek = overrides.onSeek ?? vi.fn();
  const selectedLayerId = overrides.selectedLayerId ?? null;
  setLayerSelection(selectedLayerId, selectedLayerId ? [selectedLayerId] : []);
  const element = (o: typeof overrides) => (
    <Timeline
      compositionId={o.compositionId ?? null}
      tracks={o.tracks ?? [track]}
      links={o.links ?? []}
      transitions={o.transitions ?? []}
      durationUs={o.durationUs ?? 5_000_000}
      fpsNum={o.fpsNum ?? 30}
      fpsDen={o.fpsDen ?? 1}
      bladeMode={o.bladeMode ?? false}
      revealedTrackId={o.revealedTrackId ?? null}
      media={o.media ?? []}
      readinessOf={() => ({ ready: true })}
      onExitBlade={vi.fn()}
      onSeek={onSeek}
      onMutated={o.onMutated ?? vi.fn().mockResolvedValue(undefined)}
    />
  );
  const view = render(element(overrides));
  // jsdom has no layout. The viewport includes the sticky header; lane fixtures
  // below use x=0 as time zero and supply their own measured row bands.
  vi.spyOn(view.container.querySelector('[data-testid="timeline-track-viewport"]')!, "getBoundingClientRect").mockReturnValue({
    left: -160, right: 2000, top: 0, bottom: 2000, width: 2160, height: 2000,
    x: -160, y: 0, toJSON: () => ({}),
  });
  /** The same Timeline, rendered again with `more` over the first props. */
  const rerenderWith = (more: Partial<typeof overrides>) => view.rerender(element({ ...overrides, ...more }));
  return Object.assign(view, { rerenderWith });
}

describe("Timeline seek/selection coupling", () => {
  beforeEach(() => {
    clearLayerSelection();
    setLinkOverride(false);
    // No region by default: a leaked one would arm every timeline-scoped
    // binding for tests that never meant to exercise the keyboard.
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    ipcMocks.addMediaLayer.mockClear();
    ipcMocks.addTrack.mockClear();
    ipcMocks.moveLayer.mockClear();
    ipcMocks.moveLayersToNewTrack.mockClear();
    ipcMocks.moveTrack.mockClear();
    ipcMocks.pasteLayers.mockClear();
    ipcMocks.trimLayer.mockClear();
    ipcMocks.linksCreate.mockClear();
    ipcMocks.logEmit.mockClear();
    // All Tracks so the role-stamped track always renders regardless of the
    // default AB-roll filter.
    useAppSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        display_mode: "AllTracks",
        tail_snap_enabled: true,
        tail_snap_strength_px: 12,
      },
    }));
  });
  afterEach(() => {
    useMediaDragStore.getState().end();
    cleanup();
    setLinkOverride(false);
    vi.useRealTimers();
  });

  describe("whole-track ordering", () => {
    const extra = { ...track, id: "extra", role: null, label: "Titles", layers: [layer, linkedLayer] };
    const lower = { ...track, id: "lower", role: null, label: "Background", layers: [] };
    function setup() {
      const view = renderTimeline({ tracks: [track, lower, extra], selectedLayerId: layer.id });
      const rows = [...view.container.querySelectorAll<HTMLElement>('[data-testid="timeline-track-row"]')];
      rows.forEach((row, i) => vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
        top: i * 80, bottom: (i + 1) * 80, height: 80, left: 0, right: 1000, width: 1000,
        x: 0, y: i * 80, toJSON: () => ({}),
      }));
      const grip = rows[0]!.querySelector('[data-testid="track-reorder-grip"]')!;
      return { ...view, rows, grip };
    }
    it("moves the whole track across the A/B reference with one command, preserving selection", async () => {
      const { container, grip } = setup();
      fireEvent.pointerDown(grip, { button: 0, clientY: 20 });
      fireEvent.pointerMove(window, { clientY: 239 });
      expect(container.querySelector('[data-reordering="true"]')?.getAttribute("data-track-id")).toBe("extra");
      expect(container.querySelector('[data-testid="track-reorder-indicator"]')).not.toBeNull();
      expect(ipcMocks.moveTrack).not.toHaveBeenCalled();
      fireEvent.pointerUp(window, { clientY: 239 });
      await waitFor(() => expect(ipcMocks.moveTrack).toHaveBeenCalledExactlyOnceWith("extra", 0));
      expect(layerIdsOf(currentSelection())).toContain(layer.id);
      expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    });
    it.each(["escape", "pointercancel", "noop", "mode"])("cancels without editing: %s", (reason) => {
      const { grip } = setup();
      fireEvent.pointerDown(grip, { button: 0, clientY: 20 });
      if (reason !== "noop") fireEvent.pointerMove(window, { clientY: 239 });
      if (reason === "escape") fireEvent.keyDown(window, { key: "Escape" });
      if (reason === "pointercancel") fireEvent.pointerCancel(window);
      if (reason === "mode") act(() => useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AbRoll" } })));
      fireEvent.pointerUp(window, { clientY: 239 });
      expect(ipcMocks.moveTrack).not.toHaveBeenCalled();
    });
    it("refuses Move track up on the top track, moves it down, and drops the menu ordering in A/B Roll", async () => {
      const { rows, container } = setup();
      fireEvent.contextMenu(rows[0]!.querySelector('[data-testid="track-header"]')!);
      expect((await screen.findByRole("menuitem", { name: "Move track up" })).getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(screen.getByRole("menuitem", { name: "Move track down" }));
      await waitFor(() => expect(ipcMocks.moveTrack).toHaveBeenCalledExactlyOnceWith("extra", 1));
      act(() => useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AbRoll" } })));
      expect(container.querySelector('[data-testid="track-reorder-grip"]')).toBeNull();
      fireEvent.contextMenu(container.querySelector('[data-testid="track-header"]')!);
      expect(screen.queryByRole("menuitem", { name: "Move track down" })).toBeNull();
    });
    it("exposes four menu actions only in All Tracks and disables both upward ones on the top track", async () => {
      const moves = ["Move track up", "Move track to top", "Move track down", "Move track to bottom"];
      const { rows } = setup();
      fireEvent.contextMenu(rows[0]!.querySelector('[data-testid="track-header"]')!);
      await screen.findByRole("menuitem", { name: "Move track up" });
      expect(moves.map((name) => screen.getByRole("menuitem", { name }).getAttribute("aria-disabled") === "true"))
        .toEqual([true, true, false, false]);
      cleanup();
      act(() => useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AbRoll" } })));
      const { container } = renderTimeline({ tracks: [track, lower, extra] });
      fireEvent.contextMenu(container.querySelector('[data-testid="track-header"]')!);
      await screen.findByRole("menuitem", { name: "Rename" });
      for (const name of moves) expect(screen.queryByRole("menuitem", { name })).toBeNull();
    });
    it("keeps A/B, locked tracks and tracks with locked clips immovable", () => {
      const { container } = renderTimeline({ tracks: [track, { ...lower, locked: true }, { ...extra, layers: [{ ...layer, locked: true }] }] });
      const grips = container.querySelectorAll<HTMLButtonElement>('[data-testid="track-reorder-grip"]');
      expect(grips).toHaveLength(3);
      for (const grip of grips) expect(grip.disabled).toBe(true);
    });
  });

  it("clicking the ruler seeks AND keeps the selected clip selected", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ selectedLayerId: layer.id, onSeek });
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;
    fireEvent.pointerDown(ruler, { button: 0, clientX: 200 });
    fireEvent.pointerUp(window, { clientX: 200 });
    fireEvent.click(ruler);
    expect(onSeek).toHaveBeenCalled();
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([layer.id]);
  });

  it("clicking empty lane background deselects and does NOT seek", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ selectedLayerId: layer.id, onSeek });
    const lane = container.querySelector('[data-testid="track-lane"]')!;
    fireEvent.pointerDown(lane, { button: 0, clientX: 200 });
    fireEvent.pointerUp(window, { clientX: 200 });
    fireEvent.click(lane);
    expect(onSeek).not.toHaveBeenCalled();
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
    expect(layerIdsOf(currentSelection()).size).toBe(0);
  });

  // The gap gesture. jsdom's canvas rect is all zeros, so a press's
  // clientX IS its canvas x, and at the default 80 px/s a press at 240 px is
  // t = 3 s — inside the [2 s, 4 s) gap the two-clip lane below leaves.
  describe("clicking a gap", () => {
    const second: LayerSummary = {
      ...layer,
      id: "layer-2",
      label: "Clip B",
      t_start_us: 4_000_000,
      t_end_us: 6_000_000,
    };
    const gapped: TrackSummary = { ...track, layers: [layer, second] };

    it("selects the gap between two clips and draws its highlight on that lane", () => {
      const onSeek = vi.fn();
      const { container } = renderTimeline({ tracks: [gapped], onSeek });
      const lane = container.querySelector('[data-testid="track-lane"]')!;
      fireEvent.pointerDown(lane, { button: 0, clientX: 240 });
      fireEvent.pointerUp(window, { clientX: 240 });

      expect(onSeek).not.toHaveBeenCalled();
      expect(currentSelection()).toEqual({
        kind: "gap",
        trackId: "track-1",
        s: 2_000_000,
        e: 4_000_000,
      });
      const highlight = container.querySelector(
        '[data-testid="timeline-gap-selection"]',
      ) as HTMLElement | null;
      expect(highlight).not.toBeNull();
      expect(highlight!.getAttribute("data-track-id")).toBe("track-1");
      expect(highlight!.getAttribute("data-start-us")).toBe("2000000");
      expect(highlight!.getAttribute("data-end-us")).toBe("4000000");
      // 2 s × 80 px/s from the canvas's left edge, 2 s wide.
      expect(highlight!.style.left).toBe("160px");
      expect(highlight!.style.width).toBe("160px");
    });

    it("clears on trailing space, which is not a gap", () => {
      const { container } = renderTimeline({ tracks: [gapped], selectedLayerId: layer.id });
      const lane = container.querySelector('[data-testid="track-lane"]')!;
      fireEvent.pointerDown(lane, { button: 0, clientX: 560 });
      fireEvent.pointerUp(window, { clientX: 560 });

      expect(currentSelection().kind).toBe("none");
      expect(
        container.querySelector('[data-testid="timeline-gap-selection"]'),
      ).toBeNull();
    });

    it("clears rather than selecting a gap on a locked lane — its closing can never be offered", () => {
      const { container } = renderTimeline({
        tracks: [{ ...gapped, locked: true }],
        selectedLayerId: layer.id,
      });
      const lane = container.querySelector('[data-testid="track-lane"]')!;
      fireEvent.pointerDown(lane, { button: 0, clientX: 240 });
      fireEvent.pointerUp(window, { clientX: 240 });

      expect(currentSelection().kind).toBe("none");
    });

    it("is replaced by a clip click, and its highlight goes with it", () => {
      const { container } = renderTimeline({ tracks: [gapped] });
      const lane = container.querySelector('[data-testid="track-lane"]')!;
      fireEvent.pointerDown(lane, { button: 0, clientX: 240 });
      fireEvent.pointerUp(window, { clientX: 240 });
      expect(currentSelection().kind).toBe("gap");

      const block = container.querySelector(".timeline-layer")!;
      fireEvent.pointerDown(block, { button: 0, clientX: 50 });
      fireEvent.pointerUp(window, { clientX: 50 });
      fireEvent.click(block);
      expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
      expect(
        container.querySelector('[data-testid="timeline-gap-selection"]'),
      ).toBeNull();
    });
  });

  it("clicking a clip selects it without seeking", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ selectedLayerId: null, onSeek });
    const block = container.querySelector(".timeline-layer")!;
    fireEvent.pointerDown(block, { button: 0, clientX: 50 });
    fireEvent.pointerUp(window, { clientX: 50 });
    fireEvent.click(block);
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([layer.id]);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it.each(["clip", "track"])("refocuses a %s-locked clip without arming an edit", (lock) => {
    const { getByText } = renderTimeline({
      tracks: [{ ...track, locked: lock === "track", layers: [{ ...layer, locked: lock === "clip" }] }],
    });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(useLayerDragStore.getState().drag).toBeNull();
    expect(block.querySelector('[data-testid="layer-selection-outline"]')?.getAttribute("data-primary")).toBe("true");
    fireEvent.pointerMove(window, { clientX: 180, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 180, clientY: 30 });
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
  });

  it("toggles a locked clip in a mixed selection and preserves the batch when refocusing", () => {
    const { getByText } = renderTimeline({
      tracks: [{ ...track, layers: [layer, { ...linkedLayer, locked: true }] }],
      selectedLayerId: layer.id,
    });
    const block = getByText("Clip B").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, shiftKey: true, clientX: 80 });
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, linkedLayer.id]);
    expect(primaryLayerIdOf(currentSelection())).toBe(linkedLayer.id);
    expect(useLayerDragStore.getState().drag).toBeNull();
    fireEvent.pointerDown(block, { button: 0, clientX: 80 });
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, linkedLayer.id]);
    expect(primaryLayerIdOf(currentSelection())).toBe(linkedLayer.id);
    fireEvent.pointerDown(block, { button: 0, shiftKey: true, clientX: 80 });
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id]);
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(useLayerDragStore.getState().drag).toBeNull();
  });

  it.each(["clip", "track"])("shows %s lock status and only refuses the cursor after a drag attempt", (lock) => {
    vi.useFakeTimers();
    const { getByText } = renderTimeline({
      tracks: [{ ...track, locked: lock === "track", layers: [{ ...layer, locked: lock === "clip" }] }],
    });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const badge = block.querySelector('[data-testid="layer-lock-badge"]')!;
    expect(badge.getAttribute("aria-label")).toBeTruthy();
    expect(block.style.cursor).toBe("default");
    fireEvent.pointerMove(block, { buttons: 0, clientX: 0, clientY: 30 });
    expect(block.style.cursor).toBe("default");
    fireEvent.pointerDown(block, { button: 0, pointerId: 1, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 82, clientY: 30 });
    expect(block.style.cursor).toBe("default");
    expect(badge.getAttribute("data-emphasized")).toBe("false");
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 100, clientY: 30 });
    expect(block.style.cursor).toBe("not-allowed");
    expect(badge.getAttribute("data-emphasized")).toBe("true");
    expect(useLayerDragStore.getState().drag).toBeNull();
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 100, clientY: 30 });
    expect(block.style.cursor).toBe("default");
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(block.querySelector('[data-testid="layer-selection-outline"]')).not.toBeNull();
    // The emphasis outlives the release, then fades on the hook's own timer.
    expect(badge.getAttribute("data-emphasized")).toBe("true");
    act(() => { vi.runOnlyPendingTimers(); });
    expect(badge.getAttribute("data-emphasized")).toBe("false");
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
  });

  it.each(["pointercancel", "blur", "escape"])("clears locked drag feedback on %s", (ending) => {
    const { getByText } = renderTimeline({ tracks: [{ ...track, layers: [{ ...layer, locked: true }] }] });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 100, clientY: 30 });
    expect(block.style.cursor).toBe("not-allowed");
    if (ending === "pointercancel") fireEvent.pointerCancel(window);
    else if (ending === "blur") fireEvent.blur(window);
    else fireEvent.keyDown(window, { key: "Escape" });
    expect(block.style.cursor).toBe("default");
    fireEvent.pointerMove(window, { buttons: 1, clientX: 120, clientY: 30 });
    expect(block.style.cursor).toBe("default");
    expect(useLayerDragStore.getState().drag).toBeNull();
  });

  it("refuses moving a mixed selection from its unlocked member", () => {
    ipcMocks.moveLayers.mockClear();
    const { getByText } = renderTimeline({
      tracks: [{ ...track, layers: [layer, { ...linkedLayer, locked: true }] }],
      selectedLayerId: layer.id,
    });
    const locked = getByText("Clip B").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(locked, { button: 0, shiftKey: true, clientX: 80 });
    const unlocked = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(unlocked, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 30 });
    expect(useLayerDragStore.getState().drag?.validity).toBe("locked");
    fireEvent.pointerUp(window, { clientX: 180, clientY: 30 });
    expect(ipcMocks.moveLayers).not.toHaveBeenCalled();
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, linkedLayer.id]);
  });

  it("keeps link selection and Alt isolation available on a locked clip", () => {
    const { getByText } = renderTimeline({
      tracks: [{ ...linkedTrack, layers: [{ ...layer, locked: true }, linkedLayer] }],
      links: [link],
    });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80 });
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, linkedLayer.id]);
    fireEvent.pointerDown(block, { button: 0, altKey: true, clientX: 80 });
    expect([...layerIdsOf(currentSelection())]).toEqual([layer.id]);
    expect(useLayerDragStore.getState().drag).toBeNull();
    expect(ipcMocks.pasteLayers).not.toHaveBeenCalled();
  });

  it("does not let snapping move a selected clip during a stationary click", () => {
    setPlayheadTimeUs(100_000);
    const { getByText } = renderTimeline({ selectedLayerId: layer.id });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 30,
    });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });

    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
  });

  // Clip A ends where Clip B starts, so the dragged edge starts on a target.
  // A small wiggle crosses the starting frame both ways; the guide must stay
  // on that target throughout rather than vanish whenever the pointer is back
  // over the starting frame, and only leave once the edge is pulled out of range.
  it.each([
    { name: "move", label: "Clip B", left: 160, right: 320, downX: 240 },
    { name: "trim-end", label: "Clip A", left: 0, right: 160, downX: 160 },
  ])("keeps the guide on the target an edge started on while the pointer crosses its starting frame ($name)", ({
    label, left, right, downX,
  }) => {
    vi.useFakeTimers();
    setPlayheadTimeUs(4_800_000);
    const dragged = label === "Clip A" ? layer : linkedLayer;
    const { getByText, queryByTestId } = renderTimeline({
      tracks: [linkedTrack],
      selectedLayerId: dragged.id,
    });
    const block = getByText(label).closest(".timeline-layer") as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left, right, top: 0, bottom: 48, width: right - left, height: 48,
      x: left, y: 0, toJSON: () => ({}),
    });
    const guideAt = (dx: number) => {
      fireEvent.pointerMove(window, { clientX: downX + dx, clientY: 30 });
      return queryByTestId("timeline-snap-guide")?.getAttribute("data-snap-boundary-us") ?? null;
    };

    fireEvent.pointerDown(block, { button: 0, clientX: downX, clientY: 30 });
    // +4 px names the next frame and snaps back; +1 px is still the starting frame.
    expect([4, 1, 4, 1, 0].map(guideAt)).toEqual(Array(5).fill("2000000"));
    expect(guideAt(40)).toBeNull();
    guideAt(1);
    fireEvent.pointerUp(window, { clientX: downX + 1, clientY: 30 });

    expect(queryByTestId("timeline-snap-guide")).toBeNull();
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
  });

  it("keeps a short drag on an unselected clip as selection only", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { getByText } = renderTimeline({ selectedLayerId: null });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 30,
    });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });

    expect(block.style.left).toBe("0px");

    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  it("arms an unselected clip drag after a short delay without losing its small delta", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { getByText } = renderTimeline({ selectedLayerId: null });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 30,
    });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });
    expect(block.style.left).toBe("0px");

    act(() => {
      vi.advanceTimersByTime(1_000);
    });

    expect(block.style.left).toBe(`${(33_333 / 1_000_000) * 80}px`);

    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      layer.id,
      track.id,
      33_333,
      false,
    );
  });

  it("starts a selected clip drag without the temporal delay", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { getByText } = renderTimeline({ selectedLayerId: layer.id });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 30,
    });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });

    expect(block.style.left).toBe(`${(33_333 / 1_000_000) * 80}px`);

    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      layer.id,
      track.id,
      33_333,
      false,
    );
  });

  // The press that abandons a clip drag does only that: the app's own Escape
  // (here, restoring a maximized panel) waits for the next one.
  it("spends the Escape that abandons a clip drag", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const restore = vi.fn();
    renderHook(() => useEscapeRestoresPanel(true, restore));
    const { getByText } = renderTimeline({ selectedLayerId: layer.id });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });
    expect(useLayerDragStore.getState().drag).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useLayerDragStore.getState().drag, "Escape abandons the drag").toBeNull();
    expect(restore, "the abandoning Escape reaches no other handler").not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(restore, "with no drag live, Escape is the app's again").toHaveBeenCalledOnce();
  });

  // -------- Cross-track hit-testing --------
  //
  // Visual order is the reverse of the data array, so [bottom, mid, top]
  // renders top → bottom as rowTop, rowMid, rowBottom.

  const rowTop: TrackSummary = { ...track, id: "row-top", label: "Top", layers: [] };
  const rowMid: TrackSummary = { ...track, id: "row-mid", label: "Mid", layers: [] };
  const draggedLayer: LayerSummary = { ...layer, id: "dragged", label: "Dragged" };
  const rowBottom: TrackSummary = {
    ...track,
    id: "row-bottom",
    label: "Bottom",
    layers: [draggedLayer],
  };
  const threeRows = [rowBottom, rowMid, rowTop];

  function stubRect(el: Element, top: number, bottom: number) {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      top,
      bottom,
      height: bottom - top,
      y: top,
      left: 0,
      right: 1040,
      width: 1040,
      x: 0,
      toJSON: () => ({}),
    } as DOMRect);
  }

  // Give the lanes a vertical layout jsdom cannot produce on its own. The gap
  // between rowMid and rowBottom is what an expanded track's keyframe
  // sub-lanes occupy — the geometry an arithmetic row-offset table cannot see.
  //
  // The drop strip is measured by the SAME hit-test, so it gets the band it
  // actually renders in: immediately above the topmost lane. Without it the
  // strip's unlaid-out (0, 0) rect would tie with rowTop's and steal its band —
  // which is a fixture artifact, not app behaviour, and would send a lane-to-lane
  // drag to the spawn target.
  function stubLaneLayout(container: HTMLElement) {
    stubRect(
      container.querySelector('[data-testid="timeline-drop-strip"]')!,
      -14,
      0,
    );
    const bands: [number, number][] = [
      [0, 56], // rowTop
      [56, 112], // rowMid — its sub-lanes then fill 112 → 184
      [184, 240], // rowBottom
    ];
    container
      .querySelectorAll('[data-testid="track-lane"]')
      .forEach((el, i) => {
        const band = bands[i];
        if (!band) return;
        stubRect(el, band[0], band[1]);
      });
  }

  it("keeps a drag on the lane the DOM reports it is over", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { container, getByText } = renderTimeline({
      tracks: threeRows,
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    // Both ends stay inside rowBottom's measured band [184, 240).
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 214 });
    fireEvent.pointerUp(window, { clientX: 83, clientY: 214 });

    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      draggedLayer.id,
      rowBottom.id,
      33_333,
      false,
    );
  });

  it("lands a cross-track drag on the measured destination lane", () => {
    vi.useFakeTimers();
    const { container, getByText } = renderTimeline({
      tracks: threeRows,
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    // 80 is inside rowMid's own lane [56, 112).
    fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });

    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      draggedLayer.id,
      rowMid.id,
      0,
      false,
    );
    // A lane with room takes the clip itself; spawning stays the exception.
    expect(ipcMocks.moveLayersToNewTrack).not.toHaveBeenCalled();
  });

  it("shows the snap guide on a vertical-only cross-track move when clip edges already align", () => {
    vi.useFakeTimers();
    // Keep the playhead away from either edge: the target is the adjacent
    // clip boundary, not the playhead at composition zero.
    setPlayheadTimeUs(4_000_000);
    const neighbour: LayerSummary = {
      ...layer,
      id: "neighbour",
      label: "Neighbour",
      t_start_us: 2_000_000,
      t_end_us: 3_000_000,
    };
    const { container, getByText, queryByTestId } = renderTimeline({
      tracks: [rowBottom, { ...rowMid, layers: [neighbour] }, rowTop],
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
    expect(queryByTestId("timeline-snap-guide")?.getAttribute("data-snap-boundary-us"))
      .toBe("2000000");
    fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });

    expect(queryByTestId("timeline-snap-guide")).toBeNull();
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      draggedLayer.id, rowMid.id, 0, false,
    );
  });

  it.each([
    { fpsNum: 30, fpsDen: 1, driftUs: -1 },
    { fpsNum: 30, fpsDen: 1, driftUs: 1 },
    { fpsNum: 30_000, fpsDen: 1001, driftUs: -1 },
    { fpsNum: 30_000, fpsDen: 1001, driftUs: 1 },
  ])("shows the landed boundary for a track-only move with a same-frame tail (%j)", ({
    fpsNum, fpsDen, driftUs,
  }) => {
    vi.useFakeTimers();
    setPlayheadTimeUs(4_000_000);
    const boundaryUs = timeUsAtFrame(61, fpsNum, fpsDen);
    const nearlyAligned = { ...draggedLayer, t_end_us: boundaryUs + driftUs };
    const neighbour = {
      ...layer, id: "neighbour", label: "Neighbour",
      t_start_us: boundaryUs, t_end_us: timeUsAtFrame(91, fpsNum, fpsDen),
    };
    const { container, getByText, queryByTestId } = renderTimeline({
      tracks: [
        { ...rowBottom, layers: [nearlyAligned] },
        { ...rowMid, layers: [neighbour] },
        rowTop,
      ],
      selectedLayerId: nearlyAligned.id,
      fpsNum, fpsDen,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer")!;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
    expect(queryByTestId("timeline-snap-guide")?.getAttribute("data-snap-boundary-us"))
      .toBe(String(boundaryUs));
    fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
    expect(queryByTestId("timeline-snap-guide")).toBeNull();
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(nearlyAligned.id, rowMid.id, 0, false);
  });

  it("does not invent a guide for a purely vertical move with no matching edge", () => {
    vi.useFakeTimers();
    setPlayheadTimeUs(4_000_000);
    const neighbour: LayerSummary = {
      ...layer,
      id: "neighbour",
      label: "Neighbour",
      t_start_us: 2_100_000,
      t_end_us: 3_100_000,
    };
    const { container, getByText, queryByTestId } = renderTimeline({
      tracks: [rowBottom, { ...rowMid, layers: [neighbour] }, rowTop],
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
    expect(queryByTestId("timeline-snap-guide")).toBeNull();
    fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(draggedLayer.id, rowMid.id, 0, false);
  });

  it("draws a linked move at its zero-clamped landing and clears a target it cannot reach", () => {
    vi.useFakeTimers();
    const anchor = { ...draggedLayer, t_start_us: 1_000_000, t_end_us: 2_000_000 };
    const leading = { ...linkedLayer, label: "Leading", t_start_us: 500_000, t_end_us: 1_000_000 };
    const { container, getByText, queryByTestId } = renderTimeline({
      tracks: [
        { ...rowBottom, layers: [anchor] },
        { ...rowMid, layers: [leading] },
        rowTop,
      ],
      selectedLayerId: anchor.id,
      links: [{ id: "linked-move", layer_ids: [anchor.id, leading.id] }],
    });
    stubLaneLayout(container);
    const moving = getByText("Dragged").closest<HTMLElement>(".timeline-layer")!;
    const first = container.querySelector<HTMLElement>(`.timeline-layer[data-layer-id="${leading.id}"]`)!;
    fireEvent.pointerDown(moving, { button: 0, clientX: 120, clientY: 212 });
    fireEvent.pointerMove(window, { clientX: 40, clientY: 212 });

    expect(moving.style.left).toBe("40px");
    expect(first.style.left).toBe("0px");
    expect(queryByTestId("timeline-snap-guide")).toBeNull();

    fireEvent.pointerUp(window, { clientX: 40, clientY: 212 });
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(anchor.id, rowBottom.id, 0, false);
  });

  it("hands an expanded track's sub-lane band to the track that owns it", () => {
    vi.useFakeTimers();
    const { container, getByText } = renderTimeline({
      tracks: threeRows,
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 212 });
    // 150 is in the 112 → 184 sub-lane strip, which belongs to rowMid.
    fireEvent.pointerMove(window, { clientX: 80, clientY: 150 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 150 });

    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      draggedLayer.id,
      rowMid.id,
      0,
      false,
    );
  });

  it("never changes track without vertical travel, even if the measurement disagrees", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { container, getByText } = renderTimeline({
      tracks: threeRows,
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    // y=30 measures as rowTop while the clip lives on rowBottom. A horizontal
    // drag must still be a pure time move on its own track.
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });

    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      draggedLayer.id,
      rowBottom.id,
      33_333,
      false,
    );
  });

  it("keeps a motionless click on a clip a selection, never a track change", () => {
    vi.useFakeTimers();
    const { container, getByText } = renderTimeline({
      tracks: threeRows,
      selectedLayerId: draggedLayer.id,
    });
    stubLaneLayout(container);
    const block = getByText("Dragged").closest(".timeline-layer") as HTMLElement;

    // A disagreeing hit-test alone is not edit intent.
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });

    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  it("starts an explicit trim handle drag without the temporal delay", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { getByText } = renderTimeline({ selectedLayerId: null });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 160,
      top: 0,
      bottom: 48,
      width: 160,
      height: 48,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 160,
      clientY: 30,
    });
    fireEvent.pointerMove(window, { clientX: 163, clientY: 30 });

    expect(block.title).toContain("00:00:02:01");

    fireEvent.pointerUp(window, { clientX: 163, clientY: 30 });
    expect(ipcMocks.trimLayer).toHaveBeenCalledWith(
      layer.id,
      "out",
      2_033_333,
      false,
    );
  });

  it.each([
    { edge: "head", fromX: 0, toX: 3, previewUs: 33_333 },
    { edge: "tail", fromX: 160, toX: 163, previewUs: 2_000_000 },
  ])("keeps the playhead parked throughout a $edge trim with the real transport", ({ fromX, toX, previewUs }) => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    // Keep the engine's real time notifications: a seek-only mock hides the
    // feedback from the preview into the timeline's playhead store.
    const compositeFrame = vi.fn();
    const compositor = {
      setOutputClock: vi.fn(),
      setMasterPlayState: vi.fn(),
      getAudioGraph: () => null,
      setClockAnchor: vi.fn(),
      setScrubbing: vi.fn(),
      setAnchorTime: vi.fn(),
      compositeFrame,
      playableEndUs: () => 5_000_000,
      compositionDurationUs: () => 5_000_000,
    } as unknown as Compositor;
    const ticker = new Ticker();
    const audio = new PreviewAudioEngine({ ctx: { state: "running", currentTime: 0 }, dispose() {} } as unknown as AudioGraph, () => null);
    audio.onTimeUpdate(setPlayheadTimeUs);
    const engine = new PlaybackEngine({ compositor, ticker, audio });
    registerTransport(engine);
    engine.seek(500_000);
    const { getByText, unmount } = renderTimeline({});
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left: 0, right: 160, top: 0, bottom: 48,
      width: 160, height: 48, x: 0, y: 0, toJSON: () => ({}),
    });
    try {
      fireEvent.pointerDown(block, { button: 0, clientX: fromX, clientY: 30 });
      expect(playheadTimeUs()).toBe(500_000);
      fireEvent.pointerMove(window, { clientX: toX, clientY: 30 });
      expect(compositeFrame).toHaveBeenLastCalledWith(previewUs);
      expect(playheadTimeUs()).toBe(500_000);
      act(() => {
        vi.advanceTimersByTime(60);
        ticker.update(100);
      });
      expect(playheadTimeUs()).toBe(500_000);
      fireEvent.pointerUp(window, { clientX: toX, clientY: 30 });
      expect(ipcMocks.trimLayer).toHaveBeenCalled();
      expect(compositeFrame).toHaveBeenLastCalledWith(500_000);
      expect(playheadTimeUs()).toBe(500_000);
      act(() => engine.seek(1_000_000));
      expect(playheadTimeUs()).toBe(1_000_000);
    } finally {
      unmount();
      releaseTransport(engine);
      engine.dispose();
      audio.dispose();
      ticker.destroy();
    }
  });

  it.each(["left", "right"].flatMap((edge) =>
    ["release", "cancel", "escape", "blur", "unmount"].map((ending) => ({ edge, ending })),
  ))("keeps the playhead parked throughout a transition $edge edge drag ending in $ending", ({ edge, ending }) => {
    const compositeFrame = vi.fn();
    const compositor = {
      setOutputClock: vi.fn(),
      setMasterPlayState: vi.fn(),
      getAudioGraph: () => null,
      setClockAnchor: vi.fn(), setScrubbing: vi.fn(), setAnchorTime: vi.fn(),
      compositeFrame,
      playableEndUs: () => 5_000_000,
      compositionDurationUs: () => 5_000_000,
    } as unknown as Compositor;
    const ticker = new Ticker();
    const audio = new PreviewAudioEngine({ ctx: { state: "running", currentTime: 0 }, dispose() {} } as unknown as AudioGraph, () => null);
    audio.onTimeUpdate(setPlayheadTimeUs);
    const engine = new PlaybackEngine({ compositor, ticker, audio });
    registerTransport(engine);
    engine.seek(500_000);
    const onResize = vi.fn();
    const { container, unmount } = render(<TransitionChip
      chip={{ transition: { id: "transition", from_layer: layer.id, to_layer: "incoming",
        duration_us: 400_000, extended_us: 0, kind: { kind: "Crossfade" } },
        fromLayer: layer, toLayer: { ...layer, id: "incoming", t_start_us: 1_600_000, t_end_us: 4_000_000 },
        startUs: 1_600_000, endUs: 2_000_000, leftLimitUs: layer.t_start_us, rightLimitUs: 4_000_000,
        soundRoomFrames: { left: Infinity, right: Infinity } }}
      pxPerSec={100} laneHeight={48} slice="full" isSelected={false}
      bladeMode={false} fpsNum={30} fpsDen={1} onContextMenu={vi.fn()} onResize={onResize}
    />);
    try {
      const handle = container.querySelector(`[data-testid="transition-chip-edge-${edge}"]`)!;
      expect(handle).not.toBeNull();
      fireEvent.pointerDown(handle, { button: 0, clientX: 200 });
      fireEvent.pointerMove(window, { clientX: 190 });
      expect(playheadTimeUs()).toBe(500_000);
      expect(compositeFrame).toHaveBeenLastCalledWith(edge === "left" ? 1_500_000 : 1_866_667);
      if (ending === "release") fireEvent.pointerUp(window, { clientX: 190 });
      else if (ending === "cancel") fireEvent.pointerCancel(window);
      else if (ending === "escape") fireEvent.keyDown(window, { key: "Escape" });
      else if (ending === "blur") fireEvent.blur(window);
      else unmount();
      expect(onResize).toHaveBeenCalledTimes(ending === "release" ? 1 : 0);
      expect(compositeFrame).toHaveBeenLastCalledWith(500_000);
      expect(playheadTimeUs()).toBe(500_000);
      fireEvent.pointerMove(window, { clientX: 180 });
      fireEvent.pointerUp(window, { clientX: 180 });
      expect(onResize).toHaveBeenCalledTimes(ending === "release" ? 1 : 0);
      expect(playheadTimeUs()).toBe(500_000);
    } finally {
      fireEvent.pointerUp(window);
      unmount(); releaseTransport(engine); engine.dispose(); ticker.destroy();
    }
  });

  it("drives the monitor to the LAST KEPT frame during a tail trim and restores on release", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const seek = vi.fn();
    const pause = vi.fn();
    const transport = { play() {}, pause, seek, isPlaying: () => false };
    registerTransport(transport);
    setPlayheadTimeUs(500_000);
    const { getByText } = renderTimeline({ selectedLayerId: null });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 160,
      top: 0,
      bottom: 48,
      width: 160,
      height: 48,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(block, { button: 0, clientX: 160, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 163, clientY: 30 });

    // New end 2_033_333 (exclusive) → the monitor shows the last kept
    // frame's start, 2_000_000 (frame 60 @ 30fps) — not the boundary frame.
    expect(pause).toHaveBeenCalled();
    expect(seek).toHaveBeenCalledWith(2_000_000, "preview");

    fireEvent.pointerMove(window, { clientX: 168, clientY: 30 });
    // New end 2_100_000 → last kept frame 62 starts at 2_066_667.
    expect(seek).toHaveBeenCalledWith(2_066_667, "preview");

    fireEvent.pointerUp(window, { clientX: 168, clientY: 30 });
    // Gesture over: the playhead line and the monitor return to the
    // pre-trim park position.
    expect(playheadTimeUs()).toBe(500_000);
    expect(seek).toHaveBeenLastCalledWith(500_000);
    releaseTransport(transport);
  });

  it("clicking the content preview overlay still selects without seeking", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ selectedLayerId: null, onSeek });
    const preview = container.querySelector('[data-testid="timeline-visual-preview"]')!;
    fireEvent.pointerDown(preview, { button: 0, clientX: 50 });
    fireEvent.pointerUp(window, { clientX: 50 });
    fireEvent.click(preview);
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([layer.id]);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it.each(["linked", "unlinked", "mixed"] as const)(
    "switches the inspected clip within a %s selection without dropping any highlights",
    (mode) => {
      const extra = { ...layer, id: "layer-3", label: "Clip C", t_start_us: 4_000_000, t_end_us: 6_000_000 };
      const tracks = [{ ...linkedTrack, layers: mode === "mixed" ? [layer, linkedLayer, extra] : linkedTrack.layers }];
      const { container } = renderTimeline({ tracks, links: mode === "unlinked" ? [] : [link] });
      // Mirror App's subscription so the assertion reaches the real inspector,
      // not just the selection store.
      function Inspector() {
        const primary = usePrimaryLayerId();
        return <AttributePanel tracks={tracks} selectedLayerId={primary} onMutated={async () => {}}
          fpsNum={30} fpsDen={1} currentTimeUs={0} />;
      }
      const inspector = render(<Inspector />);
      const blocks = tracks[0]!.layers.map((clip, i) => {
        const block = container.querySelector<HTMLElement>(`[data-layer-id="${clip.id}"]`)!;
        vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
          left: i * 160, right: (i + 1) * 160, top: 0, bottom: 48,
          width: 160, height: 48, x: i * 160, y: 0, toJSON: () => ({}),
        });
        return block;
      });
      const click = (index: number, shiftKey = false) => {
        const event = { button: 0, clientX: index * 160 + 80, clientY: 24, shiftKey };
        fireEvent.pointerDown(blocks[index]!, event);
        fireEvent.pointerUp(window, event);
        fireEvent.click(blocks[index]!, event);
      };
      click(0);
      if (mode === "unlinked") click(1, true);
      if (mode === "mixed") click(2, true);
      const expectedIds = new Set(tracks[0]!.layers.map((clip) => clip.id));
      // Switch both ways, including an already-primary click. Neither the
      // linked siblings nor an unrelated selected clip may be dropped.
      for (const index of mode === "linked" ? [1, 0, 0, 1] : [0, 1, 1, 0]) {
        click(index);
        expect(layerIdsOf(currentSelection())).toEqual(expectedIds);
        expect(primaryLayerIdOf(currentSelection())).toBe(tracks[0]!.layers[index]!.id);
        expect(inspector.getByLabelText("Label")).toHaveProperty("value", tracks[0]!.layers[index]!.label);
        blocks.forEach((block, i) => {
          const outline = block.querySelector('[data-testid="layer-selection-outline"]');
          expect(outline).not.toBeNull();
          expect(outline!.getAttribute("data-primary")).toBe(String(i === index));
        });
      }
      expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
      expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
    },
  );

  it("writes plain, Alt escape, and Shift toggle link selection globally", () => {
    const { getByText } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
    });
    const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(first, { button: 0, clientX: 40 });
    fireEvent.pointerUp(window, { clientX: 40 });
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([layer.id, linkedLayer.id]);

    fireEvent.pointerDown(second, { button: 0, clientX: 200, altKey: true });
    fireEvent.pointerUp(window, { clientX: 200, altKey: true });
    expect(primaryLayerIdOf(currentSelection())).toBe(linkedLayer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([linkedLayer.id]);

    fireEvent.pointerDown(first, { button: 0, clientX: 40, shiftKey: true });
    fireEvent.pointerUp(window, { clientX: 40, shiftKey: true });
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(new Set(layerIdsOf(currentSelection()))).toEqual(
      new Set([layer.id, linkedLayer.id]),
    );

    // The same Shift+click again TAKES THE LINK BACK OUT — the additive
    // modifier toggles, so there is a way back from an over-wide selection
    // without starting over.
    fireEvent.pointerDown(first, { button: 0, clientX: 40, shiftKey: true });
    fireEvent.pointerUp(window, { clientX: 40, shiftKey: true });
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
    expect(layerIdsOf(currentSelection()).size).toBe(0);
  });

  // A selected clip has a ZERO drag-arm delay, so without the deselect check in
  // `onLayerPointerDown` the smallest wobble would move the clip the Shift+click
  // just dropped from the selection.
  it("does not drag a clip the Shift+click removed from the selection", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { getByText } = renderTimeline({ selectedLayerId: layer.id });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 30,
      shiftKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 30, shiftKey: true });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });

    expect(block.style.left).toBe("0px");

    fireEvent.pointerUp(window, { clientX: 200, clientY: 30, shiftKey: true });
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(layerIdsOf(currentSelection()).size).toBe(0);
  });

  describe("select all / deselect all", () => {
    // Both are timeline-scoped (ADR 0041) and this harness renders Timeline
    // bare, outside the dock Panel that would BE the region — so the region is
    // declared directly, as the link test below does.
    beforeEach(() => {
      setActiveRegion("timeline");
    });

    const pressSelectAll = () =>
      fireEvent.keyDown(window, { key: "a", code: "KeyA", ctrlKey: true });

    it("selects every clip on the rendered tracks", () => {
      renderTimeline({ tracks: [linkedTrack] });

      pressSelectAll();

      expect(new Set(layerIdsOf(currentSelection()))).toEqual(
        new Set([layer.id, linkedLayer.id]),
      );
      expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    });

    // The A/B Roll filter hides role-less tracks from the view entirely. A
    // Select All that reached them would arm the next Delete for clips that are
    // not on screen.
    it("leaves clips the A/B Roll filter hides out of the selection", () => {
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, display_mode: "AbRoll" },
      }));
      const hidden: TrackSummary = {
        ...track,
        id: "track-hidden",
        role: null,
        layers: [{ ...linkedLayer, id: "layer-hidden", label: "Hidden" }],
      };
      renderTimeline({ tracks: [track, hidden] });

      pressSelectAll();

      expect(Array.from(layerIdsOf(currentSelection()))).toEqual([
        layer.id,
      ]);
    });

    // Select All skips locks; inspection by an explicit click must not make
    // a bulk gesture include protected clips the user never chose.
    it("skips a locked track's clips", () => {
      const locked: TrackSummary = {
        ...track,
        id: "track-locked",
        locked: true,
        layers: [{ ...linkedLayer, id: "layer-locked", label: "Locked" }],
      };
      renderTimeline({ tracks: [track, locked] });

      pressSelectAll();

      expect(Array.from(layerIdsOf(currentSelection()))).toEqual([
        layer.id,
      ]);
    });

    // Select All follows the primary the user was inspecting, so the Attribute
    // panel does not jump to another clip.
    it("keeps a primary that survives the new selection", () => {
      renderTimeline({
        tracks: [linkedTrack],
        selectedLayerId: linkedLayer.id,
      });

      pressSelectAll();

      expect(primaryLayerIdOf(currentSelection())).toBe(linkedLayer.id);
      expect(layerIdsOf(currentSelection()).size).toBe(2);
    });

    it("drops the whole selection on Ctrl+Shift+A", () => {
      renderTimeline({ tracks: [linkedTrack] });
      pressSelectAll();
      expect(layerIdsOf(currentSelection()).size).toBe(2);

      fireEvent.keyDown(window, {
        key: "A",
        code: "KeyA",
        ctrlKey: true,
        shiftKey: true,
      });

      expect(layerIdsOf(currentSelection()).size).toBe(0);
      expect(primaryLayerIdOf(currentSelection())).toBeNull();
    });
  });

  // The clip menu's registry rows act on the SELECTION, so a right-click that
  // left the selection alone could delete or copy a clip other than the one
  // under the cursor. `onLayerPointerDown` deliberately ignores button 2 (a
  // right-press must not arm a drag), which is why the menu handler does the
  // selecting.
  describe("right-click selection", () => {
    it.each(["link", "unlink", "group"] as const)("runs %s from the menu on the complete selection", async (operation) => {
      const links = operation === "unlink" ? [link] : [];
      const previous = useProjectStore.getState().summary;
      useProjectStore.getState().apply(summaryFixture({ root: { tracks: [linkedTrack], links } }));
      const unregister = registerCommandProvider(() => [{
        id: "groupSelected", actionId: "groupSelected", labelKey: "actions.group_selected",
        enabled: canGroupSelection, run: groupSelected,
      }]);
      ipcMocks.linksCreate.mockClear();
      ipcMocks.linksDissolve.mockClear();
      ipcMocks.groupsCreate.mockClear();
      try {
        const { getByText } = renderTimeline({ tracks: [linkedTrack], links });
        act(() => setLayerSelection(linkedLayer.id, [layer.id, linkedLayer.id]));
        fireEvent.contextMenu(getByText("Clip A").closest(".timeline-layer")!, { clientX: 40, clientY: 30 });
        expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, linkedLayer.id]);
        const name = { link: "Link selected clips", unlink: "Unlink selected clips", group: "Group selected clips" }[operation];
        fireEvent.click(await screen.findByRole("menuitem", { name }));
        await waitFor(() => {
          if (operation === "unlink") expect(ipcMocks.linksDissolve).toHaveBeenCalledExactlyOnceWith(link.id);
          else if (operation === "link") expect(ipcMocks.linksCreate).toHaveBeenCalledExactlyOnceWith([layer.id, linkedLayer.id], false);
          else expect(ipcMocks.groupsCreate).toHaveBeenCalledExactlyOnceWith([layer.id, linkedLayer.id]);
        });
      } finally {
        cleanup();
        unregister();
        useProjectStore.getState().apply(previous);
      }
    });

    it("selects the clicked clip, link-aware, like a left click", () => {
      const { getByText } = renderTimeline({
        tracks: [linkedTrack],
        links: [link],
      });
      const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

      fireEvent.contextMenu(first, { clientX: 40, clientY: 30 });
      expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
      expect(
        Array.from(layerIdsOf(currentSelection())),
      ).toEqual([layer.id, linkedLayer.id]);
    });

    it("honours Alt to escape the link, the same as a left click", () => {
      const { getByText } = renderTimeline({
        tracks: [linkedTrack],
        links: [link],
      });
      const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

      fireEvent.contextMenu(second, { clientX: 200, clientY: 30, altKey: true });
      expect(
        Array.from(layerIdsOf(currentSelection())),
      ).toEqual([linkedLayer.id]);
    });

    // The clip menu's first section comes from the command registry, so the
    // rows carry the keys that do the same thing — the point of routing them
    // through `CommandContextItem` rather than hand-writing five labels.
    it("offers the registry rows with their accelerators", async () => {
      const unregister = registerCommandProvider(() => [
        { id: "copySelected", actionId: "copySelected", labelKey: "actions.copy_selected", run: () => {} },
        { id: "deleteSelected", actionId: "deleteSelected", labelKey: "actions.delete_selected", run: () => {} },
        { id: "splitAtPlayhead", actionId: "splitAtPlayhead", labelKey: "actions.split_at_playhead", run: () => {} },
      ]);
      try {
        const { getByText } = renderTimeline({ tracks: [linkedTrack] });
        const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
        fireEvent.contextMenu(first, { clientX: 40, clientY: 30 });

        const row = await screen.findByText("Split at playhead");
        expect(
          row.parentElement?.querySelector(".app-menu-item-accelerator")
            ?.textContent,
        ).toBe("Ctrl+B");
        // A row whose provider never mounted is omitted, never rendered dead:
        // `pasteAtPlayhead` and `moveToNewTrack` are absent here on purpose.
        expect(screen.queryByText("Paste clip at playhead")).toBeNull();
      } finally {
        unregister();
      }
    });

    // "Select four clips, right-click one, Delete" has to mean what it reads.
    // Collapsing to the clicked clip would silently shrink the target.
    it("keeps a multi-selection when the click lands inside it", () => {
      const { getByText } = renderTimeline({
        tracks: [linkedTrack],
        links: [link],
      });
      const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

      // Alt-select just Clip B, then Shift-extend back over Clip A's link so
      // the selection holds both and its primary is NOT the clip about to be
      // right-clicked.
      fireEvent.pointerDown(second, { button: 0, clientX: 200, altKey: true });
      fireEvent.pointerUp(window, { clientX: 200, altKey: true });
      const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
      fireEvent.pointerDown(first, { button: 0, clientX: 40, shiftKey: true });
      fireEvent.pointerUp(window, { clientX: 40, shiftKey: true });
      const before = currentSelection();

      fireEvent.contextMenu(second, { clientX: 200, clientY: 30 });
      expect(layerIdsOf(currentSelection())).toEqual(layerIdsOf(before));
      expect(primaryLayerIdOf(currentSelection())).toBe(linkedLayer.id);
    });

    it("describes the right-clicked video even when another selected clip was primary", async () => {
      const clicked = { ...tinyVideoLayer, id: "clicked-video", label: "Clicked video", t_end_us: 2_000_000 };
      const tracks = [{ ...track, layers: [layer, clicked] }];
      const previous = useProjectStore.getState().summary;
      useProjectStore.getState().apply(summaryFixture({ root: { tracks } }));
      const describe = vi.fn(() => describeTarget()?.id);
      const unregister = registerCommandProvider(() => [{
        id: "describeSelected", labelKey: "actions.describe_selected",
        enabled: canDescribeSelection, run: () => { describe(); },
      }]);
      try {
        const { getByText } = renderTimeline({ tracks });
        act(() => setLayerSelection(layer.id, [layer.id, clicked.id]));
        fireEvent.contextMenu(getByText("Clicked video").closest(".timeline-layer")!, { clientX: 40, clientY: 30 });
        const item = await screen.findByRole("menuitem", { name: "Describe selected clip content" });
        expect(item.getAttribute("aria-disabled")).not.toBe("true");
        fireEvent.click(item);
        expect(describe).toHaveReturnedWith(clicked.id);
        expect([...layerIdsOf(currentSelection())]).toEqual([layer.id, clicked.id]);
      } finally {
        cleanup();
        unregister();
        useProjectStore.getState().apply(previous);
      }
    });

    it.each([false, true])("disables the gesture's selected clips without expanding links again (Alt: %s)", async (altKey) => {
      ipcMocks.setLayersEnabled.mockClear();
      const { getByText } = renderTimeline({ tracks: [linkedTrack], links: [link] });
      const first = getByText("Clip A").closest(".timeline-layer")!;
      fireEvent.pointerDown(first, { button: 0, clientX: 40, altKey });
      fireEvent.pointerUp(window, { clientX: 40, altKey });
      fireEvent.contextMenu(first, { clientX: 40, clientY: 30 });
      const ids = altKey ? [layer.id] : [layer.id, linkedLayer.id];
      const name = altKey ? "Disable clip" : "Disable 2 clips";
      fireEvent.click(await screen.findByRole("menuitem", { name }));
      await waitFor(() => expect(ipcMocks.setLayersEnabled).toHaveBeenCalledExactlyOnceWith(ids, false));
    });

    it.each([true, false])("sets the entire selection in one call (all enabled: %s)", async (allEnabled) => {
      const tracks = [{ ...linkedTrack, layers: [layer, { ...linkedLayer, enabled: allEnabled }] }];
      ipcMocks.setLayersEnabled.mockClear();
      const { getByText } = renderTimeline({ tracks });
      act(() => setLayerSelection(linkedLayer.id, [layer.id, linkedLayer.id]));
      fireEvent.contextMenu(getByText("Clip A").closest(".timeline-layer")!, { clientX: 40, clientY: 30 });
      const name = allEnabled ? "Disable 2 clips" : "Enable 2 clips";
      fireEvent.click(await screen.findByRole("menuitem", { name }));
      await waitFor(() => expect(ipcMocks.setLayersEnabled).toHaveBeenCalledExactlyOnceWith(
        [layer.id, linkedLayer.id], !allEnabled,
      ));
    });
  });

  it("links the complete global selection through the existing shortcut", async () => {
    // `toggleLinkSelected` is timeline-scoped (ADR 0041) and this harness renders
    // Timeline bare, outside the dock Panel that would BE the region — so the
    // region is declared directly. Under test here is the link fan-out, not
    // the scope gate (`useShortcuts.test.tsx` owns that).
    setActiveRegion("timeline");
    const { getByText } = renderTimeline({
      tracks: [linkedTrack],
      links: [],
    });
    const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(first, { button: 0, clientX: 40 });
    fireEvent.pointerUp(window, { clientX: 40 });
    fireEvent.pointerDown(second, { button: 0, clientX: 200, shiftKey: true });
    fireEvent.pointerUp(window, { clientX: 200, shiftKey: true });
    fireEvent.keyDown(window, { key: "l", code: "KeyL", ctrlKey: true });

    await waitFor(() => {
      expect(ipcMocks.linksCreate).toHaveBeenCalledWith(
        [layer.id, linkedLayer.id],
        false,
      );
    });
  });

  it("keeps the layer root overflow visible while the visual preview clips its own content", () => {
    const { container } = renderTimeline({});
    const block = container.querySelector(".timeline-layer") as HTMLElement;
    const preview = container.querySelector(
      '[data-testid="timeline-visual-preview"]',
    ) as HTMLElement;

    expect(block.className).not.toContain("overflow-hidden");
    expect(preview.className).toContain("overflow-hidden");
  });

  it("hides labels and avoids preview requests for clips narrower than 16px", () => {
    const { container, queryByText } = renderTimeline({ tracks: [tinyVideoTrack] });
    expect(queryByText("Tiny Video")).toBeNull();
    expect(container.querySelector('[data-testid="timeline-visual-preview"]')).toBeNull();
  });

  it("draws the blade mark in the time-mark overlay at the hovered cut point", () => {
    const { container } = renderTimeline({ bladeMode: true });
    const block = container.querySelector(".timeline-layer")!;
    fireEvent.pointerMove(block, { clientX: 80, buttons: 0 });

    const mark = container.querySelector<HTMLElement>('[data-testid="timeline-blade-mark"]');
    expect(mark?.style.left).toBe("80px");
    // Same layer as the playhead, so it reaches the ruler and cannot sit a
    // pixel off it.
    expect(mark?.closest('[data-testid="timeline-time-mark-overlay"]')).not.toBeNull();
    expect(mark?.closest('[data-testid="timeline-track-viewport"]')).toBeNull();
    expect(container.querySelector('[data-testid="timeline-snap-guide"]')).toBeNull();

    fireEvent.pointerLeave(block);
    expect(container.querySelector('[data-testid="timeline-blade-mark"]')).toBeNull();
  });

  it("draws the blade mark solid over exactly the clips the click would cut", () => {
    // Hovered clip, a linked sibling that spans the cut, a linked sibling that
    // ends before it, and an unlinked clip that spans it.
    const sibling = { ...layer, id: "sibling", label: "Sibling" };
    const missed = { ...layer, id: "missed", label: "Missed", t_start_us: 0, t_end_us: 500_000 };
    const other = { ...layer, id: "other", label: "Other" };
    const tracks = [
      { ...track, id: "t1", layers: [layer] },
      { ...track, id: "t2", layers: [sibling] },
      { ...track, id: "t3", layers: [missed, { ...other, t_start_us: 600_000 }] },
    ];
    const links = [{ id: "link", layer_ids: [layer.id, sibling.id, missed.id] }];
    const { container } = renderTimeline({ bladeMode: true, tracks, links });
    const rows = new Map([[layer.id, 0], [sibling.id, 1], [missed.id, 2], [other.id, 2]]);
    for (const [id, row] of rows) {
      const block = container.querySelector<HTMLElement>(`.timeline-layer[data-layer-id="${id}"]`)!;
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
        left: 0, right: 160, top: 40 + row * 60, bottom: 88 + row * 60,
        width: 160, height: 48, x: 0, y: 40 + row * 60, toJSON: () => ({}),
      });
    }
    const hovered = container.querySelector(`.timeline-layer[data-layer-id="${layer.id}"]`)!;
    const cuts = () => Object.fromEntries(
      [...container.querySelectorAll<HTMLElement>('[data-testid="timeline-blade-cut"]')]
        .map((el) => [el.dataset.layerId, [el.style.top, el.style.height]]),
    );

    fireEvent.pointerMove(hovered, { clientX: 80, buttons: 0 });
    expect(cuts()).toEqual({ [layer.id]: ["40px", "48px"], [sibling.id]: ["100px", "48px"] });

    // The click would cut the hovered clip alone, and the mark says so at once.
    act(() => setLinkOverride(true));
    expect(cuts()).toEqual({ [layer.id]: ["40px", "48px"] });
  });

  it("marks a snapped blade cut on the mark itself", () => {
    const target = { ...layer, id: "target", label: "Target", t_start_us: 1_500_000, t_end_us: 3_000_000 };
    const { container } = renderTimeline({
      bladeMode: true, tracks: [track, { ...track, id: "t2", layers: [target] }],
    });
    const block = container.querySelector(`.timeline-layer[data-layer-id="${layer.id}"]`)!;
    const mark = () => container.querySelector<HTMLElement>('[data-testid="timeline-blade-mark"]');

    fireEvent.pointerMove(block, { clientX: 118, buttons: 0 });
    expect(mark()?.dataset.atUs).toBe("1500000");
    expect(mark()?.dataset.snapped).toBe("true");
    expect(container.querySelector('[data-testid="timeline-snap-guide"]')).toBeNull();

    fireEvent.pointerMove(block, { clientX: 118, buttons: 0, ctrlKey: true, metaKey: true });
    expect(mark()?.dataset.snapped).toBe("false");
    expect(mark()?.dataset.atUs).not.toBe("1500000");
  });

  // Mod pressed or released with the pointer still sends no pointer event. The
  // mark has to follow it anyway, and the click must cut where the mark stood.
  // Both modifier flags, so each case holds on either platform's Mod.
  it.each([
    { name: "pressed", before: {}, key: "keyDown", after: MOD_FLAGS, snapped: "false" },
    { name: "released", before: MOD_FLAGS, key: "keyUp", after: {}, snapped: "true" },
  ] as const)("moves the blade mark when Mod is $name with the pointer still, and cuts there", async ({
    before, key, after, snapped,
  }) => {
    ipcMocks.splitLayerLinked.mockClear();
    const target = { ...layer, id: "target", label: "Target", t_start_us: 1_500_000, t_end_us: 3_000_000 };
    const { container } = renderTimeline({
      bladeMode: true, tracks: [track, { ...track, id: "t2", layers: [target] }],
    });
    const block = container.querySelector(`.timeline-layer[data-layer-id="${layer.id}"]`)!;
    const mark = () => container.querySelector<HTMLElement>('[data-testid="timeline-blade-mark"]');

    fireEvent.pointerMove(block, { clientX: 118, buttons: 0, ...before });
    expect(mark()?.dataset.snapped).not.toBe(snapped);
    fireEvent[key](window, { key: "Control", ...NO_MOD_FLAGS, ...after });
    expect(mark()?.dataset.snapped).toBe(snapped);
    const shownAtUs = Number(mark()?.dataset.atUs);

    fireEvent.pointerDown(block, { button: 0, clientX: 118, ...after });
    await waitFor(() => expect(ipcMocks.splitLayerLinked).toHaveBeenCalledTimes(1));
    expect(ipcMocks.splitLayerLinked.mock.calls[0]!.slice(0, 2)).toEqual([layer.id, shownAtUs]);
  });

  // The clip-drag twin of the case above: the clip and its guide follow Mod at
  // a still pointer, and the release commits where the clip was drawn.
  it.each([
    { name: "pressed", before: {}, key: "keyDown", after: MOD_FLAGS, guide: null },
    { name: "released", before: MOD_FLAGS, key: "keyUp", after: {}, guide: "1500000" },
  ] as const)("moves the dragged clip when Mod is $name with the pointer still, and commits there", async ({
    before, key, after, guide,
  }) => {
    const target = { ...layer, id: "target", label: "Target", t_start_us: 1_500_000, t_end_us: 3_000_000 };
    const { getByText, queryByTestId } = renderTimeline({
      selectedLayerId: layer.id, tracks: [track, { ...track, id: "t2", layers: [target] }],
    });
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const guideAt = () => queryByTestId("timeline-snap-guide")?.getAttribute("data-snap-boundary-us") ?? null;

    // +118 px puts the head at 1.475 s, inside the snap radius of the 1.5 s edge.
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30, ...before });
    fireEvent.pointerMove(window, { clientX: 198, clientY: 30, ...before });
    expect(guideAt()).not.toBe(guide);
    fireEvent[key](window, { key: "Control", ...NO_MOD_FLAGS, ...after });
    expect(guideAt()).toBe(guide);
    const shownLeft = block.style.left;

    fireEvent.pointerUp(window, { clientX: 198, clientY: 30, ...after });
    await waitFor(() => expect(ipcMocks.moveLayer).toHaveBeenCalledTimes(1));
    const committedStartUs = Number(ipcMocks.moveLayer.mock.calls[0]![2]);
    expect(`${(committedStartUs / 1_000_000) * 80}px`).toBe(shownLeft);
  });

  it.each(["cancel", "blur", "escape", "unmount"])("does not leave ruler seeking armed after %s", (ending) => {
    const onSeek = vi.fn();
    const { container, unmount } = renderTimeline({ onSeek });
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;
    fireEvent.pointerDown(ruler, { button: 0, clientX: 100, pointerId: 1 });
    expect(onSeek).toHaveBeenCalled();
    if (ending === "cancel") fireEvent.pointerCancel(window, { pointerId: 1 });
    else if (ending === "blur") fireEvent.blur(window);
    else if (ending === "escape") fireEvent.keyDown(window, { key: "Escape" });
    else unmount();
    onSeek.mockClear();
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 1 });
    // Even another edit gesture must not inherit the abandoned scrub.
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("dragging on the ruler scrubs the playhead repeatedly", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ selectedLayerId: layer.id, onSeek });
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;
    fireEvent.pointerDown(ruler, { button: 0, clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 300 });
    fireEvent.pointerUp(window, { clientX: 300 });
    // pointerdown seeks once; the drag-scrub pointermove seeks again.
    expect(onSeek.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(Array.from(layerIdsOf(currentSelection()))).toEqual([layer.id]);
  });

  it("pins the ruler and playhead head during vertical timeline scrolling", () => {
    const { container } = renderTimeline({});
    const ruler = container.querySelector('[data-testid="timeline-ruler"]') as HTMLElement;
    const rulerCorner = container.querySelector(
      '[data-testid="timeline-ruler-corner"]',
    ) as HTMLElement;
    const playheadHead = container.querySelector(
      '[data-testid="timeline-playhead-head"]',
    ) as HTMLElement;
    const playheadHeadShape = container.querySelector(
      '[data-testid="timeline-playhead-head-shape"]',
    ) as HTMLElement;

    expect(ruler.className).toContain("sticky");
    expect(ruler.className).toContain("top-0");
    expect(rulerCorner.closest('[data-testid="timeline-track-viewport"]')).toBeNull();
    expect(playheadHead.closest('[data-testid="timeline-track-viewport"]')).toBeNull();
    expect(playheadHead.closest('[data-testid="timeline-time-mark-overlay"]')).not.toBeNull();
    expect(playheadHead.classList.contains("top-0")).toBe(true);
    expect(playheadHeadShape.classList.contains("top-0.5")).toBe(true);
  });

  it("starts with a longer ruler and matching trailing edit workspace", () => {
    const { container } = renderTimeline({});
    const ruler = container.querySelector(
      '[data-testid="timeline-ruler"]',
    ) as HTMLElement;
    const canvas = container.querySelector(
      '[data-testid="timeline-canvas"]',
    ) as HTMLElement;

    // Longer than the 5 s composition itself, by the extent the geometry plans
    // for a timeline with no laid-out viewport (jsdom's).
    const planned = computeTimelineExtent({
      durationUs: 5_000_000,
      pxPerSec: DEFAULT_PX_PER_SEC,
      viewportWidthPx: 0,
    }).widthPx;
    expect(Number.parseFloat(ruler.style.width)).toBeGreaterThan(5 * DEFAULT_PX_PER_SEC);
    expect(ruler.style.width).toBe(`${planned}px`);
    expect(canvas.style.width).toBe(ruler.style.width);
  });

  it.each([
    {
      fpsNum: 30,
      fpsDen: 1,
      oneFrameUs: 33_333,
    },
    {
      fpsNum: 60,
      fpsDen: 1,
      oneFrameUs: 16_667,
    },
  ])(
    "trims a layer down to one frame by dragging its right edge at $fpsNum/$fpsDen fps",
    async ({ fpsNum, fpsDen, oneFrameUs }) => {
      const onMutated = vi.fn().mockResolvedValue(undefined);
      const { getByText } = renderTimeline({
        selectedLayerId: layer.id,
        onMutated,
        fpsNum,
        fpsDen,
      });
      const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
        left: 0,
        right: 160,
        top: 0,
        bottom: 48,
        width: 160,
        height: 48,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const oneFrameEdgeX = (oneFrameUs / 1_000_000) * 80;
      fireEvent.pointerDown(block, { button: 0, clientX: 160, clientY: 24 });
      fireEvent.pointerMove(window, { clientX: oneFrameEdgeX, clientY: 24 });

      expect(block.title).toContain("00:00:00:00 → 00:00:00:01");

      fireEvent.pointerUp(window, { clientX: oneFrameEdgeX, clientY: 24 });
      await waitFor(() => {
        expect(ipcMocks.trimLayer).toHaveBeenCalledWith(
          layer.id,
          "out",
          oneFrameUs,
          false,
        );
      });
      expect(onMutated).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      fpsNum: 30,
      fpsDen: 1,
      lastFrameStartUs: 1_966_667,
      lastFrameLabel: "00:00:01:29",
    },
    {
      fpsNum: 60,
      fpsDen: 1,
      lastFrameStartUs: 1_983_333,
      lastFrameLabel: "00:00:01:59",
    },
  ])(
    "trims a layer down to one frame by dragging its left edge at $fpsNum/$fpsDen fps",
    async ({ fpsNum, fpsDen, lastFrameStartUs, lastFrameLabel }) => {
      const onMutated = vi.fn().mockResolvedValue(undefined);
      const { getByText } = renderTimeline({
        selectedLayerId: layer.id,
        onMutated,
        fpsNum,
        fpsDen,
      });
      const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
        left: 0,
        right: 160,
        top: 0,
        bottom: 48,
        width: 160,
        height: 48,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const lastFrameEdgeX = (lastFrameStartUs / 1_000_000) * 80;
      fireEvent.pointerDown(block, { button: 0, clientX: 0, clientY: 24 });
      fireEvent.pointerMove(window, { clientX: lastFrameEdgeX, clientY: 24 });

      expect(block.title).toContain(`${lastFrameLabel} → 00:00:02:00`);

      fireEvent.pointerUp(window, { clientX: lastFrameEdgeX, clientY: 24 });
      await waitFor(() => {
        expect(ipcMocks.trimLayer).toHaveBeenCalledWith(
          layer.id,
          "in",
          lastFrameStartUs,
          false,
        );
      });
      expect(onMutated).toHaveBeenCalledOnce();
    },
  );

  it("extends an existing one-frame clip by one frame instead of forcing 100 ms", async () => {
    const oneFrameLayer: LayerSummary = {
      ...layer,
      id: "one-frame-layer",
      label: "One frame",
      t_end_us: 33_333,
    };
    const oneFrameTrack: TrackSummary = { ...track, layers: [oneFrameLayer] };
    const { container } = renderTimeline({
      tracks: [oneFrameTrack],
      selectedLayerId: oneFrameLayer.id,
    });
    const block = container.querySelector(".timeline-layer") as HTMLElement;
    // Measured wide enough to have trim edges: at this zoom one frame is a
    // sliver, which only moves, and the trim clamp is the subject here.
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 24,
      top: 0,
      bottom: 48,
      width: 24,
      height: 48,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const oneFrameWidthPx = (33_333 / 1_000_000) * 80;
    fireEvent.pointerDown(block, { button: 0, clientX: 22, clientY: 24 });
    fireEvent.pointerMove(window, {
      clientX: 22 + oneFrameWidthPx,
      clientY: 24,
    });
    expect(block.title).toContain("00:00:00:00 → 00:00:00:02");

    fireEvent.pointerUp(window, {
      clientX: 22 + oneFrameWidthPx,
      clientY: 24,
    });
    await waitFor(() => {
      expect(ipcMocks.trimLayer).toHaveBeenCalledWith(
        oneFrameLayer.id,
        "out",
        66_667,
        false,
      );
    });
  });

  it("moves a clip too narrow to trim, even when pressed at its edge", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { container } = renderTimeline({ selectedLayerId: layer.id });
    const block = container.querySelector(".timeline-layer") as HTMLElement;
    const narrowPx = UI_METRICS.timeline.layerTrimMin - 1;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      left: 0, right: narrowPx, top: 0, bottom: 48, width: narrowPx, height: 48,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.pointerMove(block, { clientX: narrowPx - 1, clientY: 24, buttons: 0 });
    expect(block.style.cursor).not.toBe("ew-resize");
    fireEvent.pointerDown(block, { button: 0, clientX: narrowPx - 1, clientY: 24 });
    fireEvent.pointerMove(window, { clientX: narrowPx + 20, clientY: 24 });
    fireEvent.pointerUp(window, { clientX: narrowPx + 20, clientY: 24 });

    expect(ipcMocks.trimLayer).not.toHaveBeenCalled();
    expect(ipcMocks.moveLayer).toHaveBeenCalledOnce();
  });

  it("moves a selection with an authorized transition overlap", async () => {
    ipcMocks.moveLayers.mockClear();
    const incoming = { ...linkedLayer, t_start_us: 1_600_000 };
    const transition: TransitionSummary = { id: "slide", from_layer: layer.id, to_layer: incoming.id,
      duration_us: 400_000, extended_us: 0, kind: { kind: "Slide", direction: "up" } };
    const { getByText, container } = renderTimeline({ tracks: [{ ...track, layers: [layer, incoming] }], transitions: [transition], fpsNum: 60 });
    act(() => setLayerSelection(layer.id, [layer.id, incoming.id]));
    fireEvent.pointerDown(getByText("Clip A").closest(".timeline-layer")!, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 30 });
    expect(useLayerDragStore.getState().drag?.validity).toBe("valid");
    expect(container.querySelector<HTMLElement>('[data-testid="transition-chip"]')!.style.left).toBe("208px");
    fireEvent.pointerUp(window, { clientX: 160, clientY: 30 });
    await waitFor(() => expect(ipcMocks.moveLayers).toHaveBeenCalledOnce());
  });

  it("keeps the transition window above linked participant chrome", () => {
    const incoming = { ...linkedLayer, t_start_us: 1_600_000 };
    const transition: TransitionSummary = { id: "slide", from_layer: layer.id, to_layer: incoming.id,
      duration_us: 400_000, extended_us: 0, kind: { kind: "Slide", direction: "up" } };
    useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AbRoll" } }));
    const hidden = { ...layer, id: "hidden-icon" };
    const { container } = renderTimeline({ tracks: [{ ...track, layers: [layer, incoming] },
      { ...track, id: "hidden-track", role: null, transient: true, layers: [hidden] }],
      links: [{ id: "hidden-link", layer_ids: [layer.id, hidden.id] }], transitions: [transition] });
    const chip = container.querySelector('[data-testid="transition-chip"]')!;
    const zTier = (el: Element) => Math.max(0, ...[...el.classList].map((c) => Number(/^z-\[(\d+)\]$/.exec(c)?.[1] ?? 0)));
    const blocks = [...container.querySelectorAll('.timeline-layer')];
    expect(zTier(chip)).toBeGreaterThan(Math.max(...blocks.map(zTier)));
  });

  it.each([
    { linked: false, linksOff: false },
    { linked: false, linksOff: true },
    { linked: true, linksOff: false },
  ])("promotes the grabbed clip and moves the complete selection (%j)", async ({ linked, linksOff }) => {
    ipcMocks.moveLayers.mockClear();
    setLinkOverride(linksOff);
    const { getByText } = renderTimeline({ tracks: [linkedTrack], links: linked ? [link] : [] });
    act(() => setLayerSelection(linkedLayer.id, [layer.id, linkedLayer.id]));
    const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(first, { button: 0, clientX: 0, clientY: 30 });
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id, linkedLayer.id]));
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    fireEvent.pointerMove(window, { clientX: 80, clientY: 30 });
    expect(first.style.left).toBe("80px");
    expect(second.style.left).toBe("240px");
    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });
    await waitFor(() => expect(ipcMocks.moveLayers).toHaveBeenCalledWith(
      [{ layerId: layer.id, trackId: track.id }, { layerId: linkedLayer.id, trackId: track.id }],
      layer.id, 1_000_000,
    ));
    expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id, linkedLayer.id]));
  });

  it.each(["click", "drag"])("link override narrows an already-selected pair on %s", async (gesture) => {
    ipcMocks.moveLayers.mockClear();
    // Leave room for Clip A to move alone without colliding with its partner.
    const partner = { ...linkedLayer, t_start_us: 4_000_000, t_end_us: 6_000_000 };
    const { getByText } = renderTimeline({ tracks: [{ ...track, layers: [layer, partner] }], links: [link] });
    act(() => setLayerSelection(layer.id, [layer.id, linkedLayer.id]));
    act(() => setLinkOverride(true));
    const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(first, { button: 0, clientX: 0, clientY: 30 });
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id]));
    if (gesture === "drag") {
      fireEvent.pointerMove(window, { clientX: 80, clientY: 30 });
      expect(first.style.left).toBe("80px");
      expect(second.style.left).toBe("320px");
    }
    fireEvent.pointerUp(window, { clientX: gesture === "drag" ? 80 : 0, clientY: 30 });
    if (gesture === "drag") {
      await waitFor(() => expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
        layer.id, track.id, 1_000_000, true,
      ));
    } else {
      expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    }
    expect(ipcMocks.moveLayers).not.toHaveBeenCalled();
    act(() => setLinkOverride(false));
    fireEvent.pointerDown(first, { button: 0, clientX: 0, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 0, clientY: 30 });
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id, linkedLayer.id]));
  });

  it.each([false, true])("previews, snaps and commits the whole selection (linked: %s)", async (linked) => {
    ipcMocks.moveLayers.mockClear();
    setPlayheadTimeUs(4_000_000);
    const target = { ...layer, id: "target-edge", label: "Target", t_start_us: 1_000_000 };
    const top = { ...track, id: "top", layers: [target] };
    const middle = { ...track, id: "middle", layers: [linkedLayer] };
    const { container, getByText, queryByTestId } = renderTimeline({
      tracks: [track, middle, top], links: linked ? [link] : [],
    });
    stubRaiseLayout(container);
    const lanes = [...container.querySelectorAll<HTMLElement>('[data-testid="track-lane"]')];
    const sourceLane = lanes.find((el) => el.dataset.trackId === track.id)!;
    const targetLane = lanes.find((el) => el.dataset.trackId === middle.id)!;
    const y = sourceLane.getBoundingClientRect().top + 25;
    const targetY = targetLane.getBoundingClientRect().top + 25;
    act(() => setLayerSelection(layer.id, [layer.id, linkedLayer.id]));
    fireEvent.pointerDown(getByText("Clip A").closest(".timeline-layer")!, { button: 0, clientX: 80, clientY: y });
    fireEvent.pointerMove(window, { clientX: 80, clientY: targetY });
    expect(getByText("Clip A").closest('[data-testid="track-lane"]')?.getAttribute("data-track-id")).toBe("middle");
    expect(getByText("Clip B").closest('[data-testid="track-lane"]')?.getAttribute("data-track-id")).toBe("top");
    expect(queryByTestId("timeline-snap-guide")?.getAttribute("data-snap-boundary-us")).toBe("2000000");
    fireEvent.pointerUp(window, { clientX: 80, clientY: targetY });
    expect(queryByTestId("timeline-snap-guide")).toBeNull();
    await waitFor(() => expect(ipcMocks.moveLayers).toHaveBeenCalledWith(
      [{ layerId: layer.id, trackId: "middle" }, { layerId: linkedLayer.id, trackId: "top" }], layer.id, 0,
    ));
  });

  it("previews every linked layer during and immediately after a move drag", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { getByText } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
      selectedLayerId: layer.id,
      onMutated,
    });

    const first = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const second = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    expect(first.style.left).toBe("0px");
    expect(second.style.left).toBe("160px");

    fireEvent.pointerDown(first, { button: 0, clientX: 0, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 30 });

    expect(first.style.left).toBe("80px");
    expect(second.style.left).toBe("240px");

    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });

    await waitFor(() => {
      expect(ipcMocks.moveLayer).toHaveBeenCalledWith(layer.id, track.id, 1_000_000, false);
      expect(first.style.left).toBe("80px");
      expect(second.style.left).toBe("240px");
    });
  });

  function showDuplicateDestinations(container: HTMLElement) {
    const viewport = container.querySelector('[data-testid="timeline-track-viewport"]')!;
    Object.defineProperty(viewport, "clientWidth", { value: headerColumnPx() + 10 * DEFAULT_PX_PER_SEC });
    fireEvent.resize(window);
  }

  // Premiere's Alt+drag on a linked clip copies both halves: one ghost per
  // member during the drag, both sources left in place, and ONE `paste_layers`
  // with the dragged seed first — the op reads the drop position as the seed's.
  it("Alt+drag duplicates the whole link in one paste, sources untouched", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    const { getByText, container } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
      onMutated,
    });
    // The whole link selected, as a plain click leaves it: a selected clip arms
    // the drag at once, and a selection covering every member narrows nothing.
    act(() => setLayerSelection(layer.id, [layer.id, linkedLayer.id]));

    showDuplicateDestinations(container);
    const source = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    const sibling = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(source, {
      button: 0,
      clientX: 0,
      clientY: 30,
      altKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 30, altKey: true });

    const previews = Array.from(
      container.querySelectorAll<HTMLElement>('[data-duplicate-preview="true"]'),
    );
    expect(source.style.left).toBe("0px");
    expect(sibling.style.left).toBe("160px");
    expect(previews.map((ghost) => ghost.style.left).sort()).toEqual([
      "400px",
      "560px",
    ]);

    fireEvent.pointerUp(window, { clientX: 400, clientY: 30, altKey: true });

    await waitFor(() => {
      expect(ipcMocks.pasteLayers).toHaveBeenCalledWith(
        [layer.id, linkedLayer.id],
        5_000_000,
        track.id,
      );
    });
    expect(ipcMocks.pasteLayers).toHaveBeenCalledTimes(1);
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  // The escape is the selection: Alt on the body already means duplicate, so a
  // selection narrowed to one member BEFORE the drag (an Alt+click first) is
  // what makes the copy a single, unlinked clone.
  it("Alt+drag after an Alt+click duplicates only the selected member", async () => {
    const { getByText, container } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
      selectedLayerId: layer.id,
    });

    showDuplicateDestinations(container);
    const source = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(source, {
      button: 0,
      clientX: 0,
      clientY: 30,
      altKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 30, altKey: true });

    expect(
      container.querySelectorAll('[data-duplicate-preview="true"]'),
    ).toHaveLength(1);

    fireEvent.pointerUp(window, { clientX: 400, clientY: 30, altKey: true });

    await waitFor(() => {
      expect(ipcMocks.pasteLayers).toHaveBeenCalledWith(
        [layer.id],
        5_000_000,
        track.id,
      );
    });
  });

  // A collision on ANY destination refuses the whole set — here the sibling's
  // landing spot overlaps the untouched sources — and nothing is created.
  it("blocks a whole-link duplicate when one member's destination collides", () => {
    const { getByText, container } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
    });
    act(() => setLayerSelection(layer.id, [layer.id, linkedLayer.id]));
    showDuplicateDestinations(container);
    const source = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(source, {
      button: 0,
      clientX: 0,
      clientY: 30,
      altKey: true,
    });
    // At 3 s Clip A's copy (3–5 s) overlaps the untouched Clip B (2–4 s);
    // Clip B's own copy (5–7 s) is clear. One member colliding is enough.
    fireEvent.pointerMove(window, { clientX: 240, clientY: 30, altKey: true });

    const previews = Array.from(
      container.querySelectorAll<HTMLElement>('[data-duplicate-preview="true"]'),
    );
    expect(previews).toHaveLength(2);
    expect(previews.every((ghost) => ghost.dataset.dragValidity === "collision")).toBe(
      true,
    );

    fireEvent.pointerUp(window, { clientX: 240, clientY: 30, altKey: true });
    expect(ipcMocks.pasteLayers).not.toHaveBeenCalled();
  });

  it("blocks an Alt+drag duplicate that would overlap its source", () => {
    const { getByText, container } = renderTimeline({
      tracks: [track],
      selectedLayerId: layer.id,
    });
    const source = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(source, {
      button: 0,
      clientX: 0,
      clientY: 30,
      altKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 30, altKey: true });

    const preview = container.querySelector(
      '[data-duplicate-preview="true"]',
    ) as HTMLElement;
    expect(source.style.left).toBe("0px");
    expect(preview.dataset.dragValidity).toBe("collision");

    fireEvent.pointerUp(window, { clientX: 80, clientY: 30, altKey: true });
    expect(ipcMocks.pasteLayers).not.toHaveBeenCalled();
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  it("shows a collision state and blocks an existing visual clip move before IPC", () => {
    const { getByText } = renderTimeline({
      tracks: [linkedTrack],
      links: [],
      selectedLayerId: linkedLayer.id,
    });
    const moving = getByText("Clip B").closest(".timeline-layer") as HTMLElement;

    // Move Clip B from [2s, 4s) to [1s, 3s), overlapping Clip A [0s, 2s).
    fireEvent.pointerDown(moving, { button: 0, clientX: 160, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 30 });

    expect(moving.dataset.dragValidity).toBe("collision");
    expect(
      moving.querySelector('[data-testid="layer-drag-invalid-badge"]'),
    ).not.toBeNull();

    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  it("allows an existing visual clip to move over audio on the same track", () => {
    const audio: LayerSummary = {
      ...layer,
      id: "audio-1",
      label: "Audio bed",
      kind: "Audio",
      t_start_us: 1_900_000,
      t_end_us: 2_000_000,
      params: {
        kind: "Audio",
        media_id: "media-audio",
        media_label: "audio.wav",
        src_in_us: 0,
        src_out_us: 100_000,
        gain_db: staticNum(0),
        pan: staticNum(0),
        fade_in_us: 0,
        fade_out_us: 0,
        mute: false,
        role: "music",
      },
    };
    const movingVisual: LayerSummary = {
      ...linkedLayer,
      id: "moving-visual",
      label: "Moving visual",
    };
    const mixedTrack: TrackSummary = {
      ...track,
      layers: [audio, movingVisual],
    };
    const { getByText } = renderTimeline({
      tracks: [mixedTrack],
      selectedLayerId: movingVisual.id,
    });
    const moving = getByText("Moving visual").closest(
      ".timeline-layer",
    ) as HTMLElement;

    fireEvent.pointerDown(moving, { button: 0, clientX: 160, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 30 });

    expect(moving.dataset.dragValidity).toBe("valid");
    expect(
      moving.querySelector('[data-testid="layer-drag-invalid-badge"]'),
    ).toBeNull();

    fireEvent.pointerUp(window, { clientX: 80, clientY: 30 });
    expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
      movingVisual.id,
      track.id,
      1_000_000,
      false,
    );
  });

  it("marks every link ghost invalid when a sibling would collide", () => {
    const anchor: LayerSummary = {
      ...layer,
      id: "link-anchor",
      label: "Link anchor",
      t_start_us: 0,
      t_end_us: 1_000_000,
    };
    const sibling: LayerSummary = {
      ...linkedLayer,
      id: "link-sibling",
      label: "Link sibling",
      t_start_us: 2_000_000,
      t_end_us: 3_000_000,
    };
    const blocker: LayerSummary = {
      ...layer,
      id: "link-blocker",
      label: "Blocker",
      t_start_us: 4_000_000,
      t_end_us: 5_000_000,
    };
    const collisionTrack: TrackSummary = {
      ...track,
      layers: [anchor, sibling, blocker],
    };
    const collisionLink: LinkSummary = {
      id: "collision-link",
      layer_ids: [anchor.id, sibling.id],
    };
    const { getByText } = renderTimeline({
      tracks: [collisionTrack],
      links: [collisionLink],
      selectedLayerId: anchor.id,
    });
    const anchorBlock = getByText("Link anchor").closest(
      ".timeline-layer",
    ) as HTMLElement;
    const siblingBlock = getByText(/Link siblin/).closest(
      ".timeline-layer",
    ) as HTMLElement;

    // +2s keeps the two link members adjacent, but moves the sibling onto Blocker.
    fireEvent.pointerDown(anchorBlock, { button: 0, clientX: 0, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 30 });

    expect(anchorBlock.dataset.dragValidity).toBe("collision");
    expect(siblingBlock.dataset.dragValidity).toBe("collision");
    expect(
      anchorBlock.querySelector('[data-testid="layer-drag-invalid-badge"]'),
    ).not.toBeNull();
    expect(
      siblingBlock.querySelector('[data-testid="layer-drag-invalid-badge"]'),
    ).toBeNull();

    fireEvent.pointerUp(window, { clientX: 160, clientY: 30 });
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
  });

  it.each(["AbRoll", "AllTracks"] as const)(
    "renders the same duration-sized media ghost in %s mode",
    (displayMode) => {
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, display_mode: displayMode },
      }));
      const payload = mediaDragPayload(sourceMedia);
      useMediaDragStore.getState().begin(payload);
      const { container } = renderTimeline({ media: [sourceMedia] });
      const lane = container.querySelector('[data-testid="track-lane"]') as HTMLElement;
      vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
        left: 0,
        right: 1040,
        top: 0,
        bottom: 64,
        width: 1040,
        height: 64,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const dataTransfer = {
        types: [MEDIA_DRAG_TYPE],
        dropEffect: "copy",
        getData: () => JSON.stringify(payload),
      };

      // At 80 px/s this pointer maps to 3s only after subtracting the
      // 32px cursor-in-ghost offset. The 3s source therefore spans 3s→6s.
      const dragOver = createEvent.dragOver(lane, { dataTransfer });
      Object.defineProperty(dragOver, "clientX", {
        value: MEDIA_DRAG_CURSOR_OFFSET_PX + 240,
      });
      fireEvent(lane, dragOver);

      const ghost = container.querySelector(
        '[data-testid="media-drop-ghost"]',
      ) as HTMLElement;
      expect(ghost.dataset.validity).toBe("valid");
      expect(ghost.dataset.startUs).toBe("3000000");
      expect(ghost.dataset.endUs).toBe("6000000");
      expect(ghost.style.left).toBe("240px");
      expect(ghost.style.width).toBe("240px");
      expect(ghost.classList.contains("media-drop-ghost")).toBe(true);
      // The card collapses INTO the ghost: its target lies inside the ghost's
      // box (the lane's rect is stubbed at the origin, so both share one space).
      const target = useMediaDragStore.getState().dropTarget!.absorptionTarget!;
      const box = {
        left: Number.parseFloat(ghost.style.left),
        top: Number.parseFloat(ghost.style.top),
        width: Number.parseFloat(ghost.style.width),
        height: Number.parseFloat(ghost.style.height),
      };
      expect(target.width).toBeGreaterThan(0);
      expect(target.height).toBeGreaterThan(0);
      expect(target.left).toBeGreaterThanOrEqual(box.left);
      expect(target.left + target.width).toBeLessThanOrEqual(box.left + box.width);
      expect(target.top).toBeGreaterThanOrEqual(box.top);
      expect(target.top + target.height).toBeLessThanOrEqual(box.top + box.height);
    },
  );

  it("transfers the media ghost and guide between lanes despite a stale leave", () => {
    setPlayheadTimeUs(3_000_000);
    const bRollTrack: TrackSummary = {
      ...track,
      id: "track-2",
      label: "S2",
      role: "b-roll",
      layers: [],
    };
    const payload = mediaDragPayload(sourceMedia);
    useMediaDragStore.getState().begin(payload);
    const { container, unmount } = renderTimeline({
      tracks: [track, bRollTrack],
      media: [sourceMedia],
    });
    const lanes = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="track-lane"]'),
    );
    expect(lanes).toHaveLength(2);
    const [aRollLane, bRollLane] = lanes as [HTMLElement, HTMLElement];
    vi.spyOn(aRollLane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1040,
      top: 0,
      bottom: 64,
      width: 1040,
      height: 64,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(bRollLane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1040,
      top: 64,
      bottom: 128,
      width: 1040,
      height: 64,
      x: 0,
      y: 64,
      toJSON: () => ({}),
    });
    const dataTransfer = {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "copy",
      getData: () => JSON.stringify(payload),
    };
    const dragOver = (lane: HTMLElement, clientY: number) => {
      const event = createEvent.dragOver(lane, { dataTransfer });
      Object.defineProperties(event, {
        clientX: { value: MEDIA_DRAG_CURSOR_OFFSET_PX + 240 },
        clientY: { value: clientY },
      });
      fireEvent(lane, event);
    };
    const laneStates = () =>
      lanes.map((lane) => ({
        focused:
          lane.classList.contains("outline-blue-300/80") ||
          lane.classList.contains("bg-blue-500/10"),
        ghostCount: lane.querySelectorAll('[data-testid="media-drop-ghost"]')
          .length,
      }));

    dragOver(aRollLane, 32);
    const onARoll = laneStates();

    // The incoming lane must claim the one active focus without depending on
    // the outgoing lane first receiving a trustworthy dragleave event.
    dragOver(bRollLane, 96);
    fireEvent.dragLeave(aRollLane, { dataTransfer });
    const onBRoll = laneStates();
    const guide = () => container.querySelector('[data-testid="timeline-snap-guide"]');
    expect(guide()?.getAttribute("data-snap-boundary-us")).toBe("3000000");

    dragOver(aRollLane, 32);
    const backOnARoll = laneStates();
    fireEvent.drop(aRollLane, { dataTransfer: { ...dataTransfer, getData: () => "" } });
    expect(guide()).toBeNull();
    expect(useMediaDragStore.getState().dropTarget).toBeNull();

    dragOver(bRollLane, 96);
    expect(guide()?.getAttribute("data-snap-boundary-us")).toBe("3000000");
    unmount();
    expect(useMediaDragStore.getState().dropTarget).toBeNull();

    expect([onARoll, onBRoll, backOnARoll]).toEqual([
      [
        { focused: true, ghostCount: 1 },
        { focused: false, ghostCount: 0 },
      ],
      [
        { focused: false, ghostCount: 0 },
        { focused: true, ghostCount: 1 },
      ],
      [
        { focused: true, ghostCount: 1 },
        { focused: false, ghostCount: 0 },
      ],
    ]);
  });

  it("marks a collision and blocks the drop before IPC", () => {
    const payload = mediaDragPayload(sourceMedia);
    useMediaDragStore.getState().begin(payload);
    const { container } = renderTimeline({ media: [sourceMedia] });
    const lane = container.querySelector('[data-testid="track-lane"]') as HTMLElement;
    vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1040,
      top: 0,
      bottom: 64,
      width: 1040,
      height: 64,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const dataTransfer = {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "copy",
      getData: () => JSON.stringify(payload),
    };

    const dragOver = createEvent.dragOver(lane, { dataTransfer });
    // start=1s, end=4s; overlaps the existing visual clip at [0s,2s).
    Object.defineProperty(dragOver, "clientX", {
      value: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
    });
    fireEvent(lane, dragOver);
    expect(
      container.querySelector('[data-testid="media-drop-ghost"]')
        ?.getAttribute("data-validity"),
    ).toBe("collision");

    const drop = createEvent.drop(lane, { dataTransfer });
    Object.defineProperty(drop, "clientX", {
      value: MEDIA_DRAG_CURSOR_OFFSET_PX + 80,
    });
    fireEvent(lane, drop);
    expect(ipcMocks.addMediaLayer).not.toHaveBeenCalled();
  });

  // -------- The drop strip (docs/features.md#track-placement) --------

  const stripOf = (container: HTMLElement): HTMLElement => {
    const strip = container.querySelector(
      '[data-testid="timeline-drop-strip"]',
    ) as HTMLElement;
    // jsdom lays nothing out; the strip needs a box for the pointer-to-time math.
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1040,
      top: 0,
      bottom: DROP_STRIP_HEIGHT_PX,
      width: 1040,
      height: DROP_STRIP_HEIGHT_PX,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    return strip;
  };

  it("reserves the strip's row in flow and keeps it a seam with no drag in flight", () => {
    const { container } = renderTimeline({});
    const strip = container.querySelector(
      '[data-testid="timeline-drop-strip"]',
    ) as HTMLElement;
    const spacer = container.querySelector(
      '[data-testid="timeline-drop-strip-header"]',
    ) as HTMLElement;

    // Both columns paint the row, or every header below it loses its lane.
    // The row is reserved whether or not a drag is in flight: one that
    // appeared mid-gesture would reflow the timeline under the pointer.
    expect(strip.style.height).toBe(`${DROP_STRIP_HEIGHT_PX}px`);
    expect(spacer.style.height).toBe(strip.style.height);
    expect(strip.dataset.armed).toBe("false");
    // Idle the body is a dashed rule and the header an insertion arrow — a seam, not a
    // lane. No release hint, no ghost. The arrow is a landmark, not a control: it must
    // not sit on the canvas where a drop lands.
    expect(strip.textContent).toBe("");
    expect(
      container.querySelectorAll('[data-testid="timeline-drop-strip-seam"]'),
    ).toHaveLength(1);
    // Not a child of the hit row: overflowing a child would paint under the
    // first lane's opaque fill.
    expect(
      strip.querySelector('[data-testid="timeline-drop-strip-seam"]'),
    ).toBeNull();
    expect(
      spacer.querySelector('[data-testid="timeline-drop-strip-seam"]'),
    ).toBeNull();
    expect(spacer.querySelector('[data-testid="timeline-drop-strip-add"]')).not.toBeNull();
    // Both cells explain the row the same way.
    expect(spacer.title).not.toBe("");
    expect(strip.title).toBe(spacer.title);
    expect(strip.querySelector('[data-testid="timeline-drop-strip-add"]')).toBeNull();
    expect(strip.querySelector('[data-testid="timeline-drop-strip-hint"]')).toBeNull();

    // With no lane yet there is still exactly one rule, on the strip's edge.
    cleanup();
    const empty = renderTimeline({ tracks: [] }).container;
    expect(
      empty.querySelectorAll('[data-testid="timeline-drop-strip-seam"]'),
    ).toHaveLength(1);
  });

  it("spawns a lane and places the clip when a media drag is released on the strip", async () => {
    const payload = mediaDragPayload(sourceMedia);
    useMediaDragStore.getState().begin(payload);
    const { container } = renderTimeline({ media: [sourceMedia] });
    const strip = stripOf(container);
    const dataTransfer = {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "none",
      getData: () => JSON.stringify(payload),
    };
    const at = MEDIA_DRAG_CURSOR_OFFSET_PX + 240;

    const dragOver = createEvent.dragOver(strip, { dataTransfer });
    Object.defineProperty(dragOver, "clientX", { value: at });
    fireEvent(strip, dragOver);

    // The strip owns the highlight through the same claim protocol the lanes
    // use, and a lane that does not exist yet cannot collide.
    expect(useMediaDragStore.getState().dropTarget?.trackId).toBe(SPAWN_TRACK_ID);
    const ghost = container.querySelector(
      '[data-testid="timeline-drop-strip-ghost"]',
    ) as HTMLElement;
    expect(ghost.dataset.validity).toBe("spawn");
    expect(ghost.dataset.startUs).toBe("3000000");
    expect(ghost.dataset.endUs).toBe("6000000");
    expect(
      container.querySelector('[data-testid="timeline-drop-strip-hint"]'),
    ).not.toBeNull();

    const drop = createEvent.drop(strip, { dataTransfer });
    Object.defineProperty(drop, "clientX", { value: at });
    fireEvent(strip, drop);

    await waitFor(() => {
      expect(ipcMocks.addTrack).toHaveBeenCalledOnce();
      expect(ipcMocks.addMediaLayer).toHaveBeenCalledWith(
        "spawned-track",
        sourceMedia.id,
        3_000_000,
      );
    });
  });

  it("leaves a lane drop landing on that lane, with no lane spawned", async () => {
    const emptyTrack: TrackSummary = { ...track, layers: [] };
    const payload = mediaDragPayload(sourceMedia);
    useMediaDragStore.getState().begin(payload);
    const { container } = renderTimeline({
      tracks: [emptyTrack],
      media: [sourceMedia],
    });
    const lane = container.querySelector(
      '[data-testid="track-lane"]',
    ) as HTMLElement;
    vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1040,
      top: 14,
      bottom: 78,
      width: 1040,
      height: 64,
      x: 0,
      y: 14,
      toJSON: () => ({}),
    } as DOMRect);
    const dataTransfer = {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "none",
      getData: () => JSON.stringify(payload),
    };
    const at = MEDIA_DRAG_CURSOR_OFFSET_PX + 240;

    const drop = createEvent.drop(lane, { dataTransfer });
    Object.defineProperty(drop, "clientX", { value: at });
    fireEvent(lane, drop);

    await waitFor(() => {
      expect(ipcMocks.addMediaLayer).toHaveBeenCalledWith(
        emptyTrack.id,
        sourceMedia.id,
        3_000_000,
      );
    });
    expect(ipcMocks.addTrack).not.toHaveBeenCalled();
  });

  // -------- The strip's OTHER event model: a pointer-driven clip drag --------
  //
  // A media-pool drag is HTML5 drag-and-drop and a clip drag is pointer-driven,
  // and they converge on this one row. These cases exist because the failure mode
  // is one mechanism working while the other silently does nothing: every one of
  // them would still pass on the placement policy alone.

  /// The strip above the lanes, laid out the way it renders. The lanes follow it
  /// in visual order, so lane i owns `[14 + 56i, 70 + 56i)`.
  const stubRaiseLayout = (container: HTMLElement): HTMLElement => {
    const strip = stripOf(container); // band [0, 14)
    container
      .querySelectorAll('[data-testid="track-lane"]')
      .forEach((el, i) => stubRect(el, 14 + i * 56, 70 + i * 56));
    return strip;
  };

  const stripState = (strip: HTMLElement) => ({
    armed: strip.dataset.armed,
    lit: strip.dataset.lit,
    hints: strip.querySelectorAll('[data-testid="timeline-drop-strip-hint"]')
      .length,
  });

  /// The raise's own preview, which lives in the strip and on no lane: the
  /// destination is a track that does not exist yet, so there is no row to host
  /// a chip and the source lane has released the clip it is losing.
  const stripGhosts = (strip: HTMLElement): HTMLElement[] => [
    ...strip.querySelectorAll<HTMLElement>(
      '[data-testid="timeline-drop-strip-clip-ghost"]',
    ),
  ];

  it("lights the strip and raises an existing clip onto a fresh lane", async () => {
    const { container, getByText } = renderTimeline({
      selectedLayerId: layer.id,
    });
    const strip = stubRaiseLayout(container);
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    // Straight up out of the lane's band [14, 70) into the strip's [0, 14).
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 7 });

    // Armed and lit from a drag that publishes to no media-drag store.
    expect(stripState(strip)).toEqual({ armed: "true", lit: "true", hints: 1 });
    // The preview moved INTO the strip, and the lane the clip is leaving let go
    // of it. Both halves matter: the strip is the only row that can host a
    // preview of a lane that does not exist yet, and a chip left behind on the
    // source lane says the clip is staying (`previewTrackId`).
    const [ghost] = stripGhosts(strip);
    expect(ghost?.dataset.layerId).toBe(layer.id);
    expect(container.querySelectorAll(".timeline-layer")).toHaveLength(0);
    // `spawn` is a destination being created, not a refusal — the ghost must not
    // wear the collision chrome or the gesture reads as blocked.
    expect(ghost?.dataset.validity).toBe("spawn");

    fireEvent.pointerUp(window, { clientX: 80, clientY: 7 });

    await waitFor(() => {
      // Straight up, so the landing is the clip's own head — a raise names a
      // time whether or not the pointer moved it, the way a cross-lane move
      // names one.
      expect(ipcMocks.moveLayersToNewTrack).toHaveBeenCalledWith([layer.id], {
        layerId: layer.id,
        tStartUs: 0,
      });
    });
    // The one create-and-move operation, never decomposed into add-then-move.
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.addTrack).not.toHaveBeenCalled();
  });

  it("carries a raise's horizontal travel onto the new lane", () => {
    // The regression this guards: the strip used to pin `deltaUs` to 0, so a
    // clip dragged diagonally into it snapped back to where it started at the
    // moment the pointer crossed the seam — the one destination in the timeline
    // that did not stay under the hand carrying it.
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, tail_snap_enabled: false },
    }));
    const { container, getByText } = renderTimeline({
      selectedLayerId: layer.id,
    });
    const strip = stubRaiseLayout(container);
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    // Up into the strip AND 3 px right — one frame at 80 px/s and 30 fps.
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 7 });

    // The promise is on screen before release: the ghost in the strip has moved
    // one frame, and the strip's hint sits at the head it is about to land on.
    const [ghost] = stripGhosts(strip);
    expect(ghost?.dataset.startUs).toBe("33333");
    expect(ghost?.style.left).toBe(`${(33_333 / 1_000_000) * 80}px`);
    expect(stripState(strip).lit).toBe("true");

    fireEvent.pointerUp(window, { clientX: 83, clientY: 7 });

    return waitFor(() => {
      expect(ipcMocks.moveLayersToNewTrack).toHaveBeenCalledWith([layer.id], {
        layerId: layer.id,
        tStartUs: 33_333,
      });
    });
  });

  it("keeps the raise on screen for the round trip, not flashing it home", async () => {
    // The regression this guards is the release, where the one above guards the
    // drag: the raise wrote no promise, so `end()` handed the clip straight back
    // to its old lane at its old time until the refreshed project arrived — a
    // flash of exactly the state the gesture had just spent itself undoing.
    //
    // The commit never resolves, so the whole assertion sits inside that round
    // trip. A promise keyed on `SPAWN_TRACK_ID` is what covers it: no lane can
    // draw a clip whose destination has no id yet, and the strip can.
    ipcMocks.moveLayersToNewTrack.mockReturnValue(new Promise<string>(() => {}));
    try {
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, tail_snap_enabled: false },
      }));
      const { container, getByText } = renderTimeline({
        selectedLayerId: layer.id,
      });
      const strip = stubRaiseLayout(container);
      const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

      fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
      fireEvent.pointerMove(window, { clientX: 83, clientY: 7 });
      fireEvent.pointerUp(window, { clientX: 83, clientY: 7 });

      await waitFor(() =>
        expect(ipcMocks.moveLayersToNewTrack).toHaveBeenCalled(),
      );
      // Still in the strip, still one frame along — the promise, drawn where the
      // live ghost was.
      const [ghost] = stripGhosts(strip);
      expect(ghost?.dataset.startUs).toBe("33333");
      // And NOT back on the lane it is leaving. This is the assertion that fails
      // on the old behaviour, where the clip reappeared at 0 on its old lane.
      expect(container.querySelectorAll(".timeline-layer")).toHaveLength(0);
    } finally {
      ipcMocks.moveLayersToNewTrack.mockReset();
      ipcMocks.moveLayersToNewTrack.mockResolvedValue("raised-track");
    }
  });

  it("raises a whole link onto the ONE new lane", async () => {
    const { container, getByText } = renderTimeline({
      tracks: [linkedTrack],
      links: [link],
      selectedLayerId: layer.id,
    });
    stubRaiseLayout(container);
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 7 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 7 });

    // The drag's own subject set, exactly as a cross-lane move would carry it.
    await waitFor(() => {
      expect(ipcMocks.moveLayersToNewTrack).toHaveBeenCalledWith(
        [layer.id, linkedLayer.id],
        // One landing positions the whole set — the seed's. Every other member
        // holds its phase to it, which is the mutation's contract, not a second
        // number the drag has to send.
        { layerId: layer.id, tStartUs: 0 },
      );
    });
  });

  // Two lanes, one clip each, linked — the shape a raise has to judge as a set
  // rather than one clip at a time. `tracks` is bottom-of-z-stack first, so the
  // SECOND entry renders in the top lane band.
  const twoLaneLink = (
    lower: LayerSummary,
    upper: LayerSummary,
    upperTrack: Partial<TrackSummary> = {},
  ) => ({
    tracks: [
      { ...track, id: "lane-lower", label: "Lower", layers: [lower] },
      {
        ...track,
        id: "lane-upper",
        label: "Upper",
        role: null,
        layers: [upper],
        ...upperTrack,
      },
    ] as TrackSummary[],
    links: [
      { id: "raise-link", layer_ids: [lower.id, upper.id] },
    ] as LinkSummary[],
  });

  it("refuses a subject set that would overlap itself on the one new lane", () => {
    const anchor: LayerSummary = { ...layer, id: "raise-anchor", label: "Anchor" };
    const overlapping: LayerSummary = {
      ...layer,
      id: "raise-overlap",
      label: "Overlapping",
      t_start_us: 1_000_000,
      t_end_us: 3_000_000,
    };
    const { container, getByText } = renderTimeline({
      ...twoLaneLink(anchor, overlapping),
      selectedLayerId: anchor.id,
    });
    const strip = stubRaiseLayout(container);
    // "Anchor" lives on the lower lane, which renders SECOND — band [70, 126).
    const block = getByText("Anchor").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 98 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 7 });

    // `collision` out-ranks `spawn`: one empty lane cannot hold both. A raise
    // takes the WHOLE set, so both bars are in the row wearing the verdict.
    expect(stripGhosts(strip).map((g) => g.dataset.validity)).toEqual([
      "collision",
      "collision",
    ]);
    // And the row itself says so, where it used to light blue over a drop it
    // was about to refuse.
    expect(strip.className).toContain("bg-red-500/25");

    fireEvent.pointerUp(window, { clientX: 80, clientY: 7 });
    expect(ipcMocks.moveLayersToNewTrack).not.toHaveBeenCalled();
  });

  it("refuses a raise whose subject sits on a locked lane", () => {
    const anchor: LayerSummary = { ...layer, id: "raise-anchor", label: "Anchor" };
    const pinned: LayerSummary = {
      ...layer,
      id: "raise-pinned",
      label: "Pinned",
      t_start_us: 3_000_000,
      t_end_us: 4_000_000,
    };
    const { container, getByText } = renderTimeline({
      ...twoLaneLink(anchor, pinned, { locked: true }),
      selectedLayerId: anchor.id,
    });
    const strip = stubRaiseLayout(container);
    const block = getByText("Anchor").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 98 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 7 });

    // The times do not overlap, so `locked` is the only verdict that can refuse
    // this — and it out-ranks `spawn`, which is why the strip is not a way around
    // a lock rather than a case anyone had to branch on.
    expect(stripGhosts(strip).map((g) => g.dataset.validity)).toEqual([
      "locked",
      "locked",
    ]);
    // Amber, not red: a lock is not an overlap, and the row uses the same
    // vocabulary a lane does.
    expect(strip.className).toContain("bg-amber-500/25");

    fireEvent.pointerUp(window, { clientX: 80, clientY: 7 });
    expect(ipcMocks.moveLayersToNewTrack).not.toHaveBeenCalled();
  });

  it("never offers the strip to a clip on a locked lane", () => {
    const lockedTrack: TrackSummary = { ...track, locked: true };
    const { container, getByText } = renderTimeline({
      tracks: [lockedTrack],
      selectedLayerId: layer.id,
    });
    const strip = stubRaiseLayout(container);
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 7 });

    // The gesture never armed, so there is nothing for the strip to offer.
    expect(stripState(strip)).toEqual({ armed: "false", lit: "false", hints: 0 });

    fireEvent.pointerUp(window, { clientX: 80, clientY: 7 });
    expect(ipcMocks.moveLayersToNewTrack).not.toHaveBeenCalled();
  });

  it("withholds the strip from an Alt+drag duplicate", async () => {
    const { container, getByText } = renderTimeline({
      selectedLayerId: layer.id,
    });
    const strip = stubRaiseLayout(container);
    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 0,
      clientY: 40,
      altKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 320, clientY: 7, altKey: true });

    // A duplicate lowers to `pasteLayers`, which needs a lane that exists, so the
    // strip stays dark and the copy lands on the source's own lane.
    //
    // The fallback is not a silent surprise, which is what makes it defensible:
    // the duplicate ghost renders on that source lane at the dragged position
    // (asserted below), so the row and the time the copy will take are both on
    // screen before release. Suppressing the release instead would leave the
    // gesture showing a landing spot it then refuses to use.
    expect(stripState(strip)).toEqual({ armed: "true", lit: "false", hints: 0 });
    const ghost = container.querySelector(
      '[data-duplicate-preview="true"]',
    ) as HTMLElement;
    expect(ghost).not.toBeNull();
    expect(ghost.style.left).toBe("320px");

    fireEvent.pointerUp(window, { clientX: 320, clientY: 7, altKey: true });

    await waitFor(() => {
      expect(ipcMocks.pasteLayers).toHaveBeenCalledWith(
        [layer.id],
        4_000_000,
        track.id,
      );
    });
    expect(ipcMocks.moveLayersToNewTrack).not.toHaveBeenCalled();
  });
});

/// The two columns paint the same rows in the same order. A row present in one
/// and missing from the other — or taller in one than the other — slides every
/// header beneath it out of line with its lane, and the failure is silent: the
/// timeline simply reads wrong.
describe("Timeline row alignment", () => {
  const q = (c: HTMLElement, id: string): HTMLElement =>
    c.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

  /// One keyed param, so expanding the track adds exactly one sub-lane row to
  /// both columns — the row the arithmetic hit-tests used to lose.
  const keyedTrack: TrackSummary = {
    ...track,
    layers: [
      {
        ...tinyVideoLayer,
        id: "keyed-1",
        t_end_us: 2_000_000,
        params: {
          ...tinyVideoLayer.params,
          kind: "VideoClip",
          opacity: {
            mode: "Keyframed", extrapolate: { before: "Hold", after: "Hold" },
            value: [{ id: "kf-1", t_us: 0, value: 1, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, continuity: "Broken", segment: { kind: "Linear" } }],
          },
        } as LayerSummary["params"],
      },
    ],
  };

  /// Every row that declares its own height, header cell against body lane:
  /// the marker and drop-strip rows, then per track its header against its
  /// lane and each keyframe sub-lane against the header-column cell the grid
  /// pairs it with.
  const pairs = (c: HTMLElement): [string, string][] => {
    const out: [string, string][] = [
      [
        q(c, "timeline-marker-lane-header").style.height,
        q(c, "timeline-marker-lane").style.height,
      ],
      [
        q(c, "timeline-drop-strip-header").style.height,
        q(c, "timeline-drop-strip").style.height,
      ],
    ];
    for (const row of c.querySelectorAll<HTMLElement>('[data-testid="timeline-track-row"]')) {
      out.push([
        row.querySelector<HTMLElement>('[data-testid="track-header"]')!.style.height,
        row.querySelector<HTMLElement>('[data-testid="track-lane"]')!.style.height,
      ]);
      const subLanes = [...row.querySelectorAll<HTMLElement>('[data-testid="kf-sublane"]')];
      if (subLanes.length === 0) continue;
      // A two-column grid: the sub-lanes' body cell sits right after the
      // header cell that holds their headers, one child per sub-lane.
      const headerCells = [
        ...subLanes[0]!.parentElement!.previousElementSibling!.children,
      ] as HTMLElement[];
      expect(headerCells).toHaveLength(subLanes.length);
      subLanes.forEach((lane, i) => out.push([headerCells[i]!.style.height, lane.style.height]));
    }
    return out;
  };

  it("keeps ruler, marker and add-track surfaces outside track editing", () => {
    const { container } = renderTimeline({});
    const viewport = q(container, "timeline-track-viewport");
    for (const id of ["timeline-ruler", "timeline-marker-lane", "timeline-drop-strip"]) {
      expect(viewport.contains(q(container, id))).toBe(false);
    }
    expect(viewport.contains(q(container, "track-lane"))).toBe(true);
  });

  it("keeps every header cell as tall as its lane, at every track count", () => {
    // Every track on screen, whatever mode an earlier case left behind.
    useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: "AllTracks" } }));
    for (const tracks of [[], [track], [track, linkedTrack]]) {
      const { container, unmount } = renderTimeline({ tracks });
      // The marker and drop-strip rows, plus one per track.
      expect(pairs(container)).toHaveLength(2 + tracks.length);
      for (const [header, lane] of pairs(container)) {
        expect(header).toBe(lane);
      }
      expect(q(container, "timeline-marker-lane").style.height).toBe(
        `${UI_METRICS.timeline.marker.laneHeight}px`,
      );
      unmount();
    }
  });

  it("keeps them aligned with a track's keyframe lanes expanded", () => {
    const { container } = renderTimeline({ tracks: [keyedTrack] });
    fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    expect(container.querySelector('[data-testid="kf-sublane"]')).not.toBeNull();
    // Marker, drop strip, the track, and its one keyed param's sub-lane.
    expect(pairs(container)).toHaveLength(4);
    for (const [header, lane] of pairs(container)) {
      expect(header).toBe(lane);
    }
  });

  it("drops both halves of the marker lane together when markers are hidden", () => {
    const { container } = renderTimeline({});
    expect(q(container, "timeline-marker-lane-header")).not.toBeNull();
    expect(q(container, "timeline-marker-lane")).not.toBeNull();
    act(() =>
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, markers_visible: false },
      })),
    );
    expect(
      container.querySelector('[data-testid="timeline-marker-lane-header"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="timeline-marker-lane"]'),
    ).toBeNull();
    expect(q(container, "timeline-drop-strip-header").style.height).toBe(
      q(container, "timeline-drop-strip").style.height,
    );
    act(() =>
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, markers_visible: true },
      })),
    );
    const [header, lane] = pairs(container)[0]!;
    expect(header).toBe(lane);
    expect(lane).toBe(`${UI_METRICS.timeline.marker.laneHeight}px`);
  });
});

describe("Timeline track seams", () => {
  beforeEach(() => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks" },
    }));
  });
  afterEach(() => cleanup());

  /// Extra tracks sit above the reserved A/B skeleton. The extra→role
  /// boundary used to paint an extra `border-t` on the first A/B row, which
  /// stacked on the previous row's `border-b` into a 2px mixed-color seam
  /// while every other track join stayed a 1px `--border-soft` hairline.
  const seamClasses = (el: Element): string[] =>
    [...el.classList].filter((c) => c.startsWith("border")).sort();

  it("uses the same hairline between extra tracks and the A/B skeleton as between any two tracks", () => {
    const overlay: TrackSummary = {
      ...track,
      id: "overlay-1",
      role: null,
      transient: true,
      layers: [],
    };
    const bRoll: TrackSummary = { ...track, id: "b-roll", role: "b-roll", layers: [] };
    const aRoll: TrackSummary = { ...track, id: "a-roll", role: "a-roll", layers: [] };
    const { container } = renderTimeline({ tracks: [aRoll, bRoll, overlay] });

    const lanes = [
      ...container.querySelectorAll<HTMLElement>('[data-testid="track-lane"]'),
    ];
    expect(lanes.map((el) => el.dataset.trackId)).toEqual([
      "overlay-1",
      "b-roll",
      "a-roll",
    ]);
    expect(seamClasses(lanes[0]!)).toEqual(seamClasses(lanes[1]!));
    expect(seamClasses(lanes[1]!)).toEqual(seamClasses(lanes[2]!));
    expect(seamClasses(lanes[1]!)).toContain("border-b");
    expect(seamClasses(lanes[1]!)).toContain("border-border-soft");
    expect(seamClasses(lanes[1]!)).not.toContain("border-t");

    const headers = [
      ...container.querySelectorAll<HTMLElement>('[data-testid="track-header"]'),
    ];
    expect(headers.map((el) => el.dataset.trackId)).toEqual([
      "overlay-1",
      "b-roll",
      "a-roll",
    ]);
    expect(seamClasses(headers[0]!)).toEqual(seamClasses(headers[1]!));
    expect(seamClasses(headers[1]!)).toEqual(seamClasses(headers[2]!));
    expect(seamClasses(headers[1]!)).not.toContain("border-t");
  });
});

describe("Timeline clip label fallback", () => {
  beforeEach(() => {
    clearLayerSelection();
    setPlayheadTimeUs(0);
    useAppSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        display_mode: "AllTracks",
        tail_snap_enabled: true,
        tail_snap_strength_px: 12,
      },
    }));
  });
  afterEach(() => {
    cleanup();
  });

  // 2s at the default 80px/s → 160px wide, past LAYER_FULL_LABEL_MIN_PX so
  // the full (untruncated) label renders.
  const unnamedVideo: LayerSummary = {
    ...tinyVideoLayer,
    id: "video-unnamed",
    label: null,
    t_end_us: 2_000_000,
  };

  const trackWith = (l: LayerSummary): TrackSummary => ({ ...track, layers: [l] });

  it("an unnamed video clip falls back to its media file name", () => {
    const { getByText } = renderTimeline({ tracks: [trackWith(unnamedVideo)] });
    expect(getByText("media.mov")).toBeTruthy();
  });

  it("a user-set label still wins over the media file name", () => {
    const named: LayerSummary = { ...unnamedVideo, id: "video-named", label: "Hero shot" };
    const { getByText, queryByText } = renderTimeline({ tracks: [trackWith(named)] });
    expect(getByText("Hero shot")).toBeTruthy();
    expect(queryByText("media.mov")).toBeNull();
  });

  it("an empty media file name falls back to the kind label", () => {
    const videoParams = unnamedVideo.params as Extract<
      LayerSummary["params"],
      { kind: "VideoClip" }
    >;
    const noName: LayerSummary = {
      ...unnamedVideo,
      id: "video-empty-media-label",
      params: { ...videoParams, media_label: "" },
    };
    const { getByText } = renderTimeline({ tracks: [trackWith(noName)] });
    expect(getByText("Video")).toBeTruthy();
  });

  const textLayerParams: Extract<LayerSummary["params"], { kind: "Text" }> = {
    kind: "Text",
    content: "Once upon a time",
    font_family: "Inter",
    font_size_px: 48,
    weight: 400,
    italic: false,
    align: "Center",
    anchor_x: staticNum(0.5),
    anchor_y: staticNum(0.5),
    color: { mode: "Static", value: { r: 255, g: 255, b: 255, a: 255 } },
    x: staticNum(0),
    y: staticNum(0),
    scale_x: staticNum(1),
    scale_y: staticNum(1),
    scale_linked: true,
    rotation_deg: staticNum(0),
    opacity: staticNum(1),
    outline: null,
    shadow: null,
    box_w: null,
    box_h: null,
    valign: "Middle",
    line_height: 0,
    letter_spacing: 0,
  };
  const unnamedText: LayerSummary = {
    ...tinyVideoLayer,
    id: "text-unnamed",
    label: null,
    kind: "Text",
    t_end_us: 2_000_000,
    params: textLayerParams,
  };

  // The regression this exists for: a Text block used to carry TWO strings —
  // the preview drew the content, the chip drew the kind word "Text" — on the
  // same baseline, at the same 10px, from the same 8px inset, separated only by
  // the chip's fade-to-transparent scrim. Asserting the block's WHOLE text
  // content is what pins it; `getByText(content)` alone passed even then,
  // because the content was present either way.
  it("an unnamed text layer draws exactly one string: its own words", () => {
    const { getByText } = renderTimeline({ tracks: [trackWith(unnamedText)] });
    const block = getByText("Once upon a time").closest(".timeline-layer");
    expect(block?.textContent).toBe("Once upon a time");
  });

  it("a renamed text layer shows the name, and keeps the words in the tooltip", () => {
    const named: LayerSummary = { ...unnamedText, id: "text-named", label: "Opening title" };
    const { getByText, queryByText } = renderTimeline({ tracks: [trackWith(named)] });
    expect(getByText("Opening title")).toBeTruthy();
    // The words are gone from the surface — the tooltip is the one place they
    // survive, which is why LayerBlock appends them to `title` for Text.
    expect(queryByText("Once upon a time")).toBeNull();
    const block = getByText("Opening title").closest(".timeline-layer");
    expect(block?.getAttribute("title")).toContain("Once upon a time");
  });
});

describe("timeline window", () => {
  const far = { ...linkedLayer, t_start_us: 60_000_000, t_end_us: 62_000_000 };
  const tracks = [{ ...track, layers: [layer, far] }];
  const props = { tracks, durationUs: far.t_end_us };
  const ids = (root: HTMLElement) => Array.from(
    root.querySelectorAll<HTMLElement>(".timeline-layer[data-layer-id]"), (el) => el.dataset.layerId,
  );
  const scroll = (px: number, id: string | null = null) => act(() => setTimelineScrollLeftPx(id, px));

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800 + headerColumnPx());
    useAppSettingsStore.setState(s => ({ settings: { ...s.settings, display_mode: "AllTracks" } }));
  });
  afterEach(() => {
    cleanup();
    endRename();
    clearLayerSelection();
    for (const id of [null, "outer", "inner"]) setTimelineScrollLeftPx(id, 0);
  });

  it("windows each panel independently, even with every clip selected", () => {
    const outer = renderTimeline({ ...props, compositionId: "outer" });
    const inner = renderTimeline({ ...props, compositionId: "inner" });
    act(() => setLayerSelection(layer.id, [layer.id, far.id]));
    scroll(4400, "inner");
    expect(ids(outer.container)).toEqual([layer.id]);
    expect(ids(inner.container)).toEqual([far.id]);
    scroll(0, "inner");
    expect(ids(inner.container)).toEqual([layer.id]);
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id, far.id]));
  });

  it("includes a clip spanning both edges, and drops it when an edit moves it away", () => {
    const wide = { ...layer, t_end_us: 60_000_000 };
    const view = renderTimeline({ ...props, tracks: [{ ...track, layers: [wide] }] });
    scroll(2400);
    expect(ids(view.container)).toEqual([wide.id]);
    view.rerenderWith({ ...props, tracks: [{ ...track, layers: [{ ...wide, t_end_us: 2_000_000 }] }] });
    expect(ids(view.container)).toEqual([]);
  });

  it("uses the drag landing when the source has left the window, then restores the original on cancel", () => {
    const { container } = renderTimeline({ ...props, selectedLayerId: layer.id });
    const block = container.querySelector(".timeline-layer")!;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 2480, clientY: 30 });
    scroll(2400);
    expect(ids(container)).toEqual([layer.id]);
    expect(container.querySelector<HTMLElement>(".timeline-layer")!.style.left).toBe("2400px");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ids(container)).toEqual([]);
    scroll(0);
    expect(ids(container)).toEqual([layer.id]);
  });

  it("keeps the draft on the originating Group clip when a second placement enters view", async () => {
    const first = groupLayerFixture({ id: "first", compositionId: "shared" });
    const second = groupLayerFixture({ id: "second", compositionId: "shared",
      tStartUs: far.t_start_us, tEndUs: far.t_end_us });
    const { container } = renderTimeline({ ...props, tracks: [{ ...track, layers: [first, second] }] });
    act(() => beginGroupRename("shared", first.id));
    const input = container.querySelector<HTMLInputElement>(".timeline-layer input")!;
    fireEvent.change(input, { target: { value: "Sequence" } });
    scroll(4400);
    expect(ids(container)).toEqual([first.id, second.id]);
    expect(document.activeElement).toBe(input);
    expect(ipcMocks.groupsRename).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(ipcMocks.groupsRename).toHaveBeenCalledExactlyOnceWith("shared", "Sequence");
    expect(ids(container)).toEqual([second.id]);
  });

  it("retains the focused rename input and draft until Escape releases the offscreen block", () => {
    const { container } = renderTimeline(props);
    act(() => beginLayerRename(layer.id));
    const input = container.querySelector<HTMLInputElement>(".timeline-layer input")!;
    fireEvent.change(input, { target: { value: "Unfinished" } });
    scroll(4400);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Unfinished");
    expect(ids(container)).toContain(far.id);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(ids(container)).toEqual([far.id]);
  });
});

/// Integration cover for the follow wiring — the unit tests
/// (`followPlayhead.test.ts`, `hooks/useFollowPlayhead.test.ts`) own the page
/// geometry and the gating; what only shows up here is whether Timeline hands
/// the hook the RIGHT measurements (lane viewport, canvas width) and the right
/// scrub boundary.
describe("Timeline follow-playhead", () => {
  // jsdom lays nothing out: `clientWidth` is 0 (→ a zero-width viewport, which
  // the follow correctly declines to page) and a `scrollLeft` write on a box
  // with no layout is dropped. Stub the width, and read the outcome off the
  // scroll store, which the hook publishes to on every page.
  const LANE_VIEWPORT_PX = 1000;
  let clientWidth: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    setTimelineScrollLeftPx(null, 0);
    clientWidth = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(LANE_VIEWPORT_PX + headerColumnPx());
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks", timeline_follow_playhead: true },
    }));
  });
  afterEach(() => {
    clientWidth.mockRestore();
    cleanup();
  });

  // 60 s @ the mocked 80 px/s view state = a 4800 px canvas, so a playhead at
  // 13 s (1040 px) is off the right edge of the opening [0, 1000) window and
  // the page target is not clamped by either end stop.
  const LONG = { durationUs: 60_000_000 };

  /// Where the page lands is `followPlayhead.test.ts`'s; what is asserted here
  /// is that the view moved and now shows the playhead.
  const expectPlayheadInView = (playheadPx: number) => {
    const scrollLeft = timelineScrollLeftPx(null);
    expect(scrollLeft).toBeGreaterThan(0);
    expect(playheadPx).toBeGreaterThanOrEqual(scrollLeft);
    expect(playheadPx).toBeLessThan(scrollLeft + LANE_VIEWPORT_PX);
  };

  it("pages the view when the playhead leaves the right edge", () => {
    renderTimeline(LONG);

    act(() => setPlayheadTimeUs(5_000_000)); // 400 px — inside the window
    expect(timelineScrollLeftPx(null)).toBe(0);

    act(() => setPlayheadTimeUs(13_000_000)); // 1040 px — past it
    expectPlayheadInView(1040);
  });

  it("holds the view still across a ruler scrub drag", () => {
    const { container } = renderTimeline(LONG);
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;

    fireEvent.pointerDown(ruler, { button: 0, clientX: 200 });
    act(() => setPlayheadTimeUs(13_000_000));
    expect(timelineScrollLeftPx(null)).toBe(0);

    fireEvent.pointerUp(window, { clientX: 200 });
    act(() => setPlayheadTimeUs(13_100_000)); // 1048 px
    expectPlayheadInView(1048);
  });

  it("leaves the view alone when the pref is off", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, timeline_follow_playhead: false },
    }));
    renderTimeline(LONG);

    act(() => setPlayheadTimeUs(13_000_000));
    expect(timelineScrollLeftPx(null)).toBe(0);
  });
});

/// Integration cover for the keyboard-zoom wiring — the step ladder and the
/// anchor are unit-tested (`zoom.test.ts`, `hooks/useTimelineView.test.ts`).
/// What only shows up here is whether the keys reach the handler at all: the
/// action is dispatched by Timeline's own `useShortcuts` instance, and its
/// effect on the view is a re-laid-out canvas.
describe("Timeline keyboard zoom", () => {
  const LANE_VIEWPORT_PX = 1000;
  let clientWidth: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearLayerSelection();
    // Deliberately left null: these bindings are UNSCOPED, so they have to fire
    // with no panel owning the focused region.
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    setTimelineScrollLeftPx(null, 0);
    clientWidth = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(LANE_VIEWPORT_PX + headerColumnPx());
  });
  afterEach(() => {
    clientWidth.mockRestore();
    cleanup();
  });

  // 60 s @ the mocked 80 px/s view state = a 4800 px canvas, plus the post-roll
  // padding (35 % of the 1000 px lane) = 5150 px. Each press scales the content
  // half by two; the padding is a function of the lane, so it doesn't move.
  const LONG = { durationUs: 60_000_000 };
  const canvasWidth = (container: HTMLElement): string =>
    (container.querySelector('[data-testid="timeline-canvas"]') as HTMLElement)
      .style.width;
  const press = (key: string, target: Element | Window = window) =>
    fireEvent.keyDown(target, { key, code: key === "=" ? "Equal" : "Minus" });

  it("zooms in on = and back out on -", () => {
    const { container } = renderTimeline(LONG);
    const start = Number.parseFloat(canvasWidth(container));

    press("=");
    expect(Number.parseFloat(canvasWidth(container))).toBeGreaterThan(start);

    press("-");
    expect(Number.parseFloat(canvasWidth(container))).toBe(start);
  });

  // Bare keys must stay typeable: `-` is a character a numeric inspector field
  // needs, and the dispatcher's default for a non-chord binding is to stand
  // down inside a text editor. Cheap guard on a property `defs.ts` claims.
  it("stays out of the way while a text field is focused", () => {
    const { container } = renderTimeline(LONG);
    const input = document.createElement("input");
    document.body.appendChild(input);

    press("=", input);
    expect(canvasWidth(container)).toBe("5150px");

    input.remove();
  });
});

/// The marquee's wiring: which surfaces arm it, what arms and disarms it, and
/// what the box does to the selection once it exists. The rules the box obeys
/// are proved from hand-fed rows in `marquee.test.ts`; what is proved here is
/// that the rows handed to them are the rendered lanes, in the box's own
/// coordinate space.
describe("Timeline marquee", () => {
  const keyedTrack: TrackSummary = {
    ...track,
    layers: [
      {
        ...tinyVideoLayer,
        id: "keyed-1",
        label: "Keyed",
        // Two seconds — 160 px at the default zoom — so a box drawn inside the
        // chip's own span still lands clear of the left auto-scroll band.
        t_end_us: 2_000_000,
        params: {
          kind: "VideoClip",
          media_id: "media-1",
          media_label: "media.mov",
          src_in_us: 0,
          src_out_us: 2_000_000,
          x: staticNum(0),
          y: staticNum(0),
          scale_x: staticNum(1),
          scale_y: staticNum(1),
          scale_linked: true,
          rotation_deg: staticNum(0),
          anchor_x: { mode: "Static", value: 0.5 },
          anchor_y: { mode: "Static", value: 0.5 },
          // The one keyed param, so the track offers exactly one sub-lane row.
          opacity: {
            mode: "Keyframed", extrapolate: { before: "Hold", after: "Hold" },
            value: [{ id: "kf-1", t_us: 0, value: 1, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, continuity: "Broken", segment: { kind: "Linear" } }],
          },
          speed: 1,
          flip_h: false,
          flip_v: false,
          fade_in_us: 0,
          fade_out_us: 0,
        },
      },
    ],
  };

  // Three keys at three values on one property, so an expanded sub-lane draws
  // three vertically distinguishable dots for a box to take a subset of. Parked
  // at 1 s so their x sits clear of the left auto-scroll band.
  const multiKeyTrack: TrackSummary = {
    ...track,
    id: "multi-key-track",
    layers: [
      {
        ...keyedTrack.layers[0]!,
        t_start_us: 1_000_000,
        t_end_us: 3_000_000,
        params: {
          ...(keyedTrack.layers[0]!.params as Extract<
            LayerSummary["params"],
            { kind: "VideoClip" }
          >),
          opacity: {
            mode: "Keyframed", extrapolate: { before: "Hold", after: "Hold" },
            value: [
              { id: "kf-hi", t_us: 0, value: 1, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, continuity: "Broken", segment: { kind: "Linear" } },
              { id: "kf-mid", t_us: 500_000, value: 0.5, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, continuity: "Broken", segment: { kind: "Linear" } },
              { id: "kf-lo", t_us: 1_000_000, value: 0, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, continuity: "Broken", segment: { kind: "Linear" } },
            ],
          },
        },
      },
    ],
  };

  /// A VideoClip layer whose only keyed param is `opacity`, so its track offers
  /// exactly one sub-lane row however many of these it holds.
  function opacityKeyedLayer(
    id: string,
    tStartUs: number,
    keys: { id: string; t_us: number; value: number }[],
  ): LayerSummary {
    return {
      ...keyedTrack.layers[0]!,
      id,
      t_start_us: tStartUs,
      t_end_us: tStartUs + 2_000_000,
      params: {
        ...(keyedTrack.layers[0]!.params as Extract<
          LayerSummary["params"],
          { kind: "VideoClip" }
        >),
        opacity: {
          mode: "Keyframed", extrapolate: { before: "Hold", after: "Hold" },
          value: keys.map((k) => ({ ...k, in: { x: 2 / 3, y: 2 / 3, mode: "Free" as const }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" as const }, continuity: "Broken" as const, segment: { kind: "Linear" as const } })),
        },
      },
    };
  }

  // Two layers drawing into ONE sub-lane row, sequential in time so nothing
  // overlaps. At the default 80 px/s their four keys sit at canvas x 80/160
  // (kl-a, starting at 1 s) and 240/320 (kl-b, at 3 s). The values are all
  // distinct, so an emptied track collapsing to the WRONG one shows up.
  const twoLayerKeyTrack: TrackSummary = {
    ...track,
    id: "two-layer-track",
    layers: [
      opacityKeyedLayer("kl-a", 1_000_000, [
        { id: "a1", t_us: 0, value: 1 },
        { id: "a2", t_us: 1_000_000, value: 0.25 },
      ]),
      opacityKeyedLayer("kl-b", 3_000_000, [
        { id: "b1", t_us: 0, value: 0.8 },
        { id: "b2", t_us: 1_000_000, value: 0.5 },
      ]),
    ],
  };

  // One keyed layer each, so expanding both gives two sub-lane rows a single
  // box can cross — the case a per-track Delete handler answered twice.
  const twoKeyedTracks: TrackSummary[] = [
    {
      ...track,
      id: "kt-1",
      label: "K1",
      layers: [opacityKeyedLayer("kl-1", 1_000_000, [{ id: "one", t_us: 0, value: 1 }])],
    },
    {
      ...track,
      id: "kt-2",
      label: "K2",
      layers: [opacityKeyedLayer("kl-2", 1_000_000, [{ id: "two", t_us: 0, value: 0.5 }])],
    },
  ];

  // Two lanes a single box can cross, plus one clip parked beyond every box
  // below — the primary that does NOT survive a sweep.
  const clipA: LayerSummary = { ...layer, id: "clip-a", label: "A" };
  const clipFar: LayerSummary = {
    ...layer,
    id: "clip-far",
    label: "Far",
    t_start_us: 3_000_000,
    t_end_us: 4_000_000,
  };
  const clipB: LayerSummary = { ...layer, id: "clip-b", label: "B" };
  const laneATrack: TrackSummary = {
    ...track,
    id: "track-a",
    label: "A",
    layers: [clipA, clipFar],
  };
  const laneBTrack: TrackSummary = {
    ...track,
    id: "track-b",
    label: "B",
    role: "b-roll",
    layers: [clipB],
  };
  const twoLanes = [laneATrack, laneBTrack];

  beforeEach(() => {
    clearLayerSelection();
    clearKeyframeSelection();
    clearKeyframeFocus();
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    setTool("select");
    ipcMocks.updateParamTracksMulti.mockClear();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks" },
    }));
  });
  afterEach(() => {
    setTool("select");
    cleanup();
  });

  function stubRect(
    el: Element,
    r: { left: number; top: number; right: number; bottom: number },
  ) {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      ...r,
      width: r.right - r.left,
      height: r.bottom - r.top,
      x: r.left,
      y: r.top,
      toJSON: () => ({}),
    } as DOMRect);
  }

  // jsdom lays nothing out, and the box IS a rect subtraction — so the canvas
  // gets an origin deliberately away from (0, 0): a dropped `- rect.left` then
  // shows up as a wrong x instead of passing by coincidence. The scroll host's
  // rect matters too, because every pointer position below has to sit clear of
  // both edge bands or the auto-scroll pump would run.
  function stubMarqueeLayout(container: HTMLElement): HTMLElement {
    const canvas = container.querySelector(
      '[data-testid="timeline-canvas"]',
    ) as HTMLElement;
    stubRect(canvas, { left: 200, top: 100, right: 1240, bottom: 500 });
    stubRect(canvas.closest(".overflow-auto")!, {
      left: 0,
      top: 80,
      right: 1240,
      bottom: 520,
    });
    return canvas;
  }

  /// Lay the rendered lanes out as `trackHeightPx()` bands starting at the
  /// canvas's own top, in VISUAL order — the reverse of the data-model order,
  /// so the first band belongs to the LAST track passed in. The bands therefore
  /// begin at canvas y 0 while their client rects begin at 100, which is the
  /// point: a hit-test that forgot to convert reads every row a whole canvas
  /// origin too low.
  function stubLaneRows(container: HTMLElement) {
    const lanes = Array.from(
      container.querySelectorAll('[data-testid="track-lane"]'),
    );
    lanes.forEach((lane, i) => {
      stubRect(lane, {
        left: 200,
        right: 1240,
        top: 100 + i * trackHeightPx(),
        bottom: 100 + (i + 1) * trackHeightPx(),
      });
    });
  }

  const marquee = (container: HTMLElement) =>
    container.querySelector('[data-testid="timeline-marquee"]');

  const selection = () => {
    const current = currentSelection();
    return {
      primary: primaryLayerIdOf(current),
      ids: [...layerIdsOf(current)].sort(),
    };
  };

  /// Press `el`, then travel. One move is enough: the arm gate is displacement
  /// from the press, not a count of events.
  function sweep(
    el: Element,
    from: [number, number],
    to: [number, number],
    button = 0,
  ) {
    fireEvent.pointerDown(el, { button, clientX: from[0], clientY: from[1] });
    fireEvent.pointerMove(window, { clientX: to[0], clientY: to[1] });
  }

  const release = (to: [number, number]) =>
    fireEvent.pointerUp(window, { clientX: to[0], clientY: to[1] });

  /// Press and release without travel: the background click.
  function pressAndRelease(el: Element, at: [number, number]) {
    fireEvent.pointerDown(el, { button: 0, clientX: at[0], clientY: at[1] });
    release(at);
  }

  it("moves every marquee-selected clip when one of their bodies is dragged", async () => {
    ipcMocks.moveLayers.mockClear();
    const { container, getByText } = renderTimeline({ tracks: [linkedTrack], links: [] });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;
    sweep(lane, [600, 130], [201, 110]);
    release([201, 110]);
    expect(layerIdsOf(currentSelection())).toEqual(new Set([layer.id, linkedLayer.id]));
    fireEvent.pointerDown(getByText("Clip B").closest(".timeline-layer")!, { button: 0, clientX: 400, clientY: 130 });
    fireEvent.pointerMove(window, { clientX: 480, clientY: 130 });
    expect(getByText("Clip A").closest<HTMLElement>(".timeline-layer")!.style.left).toBe("80px");
    expect(getByText("Clip B").closest<HTMLElement>(".timeline-layer")!.style.left).toBe("240px");
    release([480, 130]);
    await waitFor(() => expect(ipcMocks.moveLayers).toHaveBeenCalledOnce());
  });

  it("draws no box below the arm threshold", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [402, 200]);

    expect(marquee(container)).toBeNull();
    release([402, 200]);
  });

  it("draws a lane-background box in canvas coordinates", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [404, 260]);

    const box = marquee(container)!;
    expect(box.getAttribute("data-kind")).toBe("clip");
    // Canvas origin (200, 100), so the press is at (200, 100) in its space and
    // the 4 × 60 px of travel is the box's extent. What the overlay does with
    // those four numbers is `MarqueeOverlay.test.tsx`'s subject; this asserts
    // the coordinate SPACE, which is the part only a mounted Timeline can get
    // wrong.
    expect((box as HTMLElement).style.left).toBe("200px");
    expect((box as HTMLElement).style.top).toBe("100px");
    expect((box as HTMLElement).style.width).toBe("4px");
    expect((box as HTMLElement).style.height).toBe("60px");
    release([404, 260]);
  });

  it("does not start a clip box from the independent drop strip", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const strip = container.querySelector(
      '[data-testid="timeline-drop-strip"]',
    )!;

    sweep(strip, [400, 120], [420, 300]);

    expect(marquee(container)).toBeNull();
    release([420, 300]);
  });

  it("draws a clip box from the scroll body", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);

    sweep(container.querySelector('[data-testid="timeline-track-background"]')!, [400, 400], [500, 300]);

    expect(marquee(container)?.getAttribute("data-kind")).toBe("clip");
    release([500, 300]);
  });

  it("draws a keyframe box from a sub-lane row", () => {
    const { container } = renderTimeline({ tracks: [keyedTrack] });
    fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    stubMarqueeLayout(container);
    const row = container.querySelector('[data-testid="kf-sublane"]')!;

    sweep(row, [400, 200], [460, 210]);

    // "keyframe" and not "clip" is also the proof that the row's handler stops
    // the pointerdown: the scroll body's anchor would otherwise overwrite it.
    expect(marquee(container)?.getAttribute("data-kind")).toBe("keyframe");
    release([460, 210]);
  });

  it("drops the box on Escape", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [440, 240]);
    expect(marquee(container)).not.toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(marquee(container)).toBeNull();
  });

  it("drops the box on release", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [440, 240]);
    expect(marquee(container)).not.toBeNull();

    release([440, 240]);
    expect(marquee(container)).toBeNull();
  });

  it("ignores a non-primary button", () => {
    const { container } = renderTimeline({});
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [440, 240], 2);

    expect(marquee(container)).toBeNull();
    release([440, 240]);
  });

  it("stands down in blade mode", () => {
    setTool("blade");
    // The prop is a separate thread from `DockWorkspace`; the anchor gates on
    // the store, which is why the hook takes no `bladeMode`.
    const { container } = renderTimeline({ bladeMode: true });
    stubMarqueeLayout(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [400, 200], [440, 240]);

    expect(marquee(container)).toBeNull();
    release([440, 240]);
  });

  it("keeps a press on the ruler a scrub and only a scrub", () => {
    const onSeek = vi.fn();
    const { container } = renderTimeline({ onSeek, selectedLayerId: layer.id });
    stubMarqueeLayout(container);
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;

    sweep(ruler, [400, 90], [440, 240]);

    expect(onSeek).toHaveBeenCalled();
    expect(marquee(container)).toBeNull();
    // The ruler is not a background click either: seeking never deselects.
    expect(selection()).toEqual({ primary: layer.id, ids: [layer.id] });
    release([440, 240]);
    expect(selection()).toEqual({ primary: layer.id, ids: [layer.id] });
  });

  it("selects every clip the box touches, across lanes", () => {
    const { container } = renderTimeline({ tracks: twoLanes });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [250, 130], [300, 200]);
    release([300, 200]);

    // `clip-far` starts at 3s — inside a swept lane, outside the swept x range.
    expect(selection()).toEqual({
      primary: "clip-a",
      ids: ["clip-a", "clip-b"],
    });
  });

  it("keeps a surviving primary, and promotes the first hit otherwise", () => {
    const { container } = renderTimeline({
      tracks: twoLanes,
      selectedLayerId: "clip-b",
    });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [250, 130], [300, 200]);
    release([300, 200]);
    expect(selection()).toEqual({
      primary: "clip-b",
      ids: ["clip-a", "clip-b"],
    });

    setLayerSelection("clip-far", ["clip-far"]);
    sweep(lane, [250, 130], [300, 200]);
    release([300, 200]);
    expect(selection()).toEqual({
      primary: "clip-a",
      ids: ["clip-a", "clip-b"],
    });
  });

  it("clears the selection when the box takes nothing", () => {
    const { container } = renderTimeline({
      tracks: twoLanes,
      selectedLayerId: "clip-a",
    });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    // Canvas x 500 → 560: past every chip, still clear of the right edge band.
    sweep(lane, [700, 130], [760, 200]);
    release([760, 200]);

    expect(selection()).toEqual({ primary: null, ids: [] });
  });

  it("clears only the keyframe selection on a sub-threshold press in a sub-lane", () => {
    const { container } = renderTimeline({
      tracks: [keyedTrack],
      selectedLayerId: "keyed-1",
    });
    fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    stubMarqueeLayout(container);
    selectKeyframe({ layerId: "keyed-1", paramKey: "opacity", kfId: "kf-1" });
    const row = container.querySelector('[data-testid="kf-sublane"]')!;

    pressAndRelease(row, [400, 200]);

    expect(getSelectedKeyframes()).toEqual([]);
    // The clip stays selected, so the Attribute panel stays on what it was
    // inspecting.
    expect(selection()).toEqual({ primary: "keyed-1", ids: ["keyed-1"] });
  });

  it("leaves a clip marquee with no keyframe selection, so the next Delete takes clips", () => {
    const { container } = renderTimeline({
      tracks: [keyedTrack],
      selectedLayerId: "keyed-1",
    });
    fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    // `deleteSelected` chooses its subject by asking whether ANY keyframe is
    // selected, so a stale keyframe selection surviving a clip sweep would aim
    // the next Delete at keys the user stopped looking at.
    act(() => selectKeyframe({ layerId: "keyed-1", paramKey: "opacity", kfId: "kf-1" }));
    expect(getSelectedKeyframes()).toHaveLength(1);

    sweep(lane, [250, 130], [300, 200]);
    release([300, 200]);

    expect(selection()).toEqual({ primary: "keyed-1", ids: ["keyed-1"] });
    expect(getSelectedKeyframes()).toEqual([]);
  });

  it("restores the selection that stood at pointerdown on Escape", () => {
    const { container } = renderTimeline({
      tracks: twoLanes,
      selectedLayerId: "clip-far",
    });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    sweep(lane, [250, 130], [300, 200]);
    expect(selection()).toEqual({
      primary: "clip-a",
      ids: ["clip-a", "clip-b"],
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(selection()).toEqual({ primary: "clip-far", ids: ["clip-far"] });
  });

  it("restores a transition chip selection on Escape", () => {
    const { container } = renderTimeline({ tracks: twoLanes });
    stubMarqueeLayout(container);
    stubLaneRows(container);
    setTransitionSelection("transition-1");
    const lane = container.querySelector('[data-testid="track-lane"]')!;

    // The box evicts the chip on its way in: layer and transition selection are
    // mutually exclusive.
    sweep(lane, [250, 130], [300, 200]);
    expect(transitionIdOf(currentSelection())).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(transitionIdOf(currentSelection())).toBe(
      "transition-1",
    );
  });

  it("selects the diamonds a sub-lane box covers, and moves nothing else", () => {
    const seek = vi.fn();
    const transport = { play() {}, pause() {}, seek, isPlaying: () => false };
    registerTransport(transport);
    const { container } = renderTimeline({
      tracks: [multiKeyTrack],
      selectedLayerId: "keyed-1",
    });
    fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    // Focus is what expands the row to the expanded sub-lane height, and the height
    // is what spreads the three dots apart.
    act(() => setKeyframeFocus("keyed-1", "opacity"));
    stubMarqueeLayout(container);
    const row = container.querySelector('[data-testid="kf-sublane"]')!;
    // Client [300, 372) → canvas [200, 272). The dots then draw at canvas y
    // 206 / 236 / 266 and x 80 / 120 / 160, so a box that forgot to convert the
    // row into canvas space takes nothing at all.
    stubRect(row, { left: 200, right: 1240, top: 300, bottom: 372 });

    // Canvas y 202 → 220: the top dot alone, which is the whole point of the
    // expanded row's second axis.
    sweep(row, [270, 302], [370, 320]);
    expect(getSelectedKeyframes().map((k) => k.kfId)).toEqual(["kf-hi"]);

    fireEvent.pointerMove(window, { clientX: 370, clientY: 370 });
    release([370, 370]);
    expect(getSelectedKeyframes()).toEqual([
      { layerId: "keyed-1", paramKey: "opacity", kfId: "kf-hi" },
      { layerId: "keyed-1", paramKey: "opacity", kfId: "kf-mid" },
      { layerId: "keyed-1", paramKey: "opacity", kfId: "kf-lo" },
    ]);
    // A selection gesture and nothing more: no seek, no focus move, and the
    // clip the Attribute panel is on stays selected.
    expect(seek).not.toHaveBeenCalled();
    expect(playheadTimeUs()).toBe(0);
    expect(useKeyframeFocusStore.getState()).toEqual({
      layerId: "keyed-1",
      paramKey: "opacity",
    });
    expect(selection()).toEqual({ primary: "keyed-1", ids: ["keyed-1"] });
    releaseTransport(transport);
  });

  /// Expands every rendered track's sub-lanes and lays the resulting rows out as
  /// 24 px collapsed bands from client y 300 down. A collapsed row hit-tests on
  /// x alone, so these tests state the x arithmetic and nothing else.
  function expandAndStubSubLaneRows(container: HTMLElement): HTMLElement[] {
    for (const twirl of container.querySelectorAll('[data-testid="kf-lane-twirl"]')) {
      fireEvent.click(twirl);
    }
    stubMarqueeLayout(container);
    const rows = Array.from(
      container.querySelectorAll('[data-testid="kf-sublane"]'),
    ) as HTMLElement[];
    rows.forEach((row, i) => {
      stubRect(row, { left: 200, right: 1240, top: 300 + i * 30, bottom: 324 + i * 30 });
    });
    return rows;
  }

  /// The app's Delete, aimed at whatever the case just swept. `deleteSelected`
  /// routes a standing keyframe selection here, and the verb looks the selection
  /// up across the whole PROJECT — so the store has to hold the tracks the
  /// Timeline was rendered from. Restored afterwards: the store outlives a test
  /// and the neighbouring cases render from props alone.
  async function deleteSelectedLikeTheApp(tracks: TrackSummary[]) {
    const before = useProjectStore.getState().summary;
    useProjectStore.getState().apply(summaryFixture({ root: { tracks } }));
    try {
      await act(async () => {
        await deleteSelectedKeyframes();
      });
    } finally {
      useProjectStore.getState().apply(before);
    }
  }

  it("deletes every key a box swept across two layers in ONE op", async () => {
    const { container } = renderTimeline({
      tracks: [twoLayerKeyTrack],
      selectedLayerId: "kl-a",
    });
    const [row] = expandAndStubSubLaneRows(container);

    // Canvas x [50, 350) takes all four keys; the row's band is crossed at
    // canvas y 202.
    sweep(row!, [250, 302], [550, 320]);
    release([550, 320]);
    expect(getSelectedKeyframes().map((k) => `${k.layerId}/${k.kfId}`)).toEqual([
      "kl-a/a1",
      "kl-a/a2",
      "kl-b/b1",
      "kl-b/b2",
    ]);

    await deleteSelectedLikeTheApp([twoLayerKeyTrack]);

    // One op for two layers — one undo entry — carrying an entry per
    // (layer, param), each emptied track collapsing to its OWN last value.
    expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1);
    expect(ipcMocks.updateParamTracksMulti.mock.calls[0]![0]).toEqual([
      ["kl-a", "opacity", { mode: "Static", value: 0.25 }],
      ["kl-b", "opacity", { mode: "Static", value: 0.5 }],
    ]);
    expect(getSelectedKeyframes()).toEqual([]);
  });

  it("still issues ONE op for a selection spanning two expanded tracks", async () => {
    const { container } = renderTimeline({
      tracks: twoKeyedTracks,
      selectedLayerId: "kl-1",
    });
    const rows = expandAndStubSubLaneRows(container);
    expect(rows).toHaveLength(2);

    // Canvas y [202, 250) crosses both rows ([200, 224) and [230, 254)); canvas
    // x [50, 200) takes the one key each layer carries, at 80.
    sweep(rows[0]!, [250, 302], [400, 350]);
    release([400, 350]);
    expect(getSelectedKeyframes().map((k) => k.kfId).sort()).toEqual(["one", "two"]);

    await deleteSelectedLikeTheApp(twoKeyedTracks);

    // The hazard this replaced: one armed handler per track, each stopping the
    // event dead after committing its own subset. Entry order reads DOWN the
    // screen — visual order is the reverse of the data-model order, so the
    // second track's row is the upper one.
    expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1);
    expect(ipcMocks.updateParamTracksMulti.mock.calls[0]![0]).toEqual([
      ["kl-2", "opacity", { mode: "Static", value: 0.5 }],
      ["kl-1", "opacity", { mode: "Static", value: 1 }],
    ]);
  });

  /// The segment classes the batch committed, per entry.
  function committedInterps(): [string, string[]][] {
    const entries = ipcMocks.updateParamTracksMulti.mock.calls[0]![0] as [
      string,
      string,
      AnimTrack<number>,
    ][];
    return entries.map(([layerId, , t]) => [
      layerId,
      t.mode === "Keyframed" ? t.value.map((k) => k.segment.kind) : [],
    ]);
  }

  const diamond = (container: HTMLElement, kfId: string) =>
    container.querySelector(`.kf-sublane-diamond[data-kf-id="${kfId}"]`)!;

  it("windows numeric curves without removing a property row or its registered surface", () => {
    const distant = opacityKeyedLayer("distant", 60_000_000, [{ id: "far-key", t_us: 0, value: 0.8 }]);
    const { container } = renderTimeline({
      tracks: [{ ...twoLayerKeyTrack, layers: [...twoLayerKeyTrack.layers, distant] }],
      durationUs: distant.t_end_us,
    });
    const [row] = expandAndStubSubLaneRows(container);
    expect(diamond(container, "a1")).not.toBeNull();
    expect(diamond(container, "far-key")).toBeNull();
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(row!.isConnected).toBe(true);
    expect(diamond(container, "a1")).toBeNull();
    act(() => setTimelineScrollLeftPx(null, 4800));
    expect(diamond(container, "far-key")).not.toBeNull();
  });

  it("right-clicking a diamond inside the selection eases the whole selection", () => {
    const { container } = renderTimeline({
      tracks: [twoLayerKeyTrack],
      selectedLayerId: "kl-a",
    });
    const [row] = expandAndStubSubLaneRows(container);

    sweep(row!, [250, 302], [550, 320]);
    release([550, 320]);
    expect(getSelectedKeyframes()).toHaveLength(4);

    fireEvent.contextMenu(diamond(container, "a1"));
    // The diamond's own handler would have narrowed the selection to `a1` on its
    // way to the menu; the row answers first precisely so it cannot.
    expect(getSelectedKeyframes()).toHaveLength(4);
    fireEvent.click(screen.getByTestId("easing-cmd-hold"));

    expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1);
    expect(committedInterps()).toEqual([
      ["kl-a", ["Hold", "Hold"]],
      ["kl-b", ["Hold", "Hold"]],
    ]);
  });

  it("right-clicking a diamond outside the selection eases that key alone", () => {
    const { container } = renderTimeline({
      tracks: [twoLayerKeyTrack],
      selectedLayerId: "kl-a",
    });
    const [row] = expandAndStubSubLaneRows(container);

    // Canvas x [50, 200) reaches kl-a's pair (80, 160) and neither of kl-b's.
    sweep(row!, [250, 302], [400, 320]);
    release([400, 320]);
    expect(getSelectedKeyframes().map((k) => k.kfId)).toEqual(["a1", "a2"]);

    fireEvent.contextMenu(diamond(container, "b1"));
    expect(getSelectedKeyframes()).toEqual([
      { layerId: "kl-b", paramKey: "opacity", kfId: "b1" },
    ]);
    // The menu edits kl-b's key, so the Attribute panel moves to kl-b too.
    expect(selection()).toEqual({ primary: "kl-b", ids: ["kl-b"] });
    fireEvent.click(screen.getByTestId("easing-cmd-hold"));

    expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1);
    expect(committedInterps()).toEqual([["kl-b", ["Hold", "Linear"]]]);
  });

  describe("a diamond click selects its clip", () => {
    it("makes the key's clip primary, so the Attribute panel follows the key", () => {
      const { container } = renderTimeline({
        tracks: [twoLayerKeyTrack],
        selectedLayerId: "kl-a",
      });
      expandAndStubSubLaneRows(container);

      pressAndRelease(diamond(container, "b1"), [440, 310]);

      expect(selection()).toEqual({ primary: "kl-b", ids: ["kl-b"] });
      // The clip change did not take the key it was made for with it.
      expect(getSelectedKeyframes()).toEqual([
        { layerId: "kl-b", paramKey: "opacity", kfId: "b1" },
      ]);
      expect(useKeyframeFocusStore.getState()).toEqual({
        layerId: "kl-b",
        paramKey: "opacity",
      });
    });

    it("takes the clip's whole link, as a plain click on the clip would", () => {
      const { container } = renderTimeline({
        tracks: [twoLayerKeyTrack],
        selectedLayerId: "kl-a",
        links: [{ id: "link-b", layer_ids: ["kl-b", "kl-b-audio"] }],
      });
      expandAndStubSubLaneRows(container);

      pressAndRelease(diamond(container, "b1"), [440, 310]);

      expect(selection()).toEqual({ primary: "kl-b", ids: ["kl-b", "kl-b-audio"] });
    });

    it("keeps a multi-clip selection that already holds the key's clip", () => {
      const { container } = renderTimeline({
        tracks: [twoLayerKeyTrack],
        selectedLayerId: "kl-a",
      });
      expandAndStubSubLaneRows(container);
      act(() => setLayerSelection("kl-a", ["kl-a", "kl-b"]));

      pressAndRelease(diamond(container, "b1"), [440, 310]);

      expect(selection()).toEqual({ primary: "kl-b", ids: ["kl-a", "kl-b"] });
      expect(getSelectedKeyframes().map((k) => k.kfId)).toEqual(["b1"]);
    });

    it("leaves a swept selection and its clip standing when one of its keys is pressed", () => {
      const { container } = renderTimeline({
        tracks: [twoLayerKeyTrack],
        selectedLayerId: "kl-a",
      });
      const [row] = expandAndStubSubLaneRows(container);
      sweep(row!, [250, 302], [550, 320]);
      release([550, 320]);
      expect(getSelectedKeyframes()).toHaveLength(4);

      // Pressing inside the selection is how a group drag starts, so it must
      // not move the primary: a primary change drops the keyframe selection.
      pressAndRelease(diamond(container, "b1"), [440, 310]);

      expect(getSelectedKeyframes()).toHaveLength(4);
      expect(selection()).toEqual({ primary: "kl-a", ids: ["kl-a"] });
    });
  });
});

describe("Timeline link chrome", () => {
  const lowerTrack: TrackSummary = { ...track, id: "track-lower", layers: [layer] };
  const hiddenTrack: TrackSummary = {
    ...track,
    id: "track-hidden",
    role: null,
    transient: true,
    layers: [linkedLayer],
  };
  const blockOf = (label: string) =>
    screen.getByText(label).closest(".timeline-layer") as HTMLElement;

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    // The rename store is module-global, and the focus-return case below
    // deliberately leaves an editor open; a leaked one hides every clip's label
    // — here and in every describe after this one.
    endRename();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks", tail_snap_enabled: false },
    }));
  });
  afterEach(() => {
    cleanup();
    endRename();
    vi.useRealTimers();
  });

  it("a linked clip carries its link id and the chain glyph", () => {
    renderTimeline({ tracks: [linkedTrack], links: [link] });
    const first = blockOf("Clip A");
    expect(first.getAttribute("data-link-id")).toBe(link.id);
    expect(first.querySelector('[data-testid="link-glyph"]')).not.toBeNull();
  });

  it("marks a link with the chain glyph alone, on every member wide enough to hold it", () => {
    const m = UI_METRICS.timeline;
    // One member too narrow for the glyph, then one inside each wider tier,
    // placed end to end so each keeps its own width.
    const widthsPx = [
      (m.layerSliverMax + m.layerLinkGlyphMin) / 2,
      (m.layerLinkGlyphMin + m.layerLabelMin) / 2,
      (m.layerLabelMin + m.layerFullLabelMin) / 2,
      m.layerFullLabelMin * 2,
    ];
    let startUs = 0;
    const members = widthsPx.map((px, i) => {
      const endUs = startUs + Math.round((px / DEFAULT_PX_PER_SEC) * 1_000_000);
      const member: LayerSummary = { ...layer, id: `tier-${i}`, label: `Tier ${i}`, t_start_us: startUs, t_end_us: endUs };
      startUs = endUs;
      return member;
    });
    const { container } = renderTimeline({
      tracks: [{ ...track, layers: members }],
      links: [{ id: "link-tiers", layer_ids: members.map((x) => x.id) }],
    });
    const glyphs = members.map((x) => {
      const block = container.querySelector<HTMLElement>(`[data-layer-id="${x.id}"]`)!;
      // No edge in the link's hue: the glyph is the one mark a link makes.
      expect(block.style.borderLeftWidth).toBe("");
      expect(block.style.borderLeftColor).toBe("");
      return block.querySelector('[data-testid="link-glyph"]') !== null;
    });
    expect(glyphs).toEqual([false, true, true, true]);
  });

  it("an unlinked clip carries neither the id nor the glyph", () => {
    renderTimeline({ tracks: [linkedTrack], links: [] });
    const first = blockOf("Clip A");
    expect(first.hasAttribute("data-link-id")).toBe(false);
    expect(first.querySelector('[data-testid="link-glyph"]')).toBeNull();
  });

  it("in A/B Roll the visible member counts its filtered-out siblings; All Tracks counts none", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AbRoll" },
    }));
    const { unmount } = renderTimeline({ tracks: [lowerTrack, hiddenTrack], links: [link] });
    expect(screen.queryByText("Clip B")).toBeNull();
    const badge = screen.getByTestId("link-hidden-badge");
    expect(badge.textContent).toBe("+1");
    expect(blockOf("Clip A").contains(badge)).toBe(true);
    unmount();

    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks" },
    }));
    renderTimeline({ tracks: [lowerTrack, hiddenTrack], links: [link] });
    expect(screen.queryByTestId("link-hidden-badge")).toBeNull();
  });

  it("clicking the badge reveals the first hidden member's lane and leaves the selection alone", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AbRoll" },
    }));
    // Through `apply`: the reveal resolves the lane's composition off the
    // store's index, which only `apply` builds.
    useProjectStore.getState().apply(
      summaryFixture({ root: { tracks: [lowerTrack, hiddenTrack] } }),
    );
    const reveal = vi.fn();
    const unregister = registerRevealTrack(reveal);
    try {
      renderTimeline({ tracks: [lowerTrack, hiddenTrack], links: [link] });
      act(() => setLayerSelection(layer.id, [layer.id, linkedLayer.id]));
      fireEvent.click(screen.getByTestId("link-hidden-badge"));
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(reveal).toHaveBeenCalledWith(hiddenTrack.id, null);
      expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
      expect(new Set(layerIdsOf(currentSelection()))).toEqual(
        new Set([layer.id, linkedLayer.id]),
      );
    } finally {
      unregister();
      useProjectStore.setState({ summary: null });
    }
  });

  describe("a review focus in A/B Roll", () => {
    /** The paint a review focus on `layerId`'s change publishes. */
    const focusOn = (layerId: string): FocusPaint => ({
      ...EMPTY_FOCUS_PAINT,
      focus: { kind: "change", source: "review", id: `Layer:${layerId}` },
      layers: new Map([[layerId, "change"]]),
    });
    const setup = (mode: "AbRoll" | "AllTracks", revealedTrackId: string | null = null) => {
      useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, display_mode: mode } }));
      useProjectStore.getState().apply(summaryFixture({ root: { tracks: [lowerTrack, hiddenTrack] } }));
      const reveal = vi.fn();
      const collapse = vi.fn();
      const unregister = [registerRevealTrack(reveal), registerRevealCollapse(collapse)];
      const view = renderTimeline({ tracks: [lowerTrack, hiddenTrack], links: [link], revealedTrackId });
      return { view, reveal, collapse, done: () => { unregister.forEach((u) => u()); useProjectStore.setState({ summary: null }); useFocusPaint.setState(EMPTY_FOCUS_PAINT, true) } };
    };

    it("unfolds the hidden lane its clip is on, selecting nothing", () => {
      const { reveal, done } = setup("AbRoll");
      try {
        setLayerSelection(layer.id, [layer.id]);
        act(() => useFocusPaint.setState(focusOn(linkedLayer.id), true));
        expect(reveal).toHaveBeenCalledWith(hiddenTrack.id, null);
        expect(primaryLayerIdOf(currentSelection())).toBe(layer.id);
      } finally { done() }
    });

    it("unfolds nothing for a clip already shown, a hover, or with every track shown", () => {
      const ab = setup("AbRoll");
      try {
        act(() => useFocusPaint.setState(focusOn(layer.id), true));
        act(() => useFocusPaint.setState({ ...focusOn(linkedLayer.id), layers: new Map([[linkedLayer.id, "hover"]]) }, true))
        expect(ab.reveal).not.toHaveBeenCalled()
      } finally { ab.done(); cleanup() }
      const all = setup("AllTracks");
      try {
        act(() => useFocusPaint.setState(focusOn(linkedLayer.id), true));
        expect(all.reveal).not.toHaveBeenCalled();
      } finally { all.done() }
    });

    it("unfolds nothing for a range as a whole, and folds a change's lane on stepping back to it", () => {
      const range = { composition_id: "root", class: "added" as const, t_start_us: 0, t_end_us: 1_000_000, before_start_us: 0, before_end_us: 0,
        source: "review" as const, change_ids: [`Layer:${linkedLayer.id}` as const] };
      const whole: FocusPaint = { ...focusOn(linkedLayer.id), focus: { kind: "range", source: "review", id: "r", range, step: null } };
      const { view, reveal, collapse, done } = setup("AbRoll");
      try {
        act(() => useFocusPaint.setState(whole, true));
        expect(reveal).not.toHaveBeenCalled();
        act(() => useFocusPaint.setState({ ...whole, focus: { kind: "range", source: "review", id: "r", range, step: `Layer:${linkedLayer.id}` } }, true));
        expect(reveal).toHaveBeenCalledWith(hiddenTrack.id, null);
        view.rerenderWith({ revealedTrackId: hiddenTrack.id });
        act(() => useFocusPaint.setState({ ...whole, focus: { ...whole.focus! } }, true));
        expect(collapse).toHaveBeenCalledTimes(1);
      } finally { done() }
    });

    it("folds the lane it unfolded when the focus is let go, and only that one", () => {
      const ours = setup("AbRoll");
      try {
        act(() => useFocusPaint.setState(focusOn(linkedLayer.id), true));
        // App holds the reveal and hands it back down.
        ours.view.rerenderWith({ revealedTrackId: hiddenTrack.id });
        act(() => useFocusPaint.setState(EMPTY_FOCUS_PAINT, true));
        expect(ours.collapse).toHaveBeenCalledTimes(1);
      } finally { ours.done(); cleanup() }
      // A lane revealed some other way stays when a focus that unfolded nothing goes.
      const theirs = setup("AbRoll", hiddenTrack.id);
      try {
        act(() => useFocusPaint.setState(focusOn(layer.id), true));
        act(() => useFocusPaint.setState(EMPTY_FOCUS_PAINT, true));
        expect(theirs.collapse).not.toHaveBeenCalled();
      } finally { theirs.done() }
    });
  });

  it("a move drag carries the hidden-subject count on the dragged member", () => {
    vi.useFakeTimers();
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AbRoll" },
    }));
    renderTimeline({
      tracks: [lowerTrack, hiddenTrack],
      links: [link],
      selectedLayerId: layer.id,
    });
    const block = blockOf("Clip A");
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 30 });
    // Armed: the ghost moved a whole second.
    expect(block.style.left).toBe("80px");
    expect(block.getAttribute("data-drag-validity")).toBe("valid");
    expect(block.querySelector('[data-testid="link-hidden-badge"]')?.textContent).toBe("+1");
    fireEvent.pointerUp(window, { clientX: 160, clientY: 30 });
  });

  // The row below guards one LANDMINE (`contextMenuFinalFocus`): the menu
  // returns focus to whatever held it when it opened, a microtask AFTER it
  // unmounts — so it lands on top of the editor the row just opened, and the
  // editor commits on blur. The row then reads as doing nothing at all.
  //
  // `parkFocus` stands in for what the app always has by the time a right-click
  // lands: the focus REGION, focused on pointerdown by `useFocusRegions`. Drop
  // it and the menu has nothing to return focus to, which is exactly why this
  // survived every earlier test of these rows.
  const parkFocus = () => {
    const parked = document.createElement("button");
    document.body.appendChild(parked);
    parked.focus();
    return parked;
  };
  // A macrotask: it runs after the focus-return microtask has drained.
  const afterFocusReturn = () => new Promise((done) => setTimeout(done, 0));

  it("keeps the caret in the field Rename opened", async () => {
    const parked = parkFocus();
    renderTimeline({ tracks: [linkedTrack], links: [link] });
    fireEvent.contextMenu(blockOf("Clip A"), { clientX: 40, clientY: 30 });
    await waitFor(() => expect(screen.queryByText("Rename")).not.toBeNull());
    fireEvent.click(screen.getByText("Rename"));

    const field = await waitFor(() => {
      const found = document.querySelector<HTMLInputElement>(".app-input");
      expect(found).not.toBeNull();
      return found!;
    });
    await afterFocusReturn();
    expect(field.isConnected).toBe(true);
    expect(document.activeElement).toBe(field);
    parked.remove();
  });
});

/// A Group clip is opaque from the timeline that holds it: nothing else on the
/// block says whether there is anything marked inside. The arithmetic is
/// unit-tested (`groupMarkerCount.test.ts`); what only shows up here is which
/// clips draw the badge and what activating it does.
describe("Timeline group marker badge", () => {
  const OUTER = "comp-outer";

  let markerSeq = 0;
  const marker = (over: Partial<MarkerSummary> = {}): MarkerSummary => {
    markerSeq += 1;
    return {
      id: `mark-${markerSeq}`,
      t_us: 0,
      end_t_us: null,
      label: "",
      note: "",
      color_hint: "#0080ff",
      anchor_layer: null,
      anchor_src_us: null,
      hibernating: false,
      ...over,
    };
  };

  /// 2 s at the mocked view state's 80 px/s — 160 px, wide enough for the
  /// block's flow chrome, so a case about the badge is not also a case about
  /// the label being cut down.
  const outerClip = groupLayerFixture({
    id: "ref-outer",
    compositionId: OUTER,
    label: "Outer",
  });
  const outerTrack: TrackSummary = { ...track, id: "t-root", layers: [outerClip] };

  const groupComposition = (
    id: string,
    over: Partial<CompositionSummary>,
  ): CompositionSummary =>
    compositionFixture({ id, duration_us: 2_000_000, ...over });

  /// The badge reads the STORE, not the `tracks` prop, so every case has to put
  /// the same timeline in both.
  function applySummary(
    groups: CompositionSummary[],
    tracks: TrackSummary[] = [outerTrack],
  ) {
    useProjectStore
      .getState()
      .apply(summaryFixture({ root: { duration_us: 10_000_000, tracks }, groups }));
  }

  const badge = () => screen.queryByTestId("group-marker-count-badge");

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks" },
    }));
    useCompositionAnchorStore.setState({ anchors: new Map(), focusedId: null });
  });
  afterEach(() => {
    cleanup();
    useProjectStore.getState().apply(null);
  });

  it("says how many marks are inside, and says nothing at all when there are none", () => {
    applySummary([groupComposition(OUTER, { markers: [marker(), marker(), marker()] })]);
    const { unmount } = renderTimeline({ tracks: [outerTrack] });
    expect(badge()?.textContent).toBe("3");
    unmount();

    applySummary([groupComposition(OUTER, {})]);
    renderTimeline({ tracks: [outerTrack] });
    expect(badge()).toBeNull();
  });

  it("follows the composition: a mark added inside raises it, the last one removed retires it", () => {
    applySummary([groupComposition(OUTER, { markers: [marker()] })]);
    renderTimeline({ tracks: [outerTrack] });
    expect(badge()?.textContent).toBe("1");

    act(() =>
      applySummary([groupComposition(OUTER, { markers: [marker(), marker()] })]),
    );
    expect(badge()?.textContent).toBe("2");

    act(() => applySummary([groupComposition(OUTER, { markers: [] })]));
    expect(badge()).toBeNull();
  });


  it("opens that Group's Panel, anchored on the clip it was activated from", () => {
    applySummary([groupComposition(OUTER, { markers: [marker()] })]);
    renderTimeline({ tracks: [outerTrack] });
    fireEvent.click(badge()!);

    expect(useCompositionAnchorStore.getState().focusedId).toBe(OUTER);
    expect(useCompositionAnchorStore.getState().anchors.get(OUTER)).toEqual([
      { layerId: outerClip.id, compositionId: OUTER },
    ]);
  });

  it("does not select the clip under it — the press is spent on the badge", () => {
    applySummary([groupComposition(OUTER, { markers: [marker()] })]);
    renderTimeline({ tracks: [outerTrack] });
    fireEvent.pointerDown(badge()!, { button: 0, clientX: 150, clientY: 30 });

    expect(layerIdsOf(currentSelection()).size).toBe(0);
  });

  // Narrower than the label's room the badge is wider than the clip, and
  // would draw over the next one.
  it("steps aside on a clip too narrow to hold it", () => {
    const sliver = groupLayerFixture({
      id: "ref-outer",
      compositionId: OUTER,
      label: "Outer",
      tEndUs: 250_000,
    });
    const sliverTrack: TrackSummary = { ...track, id: "t-root", layers: [sliver] };
    applySummary([groupComposition(OUTER, { markers: [marker()] })], [sliverTrack]);
    renderTimeline({ tracks: [sliverTrack] });
    expect(badge()).toBeNull();
  });

  it("no other clip kind carries it", () => {
    applySummary([groupComposition(OUTER, { markers: [marker()] })], [track]);
    renderTimeline({ tracks: [track] });
    expect(badge()).toBeNull();
  });

  it("shares the block with the label, the hidden-member badge and the chain glyph without displacing any of them", () => {
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AbRoll" },
    }));
    const hidden: TrackSummary = {
      ...track,
      id: "t-hidden",
      role: null,
      transient: true,
      layers: [linkedLayer],
    };
    applySummary(
      [groupComposition(OUTER, { markers: [marker(), marker()] })],
      [outerTrack, hidden],
    );
    renderTimeline({
      tracks: [outerTrack, hidden],
      links: [
        { id: "link-g", layer_ids: [outerClip.id, linkedLayer.id] },
      ],
    });

    const block = screen.getByText("Outer").closest(".timeline-layer") as HTMLElement;
    expect(screen.getByTestId("link-hidden-badge").textContent).toBe("+1");
    expect(block.querySelector('[data-testid="link-glyph"]')).not.toBeNull();
    expect(
      block.querySelector('[data-testid="group-marker-count-badge"]')?.textContent,
    ).toBe("2");
  });
});

/// One moment, read in this Panel's coordinates (ADR 0053 decision 2). The
/// projection itself is unit-tested (`render/timeProjection.test.ts`,
/// `state/playheadProjection.test.ts`); what only shows up here is whether the
/// Panel draws through it — and stops drawing when its Group is off screen.
describe("Timeline playhead projection", () => {
  const G1 = "comp-g1";
  /// 80 px/s from the mocked view state, so one second of this Group's own
  /// clock is 80 px along its ruler.
  const PX_PER_SEC = 80;

  const g1Layer: LayerSummary = {
    ...layer,
    id: "inner-g1",
    label: "Inside",
    t_end_us: 5_000_000,
  };
  const g1Track: TrackSummary = { ...track, id: "t-g1", layers: [g1Layer] };

  /// A 4 s placement of the 5 s Group at root 12 s, so root 13 s is the Group's
  /// own 1 s and root 3 s is nowhere on it.
  const groupClip: LayerSummary = {
    ...layer,
    id: "ref-g1",
    label: "Group 1",
    kind: "CompositionRef",
    t_start_us: 12_000_000,
    t_end_us: 16_000_000,
    params: {
      kind: "CompositionRef",
      composition_id: G1,
      composition_label: null,
      src_in_us: 0,
      src_out_us: 4_000_000,
      x: staticNum(0),
      y: staticNum(0),
      scale_x: staticNum(1),
      scale_y: staticNum(1),
      scale_linked: true,
      rotation_deg: staticNum(0),
      opacity: staticNum(1),
      anchor_x: staticNum(0.5),
      anchor_y: staticNum(0.5),
    },
  };

  function renderGroupTimeline(onSeek: (tUs: number) => void) {
    useProjectStore.getState().apply(
      summaryFixture({
        project_id: "p-projection",
        root: {
          duration_us: 60_000_000,
          tracks: [{ ...track, id: "t-root", layers: [groupClip] }],
        },
        groups: [
          {
            id: G1,
            label: "Lower third",
            ordinal: 1,
            width: 1920,
            height: 1080,
            fps_num: 30,
            fps_den: 1,
            duration_us: 5_000_000,
            duration_pinned: false,
            fps_locked: false,
            tracks: [g1Track],
            markers: [],
            transitions: [],
            links: [],
          },
        ],
      }),
    );
    openComposition(G1, "ref-g1");
    return render(
      <Timeline
        compositionId={G1}
        tracks={[g1Track]}
        links={[]}
        durationUs={5_000_000}
        fpsNum={30}
        fpsDen={1}
        bladeMode={false}
        media={[]}
        readinessOf={() => ({ ready: true })}
        onExitBlade={vi.fn()}
        onSeek={onSeek}
        onMutated={vi.fn().mockResolvedValue(undefined)}
      />,
    );
  }

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    setTimelineScrollLeftPx(G1, 0);
  });
  afterEach(() => {
    cleanup();
    useProjectStore.getState().apply(null);
  });

  it("draws the moment at the offset its anchor gives it, and tracks it there", () => {
    const { container } = renderGroupTimeline(vi.fn());
    const playhead = container.querySelector<HTMLElement>(
      '[data-testid="timeline-playhead"]',
    )!;

    act(() => setPlayheadTimeUs(13_000_000));
    expect(playhead.style.left).toBe(`${PX_PER_SEC}px`);
    expect(playhead.style.display).toBe("block");

    act(() => setPlayheadTimeUs(14_000_000));
    expect(playhead.style.left).toBe(`${2 * PX_PER_SEC}px`);
  });

  it("draws nothing at a moment its placement does not reach", () => {
    const { container } = renderGroupTimeline(vi.fn());
    const playhead = container.querySelector<HTMLElement>(
      '[data-testid="timeline-playhead"]',
    )!;

    act(() => setPlayheadTimeUs(13_000_000));
    expect(playhead.style.display).toBe("block");

    // Past the Group clip's end: the Group is off screen, so it has no position
    // and a line would have to invent one.
    act(() => setPlayheadTimeUs(17_000_000));
    expect(playhead.style.display).toBe("none");
  });

  it("scrubs the film, not a second playhead of its own", () => {
    const onSeek = vi.fn();
    const { container } = renderGroupTimeline(onSeek);
    const ruler = container.querySelector('[data-testid="timeline-ruler"]')!;

    // 80 px along this Group's ruler is its own 1 s, which is root 13 s.
    fireEvent.pointerDown(ruler, { button: 0, clientX: PX_PER_SEC });
    fireEvent.pointerUp(window, { clientX: PX_PER_SEC });

    expect(onSeek).toHaveBeenCalledWith(13_000_000);
  });
});

// A Panel is one composition (ADR 0053), so every gesture that reaches the
// backend has to name THIS Panel's — not whichever tab holds the keyboard, and
// not the one the pointer wandered into.
describe("a gesture names the Panel it happened in", () => {
  const GROUP = "comp-group";
  const ROOT = "comp-root";

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    ipcMocks.addTrack.mockClear();
    ipcMocks.addGroupLayer.mockClear();
    ipcMocks.addMediaLayer.mockClear();
    ipcMocks.moveLayer.mockClear();
    ipcMocks.pasteLayers.mockClear();
    ipcMocks.logEmit.mockClear();
    // The keyboard is in the root while every drop below lands in the Group.
    useCompositionAnchorStore.setState({
      anchors: new Map([
        [ROOT, []],
        [GROUP, [{ layerId: "ref-group", compositionId: GROUP }]],
      ]),
      focusedId: ROOT,
    });
    useAppSettingsStore.setState((s) => ({
      settings: { ...s.settings, display_mode: "AllTracks" },
    }));
  });
  afterEach(() => {
    useMediaDragStore.getState().end();
    cleanup();
  });

  /// The strip laid out the way it renders, since jsdom lays nothing out. The
  /// strip is the drop that spawns a lane, which is the only media drop whose
  /// composition is visible over IPC — a lane drop names a track, and a track id
  /// already fixes the composition.
  const stripOf = (container: HTMLElement): HTMLElement => {
    const strip = container.querySelector(
      '[data-testid="timeline-drop-strip"]',
    ) as HTMLElement;
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({
      left: 0, right: 1040, top: 0, bottom: DROP_STRIP_HEIGHT_PX,
      width: 1040, height: DROP_STRIP_HEIGHT_PX, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    return strip;
  };

  const dropOnStrip = (strip: HTMLElement, payload: unknown) => {
    const dataTransfer = {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "none",
      getData: () => JSON.stringify(payload),
    };
    const drop = createEvent.drop(strip, { dataTransfer });
    Object.defineProperty(drop, "clientX", {
      value: MEDIA_DRAG_CURSOR_OFFSET_PX + 240,
    });
    fireEvent(strip, drop);
  };

  it("spawns the dropped clip's lane in this Panel, leaving the keyboard where it was", async () => {
    const payload = mediaDragPayload(sourceMedia);
    useMediaDragStore.getState().begin(payload);
    const { container } = renderTimeline({
      compositionId: GROUP,
      media: [sourceMedia],
    });
    dropOnStrip(stripOf(container), payload);

    await waitFor(() => expect(ipcMocks.addTrack).toHaveBeenCalledWith(GROUP));
    // A drop is a local act: taking the keyboard would take the inspector and
    // the picture with it, which is the opposite of what dropping into a
    // background timeline is for.
    expect(useCompositionAnchorStore.getState().focusedId).toBe(ROOT);
  });

  it("places a dropped Group in this Panel, so the actor's cross-check agrees", async () => {
    const payload = compositionDragPayload(
      { id: "comp-inner", duration_us: 2_000_000 },
      "Lower third",
    );
    useMediaDragStore.getState().begin(payload);
    const { container } = renderTimeline({ compositionId: GROUP });
    dropOnStrip(stripOf(container), payload);

    await waitFor(() =>
      expect(ipcMocks.addGroupLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          compositionId: GROUP,
          sourceCompositionId: "comp-inner",
          trackId: "spawned-track",
        }),
      ),
    );
    expect(useCompositionAnchorStore.getState().focusedId).toBe(ROOT);
  });

  it("stands down for a clip dragged onto another Panel, and refuses a COPY there", () => {
    const { container, getByText } = renderTimeline({
      compositionId: ROOT,
      selectedLayerId: layer.id,
    });
    const lane = container.querySelector(
      '[data-testid="track-lane"]',
    ) as HTMLElement;
    vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
      left: 0, right: 480, top: 14, bottom: 70,
      width: 480, height: 56, x: 0, y: 14, toJSON: () => ({}),
    } as DOMRect);
    // The Group's Panel, side by side with this one: same rows, different
    // composition. Its band overlaps this timeline's in y, which is the whole
    // reason the lane hit-test cannot answer this on its own.
    const neighbour = document.createElement("div");
    document.body.appendChild(neighbour);
    vi.spyOn(neighbour, "getBoundingClientRect").mockReturnValue({
      left: 500, right: 1000, top: 0, bottom: 200,
      width: 500, height: 200, x: 500, y: 0, toJSON: () => ({}),
    } as DOMRect);
    const unregister = registerTimelineSurface(GROUP, neighbour);

    const block = getByText("Clip A").closest(".timeline-layer") as HTMLElement;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(window, { clientX: 700, clientY: 40 });
    fireEvent.pointerUp(window, { clientX: 720, clientY: 40 });

    // A plain move over the neighbour: this Panel sends nothing and says
    // nothing. The crossing is the DESTINATION Panel's commit, off its own
    // claim (`ForeignDragGhost.tsx`) — none is mounted here — so a line saying
    // a clip cannot cross would contradict what the user is about to watch
    // happen.
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(ipcMocks.logEmit).not.toHaveBeenCalled();

    // Alt held is a different gesture: a copy mints ids, which is a second
    // mutation rather than a parameter of the move, so it is refused at the
    // gesture and explained on the status bar.
    fireEvent.pointerDown(block, {
      button: 0,
      clientX: 80,
      clientY: 40,
      altKey: true,
    });
    fireEvent.pointerMove(window, { clientX: 700, clientY: 40 });

    expect(ipcMocks.logEmit).toHaveBeenCalledWith(
      expect.objectContaining({ i18n_key: "log.cross_composition_copy" }),
    );
    // One line for the crossing, not one per pointer event.
    fireEvent.pointerMove(window, { clientX: 720, clientY: 40 });
    expect(ipcMocks.logEmit).toHaveBeenCalledTimes(1);

    fireEvent.pointerUp(window, { clientX: 720, clientY: 40 });
    expect(ipcMocks.pasteLayers).not.toHaveBeenCalled();

    unregister();
    neighbour.remove();
  });

  // One `window` keydown listener per mounted Panel, and `scope: "timeline"`
  // is a KIND — so every open timeline passes the same region test. Only the
  // focused Panel may answer, or a two-tab workspace runs each handler twice:
  // both would zoom, and a toggle would undo itself.
  describe("a timeline-scoped shortcut answers only in the focused Panel", () => {
    beforeEach(() => {
      setActiveRegion("timeline");
    });

    it("stays silent in a Panel the keyboard is not in", () => {
      renderTimeline({ compositionId: GROUP, tracks: [linkedTrack] });

      fireEvent.keyDown(window, { key: "a", code: "KeyA", ctrlKey: true });

      expect(new Set(layerIdsOf(currentSelection()))).toEqual(
        new Set(),
      );
    });

    it("answers in the Panel that holds the keyboard", () => {
      renderTimeline({ compositionId: ROOT, tracks: [linkedTrack] });

      fireEvent.keyDown(window, { key: "a", code: "KeyA", ctrlKey: true });

      expect(new Set(layerIdsOf(currentSelection()))).toEqual(
        new Set([layer.id, linkedLayer.id]),
      );
    });
  });
});


// Two timeline Panels are two mounts of this component, and its command
// provider hands the registry the same ten ids from each of them (ADR 0053).
// Ungated that was a duplicate-id collision on EVERY `listCommands()` call
// — and `getCommand` calls it once per lookup, so the Quick Actions strip
// alone re-discovered it ~25 times a render and flooded the console. Which of
// the two answers is `commands/registry.test.ts`'s half; this is the wiring:
// however many Panels are open, the catalogue sees the ids exactly once.
describe("Timeline command provider with two Panels open", () => {
  const ROOT = "comp-root";
  const GROUP = "comp-group";
  // Every id Timeline's provider contributes, so a new one added without the
  // gate fails here rather than reintroducing the storm quietly.
  const TIMELINE_COMMAND_IDS = [
    "selectAll",
    "deselectAll",
    "toggleLinkSelected",
    "nudgeBack",
    "nudgeForward",
    "nudgeLargeBack",
    "nudgeLargeForward",
    "zoomTimelineIn",
    "zoomTimelineOut",
  ];

  const focus = (compositionId: string) =>
    useCompositionAnchorStore.setState({
      anchors: new Map([
        [ROOT, []],
        [GROUP, [{ layerId: "ref-group", compositionId: GROUP }]],
      ]),
      focusedId: compositionId,
    });

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    focus(ROOT);
  });
  afterEach(cleanup);

  const timelineIdCounts = () => {
    const ids = listCommands().map((c) => c.id);
    return TIMELINE_COMMAND_IDS.map((id) => ids.filter((x) => x === id).length);
  };

  it("contributes each id exactly once, and says nothing on the console", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderTimeline({ compositionId: ROOT });
    renderTimeline({ compositionId: GROUP });

    expect(timelineIdCounts()).toEqual(TIMELINE_COMMAND_IDS.map(() => 1));
    // The storm itself: one lookup used to be one warning per duplicated id.
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("still contributes each id exactly once after focus moves to the other Panel", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderTimeline({ compositionId: ROOT });
    renderTimeline({ compositionId: GROUP });

    act(() => focus(GROUP));

    expect(timelineIdCounts()).toEqual(TIMELINE_COMMAND_IDS.map(() => 1));
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

// -------- The promise a commit writes, and its two exits --------
//
// A move draws a PROMISE for the round trip between the release and the
// refreshed summary, and `TrackLane` gives that promise precedence: it draws the
// promised lane's block and filters the clip out of the lane it really reached.
// So a promise the project can never satisfy does not degrade — it REPLACES the
// timeline's picture of that clip for as long as the Panel lives.
//
// Both tests below start from a clip whose span makes the arithmetic bite. At
// 30 fps a frame is 33333.33 µs, so `snapped start + snapped duration` is off
// the lattice for a 61-frame clip landing on frame 1 — the mutation's re-snap
// puts `t_end` 1 µs away, which is invisible on screen and fatal to an equality
// test.
describe("Timeline move promise", () => {
  const WEDGE_END_US = 2_033_333; // frame 61 at 30 fps
  const LANDING_US = 33_333; // frame 1 — where a 3 px drag at 80 px/s lands
  const wedgeLayer: LayerSummary = { ...layer, t_end_us: WEDGE_END_US };
  const wedgeTrack: TrackSummary = { ...track, layers: [wedgeLayer] };

  /// What `applyMoveLayer` lands this clip on, to the microsecond. The renderer
  /// tsconfig does not reach the actor's tree, so the other half of this twin is
  /// a test beside the mutation — `move.test.ts`, "lands the 61-frame wedge
  /// case", which pins these same two numbers as the mutation's own output. The
  /// pair is the assertion: change either side alone and one of them fails.
  ///
  /// Note `t_end`: the promise used to read `landing + duration` = 2_066_666,
  /// and the mutation's re-snap says 2_066_667. One microsecond, invisible on
  /// screen, and enough to make the promise unsatisfiable forever.
  const ACTOR_LANDING = { tStartUs: 33_333, tEndUs: 2_066_667 };

  function renderWedge(tracks: TrackSummary[]) {
    const props = {
      compositionId: null,
      links: [],
      durationUs: 5_000_000,
      fpsNum: 30,
      fpsDen: 1,
      bladeMode: false,
      media: [],
      readinessOf: () => ({ ready: true as const }),
      onExitBlade: vi.fn(),
      onSeek: vi.fn(),
      onMutated: vi.fn().mockResolvedValue(undefined),
    };
    const view = render(<Timeline {...props} tracks={tracks} />);
    return {
      ...view,
      setTracks: (next: TrackSummary[]) =>
        view.rerender(<Timeline {...props} tracks={next} />),
    };
  }

  const blockLeftPx = () =>
    (screen.getByText("Clip A").closest(".timeline-layer") as HTMLElement).style
      .left;
  const atUs = (us: number) => `${(us / 1_000_000) * 80}px`;

  /// One 3 px drag on an armed clip — the same gesture the arming tests use,
  /// reduced to the two events that matter here.
  function dragOneFrame() {
    const block = screen.getByText("Clip A").closest(".timeline-layer")!;
    fireEvent.pointerDown(block, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 83, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 83, clientY: 30 });
  }

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    setPlayheadTimeUs(0);
    ipcMocks.moveLayer.mockClear();
    useAppSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        display_mode: "AllTracks",
        tail_snap_enabled: false,
      },
    }));
  });
  afterEach(() => {
    // Restored explicitly: the shared `beforeEach` only CLEARS these mocks, so
    // an implementation left behind here would follow every later test.
    ipcMocks.moveLayer.mockReset();
    ipcMocks.moveLayer.mockResolvedValue(undefined);
    cleanup();
  });

  it("promises exactly the times applyMoveLayer lands, so the equality exit clears it", async () => {
    // The commit never resolves, so the refresh that verifies a promise never
    // runs and the safety net below cannot fire. Only an EXACT match can clear
    // the promise here — which is the whole assertion: the projection's
    // arithmetic is the mutation's.
    ipcMocks.moveLayer.mockReturnValue(new Promise<void>(() => {}));
    setLayerSelection(wedgeLayer.id, [wedgeLayer.id]);
    const { setTracks } = renderWedge([wedgeTrack]);

    dragOneFrame();
    await waitFor(() =>
      expect(ipcMocks.moveLayer).toHaveBeenCalledWith(
        wedgeLayer.id,
        wedgeTrack.id,
        LANDING_US,
        false,
      ),
    );

    // The project comes back with the actor's landing, which must satisfy the
    // promise and retire it.
    const moved: LayerSummary = {
      ...wedgeLayer,
      t_start_us: ACTOR_LANDING.tStartUs,
      t_end_us: ACTOR_LANDING.tEndUs,
    };
    act(() => setTracks([{ ...wedgeTrack, layers: [moved] }]));

    // A retired promise stops speaking for the clip. A wedged one keeps drawing
    // it at the landing it promised, whatever the project says next — which is
    // the defect this guards, and it only becomes visible on the NEXT change.
    act(() =>
      setTracks([
        {
          ...wedgeTrack,
          layers: [{ ...moved, t_start_us: 3_000_000, t_end_us: 4_000_000 }],
        },
      ]),
    );
    expect(blockLeftPx()).toBe(atUs(3_000_000));
  });

  it("drops a promise the refreshed project contradicts, rather than drawing it forever", async () => {
    setLayerSelection(wedgeLayer.id, [wedgeLayer.id]);
    const { setTracks } = renderWedge([wedgeTrack]);

    dragOneFrame();
    await waitFor(() => expect(ipcMocks.moveLayer).toHaveBeenCalled());

    // A landing that is NOT what was promised — the shape every refusal the
    // command resolves its own way takes, from a bounce to a clamp. The promise
    // has had its round trip and lost; the project wins.
    act(() =>
      setTracks([
        {
          ...wedgeTrack,
          layers: [{ ...wedgeLayer, t_start_us: 1_000_000, t_end_us: 3_033_333 }],
        },
      ]),
    );
    await waitFor(() => expect(blockLeftPx()).toBe(atUs(1_000_000)));
  });
});

describe("collapsed keyframe row", () => {
  afterEach(() => {
    cleanup();
    clearKeyframeFocus();
    clearLayerSelection();
  });

  const RED: Rgba = { r: 255, g: 0, b: 0, a: 255 };
  const GREEN: Rgba = { r: 0, g: 255, b: 0, a: 255 };
  const colorKey = (id: string, tUs: number, value: Rgba) => ({
    id,
    t_us: tUs,
    value,
    in: { x: 2 / 3, y: 2 / 3, mode: "Free" as const },
    out: { x: 1 / 3, y: 1 / 3, mode: "Free" as const },
    continuity: "Broken" as const,
    segment: { kind: "Linear" as const },
  });
  const colorTrack = (keys: ReturnType<typeof colorKey>[]): AnimTrack<Rgba> => ({
    mode: "Keyframed",
    extrapolate: { before: "Hold", after: "Hold" },
    value: keys,
  });

  /// A Color layer two seconds long: its fill is its only track, so the focused
  /// property is a colour and the chip's diamonds come from an `Rgba` track.
  const fillTrack: TrackSummary = {
    ...track,
    layers: [
      {
        ...tinyVideoLayer,
        id: "fill-1",
        kind: "Color",
        t_end_us: 2_000_000,
        params: {
          kind: "Color",
          color: colorTrack([colorKey("c0", 0, RED), colorKey("c1", 1_000_000, GREEN)]),
        } as unknown as LayerSummary["params"],
      },
    ],
  };

  const diamondLeft = (container: HTMLElement, kfId: string): number =>
    parseFloat(
      container.querySelector<HTMLElement>(`.kf-diamond[data-kf-id="${kfId}"]`)!.style.left,
    );

  it.each([
    ...["color", "number"].flatMap((kind) => [false, true].flatMap((expanded) =>
      ["drag", "click"].map((ending) => ({ kind, expanded, ending })),
    )),
    ...["return", "cancel", "escape", "blur", "unmount", "alt", "vertical", "release-only"].map((ending) =>
      ({ kind: "color", expanded: false, ending }),
    ),
  ])("arbitrates $kind keyframe clicks and drags (expanded: $expanded, ending: $ending) with the real transport", ({ kind, expanded, ending }) => {
    ipcMocks.updateParamTracksMulti.mockClear();
    clearKeyframeSelection();
    const compositor = {
      setOutputClock: vi.fn(),
      setMasterPlayState: vi.fn(),
      getAudioGraph: () => null,
      setClockAnchor: vi.fn(), setScrubbing: vi.fn(), setAnchorTime: vi.fn(),
      compositeFrame: vi.fn(),
      playableEndUs: () => 5_000_000,
      compositionDurationUs: () => 5_000_000,
    } as unknown as Compositor;
    const ticker = new Ticker();
    const audio = new PreviewAudioEngine({ ctx: { state: "running", currentTime: 0 }, dispose() {} } as unknown as AudioGraph, () => null);
    audio.onTimeUpdate(setPlayheadTimeUs);
    const engine = new PlaybackEngine({ compositor, ticker, audio });
    registerTransport(engine);
    engine.seek(500_000);
    const testTrack = kind === "color" ? fillTrack : {
      ...fillTrack,
      layers: [{ ...tinyVideoLayer, id: "fill-1", t_end_us: 2_000_000,
        params: { ...tinyVideoLayer.params, opacity: {
          mode: "Keyframed", extrapolate: { before: "Hold", after: "Hold" },
          value: [0, 1].map((value) => ({ ...colorKey(`c${value}`, value * 1_000_000, RED), value })),
        } } as LayerSummary["params"],
      }],
    };
    const { container, unmount } = renderTimeline({ tracks: [testTrack], selectedLayerId: "fill-1" });
    const paramKey = kind === "color" ? "color" : "opacity";
    act(() => setKeyframeFocus("fill-1", paramKey));
    if (expanded) fireEvent.click(container.querySelector('[data-testid="kf-lane-twirl"]')!);
    const diamond = container.querySelector(`${expanded ? '.kf-sublane-diamond' : '.kf-diamond'}[data-kf-id="c1"]`)!;
    const fromX = parseFloat((diamond as HTMLElement).style.left);
    expect(Number.isFinite(fromX)).toBe(true);
    if (ending === "alt") act(() => {
      setKeyframeSelection([
        { layerId: "fill-1", paramKey, kfId: "c0" },
        { layerId: "fill-1", paramKey, kfId: "c1" },
      ]);
    });
    try {
      fireEvent.pointerDown(diamond, { button: 0, clientX: fromX, clientY: 20, altKey: ending === "alt" });
      expect(playheadTimeUs()).toBe(500_000);
      let toX = ending === "click" ? fromX + 1 : ending === "vertical" ? fromX : fromX + 40;
      const toY = ending === "vertical" ? 40 : 20;
      if (ending !== "release-only") fireEvent.pointerMove(window, { clientX: toX, clientY: toY });
      expect(playheadTimeUs()).toBe(500_000);
      if (ending === "return") {
        toX = fromX;
        fireEvent.pointerMove(window, { clientX: toX, clientY: 20 });
      }
      if (ending === "cancel") fireEvent.pointerCancel(window);
      else if (ending === "escape") fireEvent.keyDown(window, { key: "Escape" });
      else if (ending === "blur") fireEvent.blur(window);
      else if (ending === "unmount") unmount();
      else fireEvent.pointerUp(window, { clientX: toX, clientY: toY });
      expect(playheadTimeUs()).toBe(ending === "click" ? 1_000_000 : 500_000);
      expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(
        ["drag", "alt", "release-only"].includes(ending) ? 1 : 0,
      );
      fireEvent.pointerMove(window, { clientX: fromX + 60, clientY: 20 });
      fireEvent.pointerUp(window, { clientX: fromX + 60, clientY: 20 });
      expect(playheadTimeUs()).toBe(ending === "click" ? 1_000_000 : 500_000);
    } finally {
      fireEvent.pointerCancel(window);
      unmount();
      releaseTransport(engine);
      engine.dispose();
      audio.dispose();
      ticker.destroy();
      clearKeyframeSelection();
    }
  });

  it.each([true, false])("keeps the keyframe gesture through a window change (expanded %s)", async expanded => {
    ipcMocks.updateParamTracksMulti.mockClear();
    const { container } = renderTimeline({ tracks: [fillTrack], durationUs: 60_000_000 });
    act(() => setKeyframeFocus("fill-1", "color"));
    if (expanded) fireEvent.click(screen.getByTestId("kf-lane-twirl"));
    const dot = container.querySelector(`.${expanded ? "kf-sublane-diamond" : "kf-diamond"}[data-kf-id="c1"]`)!;
    fireEvent.pointerDown(dot, { button: 0, clientX: 80, clientY: 20 });
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(dot.isConnected).toBe(true);
    fireEvent.pointerMove(window, { clientX: 120, clientY: 20 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 20 });
    await waitFor(() => expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-kf-id="c1"]')).toBeNull();
  });

  it("keeps the in-clip easing menu usable after its clip leaves the window", async () => {
    const { container } = renderTimeline({ tracks: [fillTrack], durationUs: 60_000_000 });
    act(() => setKeyframeFocus("fill-1", "color"));
    const dot = container.querySelector('.kf-diamond[data-kf-id="c0"]')!;
    fireEvent.contextMenu(dot);
    const hold = await screen.findByTestId("easing-cmd-hold");
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(hold.isConnected).toBe(true);
    ipcMocks.updateParamTracksMulti.mockClear();
    fireEvent.click(hold);
    await waitFor(() => expect(ipcMocks.updateParamTracksMulti).toHaveBeenCalledTimes(1));
    expect(dot.isConnected).toBe(false);
  });

  it("draws an armed COLOUR preview in place of the committed colour track", () => {
    const { container } = renderTimeline({ tracks: [fillTrack], selectedLayerId: "fill-1" });
    act(() => setKeyframeFocus("fill-1", "color"));
    const committed = diamondLeft(container, "c1");
    expect(committed).toBeGreaterThan(0);

    // The later key moved from half-way to three-quarters of the clip, so its
    // diamond sits 1.5× as far along the chip, whatever the zoom.
    act(() =>
      setTrackPreview(
        "fill-1",
        "color",
        colorTrack([colorKey("c0", 0, RED), colorKey("c1", 1_500_000, GREEN)]),
      ),
    );

    expect(diamondLeft(container, "c1")).toBeCloseTo(committed * 1.5, 3);
    expect(diamondLeft(container, "c0")).toBe(0);
  });
});

describe("Timeline sample-region gesture", () => {
  const ARM = {
    layerId: "audio-1",
    effectId: "fx-1",
    inKey: "profile_in_us",
    outKey: "profile_out_us",
    minUs: 250_000,
  };

  /// A 2 s audio clip playing its media from 0.5 s, carrying a denoise effect
  /// whose sample region is already written. At 80 px/s the block is 160 px
  /// wide, so a press 40 px in is half a second into the clip and one second
  /// into its media — the two axes never share a number here.
  const audioLayer: LayerSummary = {
    ...layer,
    id: "audio-1",
    label: "Voice",
    kind: "Audio",
    t_start_us: 0,
    t_end_us: 2_000_000,
    params: {
      kind: "Audio",
      media_id: "media-audio",
      media_label: "voice.wav",
      src_in_us: 500_000,
      src_out_us: 2_500_000,
      gain_db: staticNum(0),
      pan: staticNum(0),
      fade_in_us: 0,
      fade_out_us: 0,
      mute: false,
      role: "dialogue",
    },
    effects: [
      {
        id: "fx-1",
        kind: "audio.denoise",
        enabled: true,
        params: {
          strength: staticNum(12),
          margin: staticNum(8),
          profile_in_us: staticNum(1_000_000),
          profile_out_us: staticNum(1_500_000),
        },
      },
    ],
  };
  const audioTrack: TrackSummary = { ...track, layers: [audioLayer] };

  beforeEach(() => {
    clearLayerSelection();
    setActiveRegion(null);
    useAudioRegionArmStore.setState({ armed: null });
    useAudioRegionFocusStore.setState({ mounted: [] });
    ipcMocks.updateLayerParamTracks.mockClear();
    ipcMocks.moveLayer.mockClear();
    useAppSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        display_mode: "AllTracks",
        tail_snap_enabled: false,
      },
    }));
  });
  afterEach(() => {
    cleanup();
    useAudioRegionArmStore.setState({ armed: null });
    useAudioRegionFocusStore.setState({ mounted: [] });
  });

  it("keeps the split height for a spanning clip whose audio overlap is offscreen", () => {
    const wide = { ...layer, t_end_us: 60_000_000 };
    const { container } = renderTimeline({ tracks: [{ ...track, layers: [wide, audioLayer] }], durationUs: wide.t_end_us });
    const video = container.querySelector<HTMLElement>(`[data-layer-id="${wide.id}"]`)!;
    const height = video.style.height;
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(container.querySelector(`[data-layer-id="${audioLayer.id}"]`)).toBeNull();
    expect(video.isConnected).toBe(true);
    expect(video.style.height).toBe(height);
  });

  it("keeps the audio region gesture until release outside its clip window", async () => {
    const { getByText } = renderTimeline({ tracks: [audioTrack], durationUs: 60_000_000 });
    act(() => armRegionSelect(ARM));
    const block = getByText("Voice").closest(".timeline-layer")!;
    fireEvent.pointerDown(block, { button: 0, clientX: 40, clientY: 30 });
    act(() => setTimelineScrollLeftPx(null, 2400));
    expect(block.isConnected).toBe(true);
    fireEvent.pointerMove(window, { clientX: 120, clientY: 30 });
    await act(async () => { fireEvent.pointerUp(window, { clientX: 120, clientY: 30 }); });
    expect(ipcMocks.updateLayerParamTracks).toHaveBeenCalledTimes(1);
    expect(block.isConnected).toBe(false);
  });

  it("an armed clip takes the press as a region drag, not a select or a move", async () => {
    const { getByText } = renderTimeline({ tracks: [audioTrack] });
    act(() => armRegionSelect(ARM));
    const block = getByText("Voice").closest(".timeline-layer") as HTMLElement;
    expect(block.style.cursor).toBe("crosshair");

    fireEvent.pointerDown(block, { button: 0, clientX: 40, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 30 });
    await act(async () => {
      fireEvent.pointerUp(window, { clientX: 120, clientY: 30 });
    });

    // Both bounds as ONE batch, in source µs: the press at 0.5 s of the clip is
    // 1 s of the media, the release at 1.5 s is 2 s.
    expect(ipcMocks.updateLayerParamTracks).toHaveBeenCalledTimes(1);
    expect(ipcMocks.updateLayerParamTracks).toHaveBeenCalledWith("audio-1", [
      ["effects[fx-1].params[profile_in_us]", { mode: "Static", value: 1_000_000 }],
      ["effects[fx-1].params[profile_out_us]", { mode: "Static", value: 2_000_000 }],
    ]);
    expect(useAudioRegionArmStore.getState().armed).toBeNull();
    // The press belonged to the region and to nothing else.
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
  });

  it("a press on another clip spends the arm and is otherwise handled normally", () => {
    const mixed: TrackSummary = {
      ...track,
      layers: [audioLayer, { ...linkedLayer, id: "other-1", label: "Other" }],
    };
    const { getByText } = renderTimeline({ tracks: [mixed] });
    act(() => armRegionSelect(ARM));
    const other = getByText("Other").closest(".timeline-layer") as HTMLElement;

    fireEvent.pointerDown(other, { button: 0, clientX: 200, clientY: 30 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 30 });

    expect(useAudioRegionArmStore.getState().armed).toBeNull();
    expect(ipcMocks.updateLayerParamTracks).not.toHaveBeenCalled();
    expect(primaryLayerIdOf(currentSelection())).toBe("other-1");
  });

  it("Escape spends the arm", () => {
    renderTimeline({ tracks: [audioTrack] });
    act(() => armRegionSelect(ARM));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useAudioRegionArmStore.getState().armed).toBeNull();
  });

  // Spec Decision 12: the band's visibility follows the card the user already
  // has open, so there is no toggle of its own to explain.
  it("draws the band only while a card claims this clip", () => {
    renderTimeline({ tracks: [audioTrack] });
    expect(screen.queryByTestId("audio-region-band")).toBeNull();

    act(() => setRegionFocus({ layerId: "audio-1", effectId: "fx-1" }));
    const band = screen.getByTestId("audio-region-band");
    // The stored region covers [1 s, 1.5 s) of the media, which this clip plays
    // at [0.5 s, 1 s) — 40 px in at 80 px/s, and 40 px wide.
    expect(band.style.left).toBe("40px");
    expect(band.style.width).toBe("40px");

    act(() => setRegionFocus({ layerId: "some-other-layer", effectId: "fx-1" }));
    expect(screen.queryByTestId("audio-region-band")).toBeNull();
  });

  it("an edge handle moves its own bound and leaves the clip alone", async () => {
    renderTimeline({ tracks: [audioTrack] });
    act(() => setRegionFocus({ layerId: "audio-1", effectId: "fx-1" }));
    const handle = screen.getByTestId("audio-region-handle-out");

    fireEvent.pointerDown(handle, { button: 0, clientX: 80, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 30 });
    await act(async () => {
      fireEvent.pointerUp(window, { clientX: 120, clientY: 30 });
    });

    expect(ipcMocks.updateLayerParamTracks).toHaveBeenCalledWith("audio-1", [
      ["effects[fx-1].params[profile_out_us]", { mode: "Static", value: 2_000_000 }],
    ]);
    // The handle sits inside the block: without its own claim on the press the
    // clip would have been selected and a move armed under the edge drag.
    expect(ipcMocks.moveLayer).not.toHaveBeenCalled();
    expect(primaryLayerIdOf(currentSelection())).toBeNull();
  });
});

// The clip menu is placed at fixed cursor coordinates, so it closes when the
// timeline scrolls under it — and only then: Chromium fires a scroll event with
// no movement just after a popup mounts, and a menu that read that as a scroll
// dismissed itself before the user saw it (`contextMenuAnchor.ts`).
describe("clip context menu and scrolling", () => {
  // `waitFor` polls on the real clock, and the menu query reads the whole
  // document: an earlier case may leave a fake clock or a mounted tree behind.
  beforeEach(() => { vi.useRealTimers(); cleanup(); });
  afterEach(cleanup);
  const menu = () => document.querySelector(".app-menu-list");
  const openClipMenu = async (getByText: (text: string) => HTMLElement) => {
    fireEvent.contextMenu(getByText("Clip A").closest(".timeline-layer")!, { clientX: 40, clientY: 30 });
    await waitFor(() => expect(menu()).not.toBeNull());
  };

  it("stays open through a scroll event that moved nothing", async () => {
    const { getByText, getByTestId } = renderTimeline({});
    await openClipMenu(getByText);
    act(() => { getByTestId("timeline-track-viewport").dispatchEvent(new Event("scroll")); });
    // And a scroll elsewhere in the window: another panel's list is not the
    // content this menu points at.
    act(() => { document.body.dispatchEvent(new Event("scroll")); });
    expect(menu(), "a scroll that moved nothing must not dismiss the clip menu").not.toBeNull();
  });

  it("closes when the timeline really scrolls under it", async () => {
    const { getByText, getByTestId } = renderTimeline({});
    await openClipMenu(getByText);
    const viewport = getByTestId("timeline-track-viewport");
    act(() => {
      viewport.scrollLeft = 120;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() => expect(menu()).toBeNull());
  });
});
