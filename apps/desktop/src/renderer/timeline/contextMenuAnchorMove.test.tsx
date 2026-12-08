// @vitest-environment jsdom
// The cursor-anchored menus that close when what they point at moves: the
// track header's, the ruler's, a marker's and the Media Pool card's. Each is
// held to the rule `useCloseOnAnchorMove` states — a scroll event that moved
// nothing leaves the menu up (Chromium fires one on the right-clicked element's
// scroll container just after a popup mounts), and a scroll that moves the
// anchor closes it.
//
// jsdom has no layout, so the anchor's rect is a value the test moves.

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";

const ipcMocks = vi.hoisted(() => ({
  renameTrack: vi.fn().mockResolvedValue(undefined),
  updateTrackFlags: vi.fn().mockResolvedValue(undefined),
  deleteTrack: vi.fn().mockResolvedValue(undefined),
  moveMarker: vi.fn().mockResolvedValue(undefined),
  removeMarker: vi.fn().mockResolvedValue(undefined),
  attachMarker: vi.fn().mockResolvedValue(undefined),
  detachMarker: vi.fn().mockResolvedValue(undefined),
  logEmit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../ipc", async (importActual) => {
  const actual = await importActual<typeof import("../ipc")>();
  return { ...actual, ...ipcMocks };
});

import type { MarkerSummary, TrackSummary } from "../ipc";
import { summaryFixture } from "../testing/summaryFixture";
import { useProjectStore } from "../state/projectStore";
import { setTimelineScrollLeftPx } from "../state/timelineScrollStore";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { TrackHeader } from "./TrackHeader";
import { TimelineRuler } from "./TimelineRuler";
import { MarkerLane } from "./MarkerLane";
import { endRename } from "./renameStore";
import { PoolContextMenu } from "../panels/PoolContextMenu";
import type { GroupPoolItem } from "../panels/poolItems";

/// Give `el` a rect whose top the test can move, as a scroll would.
function movableRect(el: Element): { moveBy: (dy: number) => void } {
  let top = 100;
  vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => ({
    top, left: 50, right: 250, bottom: top + 20, width: 200, height: 20, x: 50, y: top,
    toJSON: () => ({}),
  }) as DOMRect);
  return { moveBy: (dy) => { top += dy; } };
}

/// A scroll event on some scroll container. The menus listen on `window` in the
/// capture phase, so where it fires does not matter to them.
function scroll(): void {
  const scroller = document.createElement("div");
  document.body.appendChild(scroller);
  act(() => { scroller.dispatchEvent(new Event("scroll")); });
  scroller.remove();
}

const menuOpen = () => document.querySelector(".app-menu-list") !== null;

/// The rule, run against one menu: `open` right-clicks and returns the element
/// the menu hangs from.
async function holdsUntilItsAnchorMoves(open: () => void, anchor: () => Element): Promise<void> {
  const rect = movableRect(anchor());
  open();
  await waitFor(() => expect(menuOpen()).toBe(true));
  scroll();
  expect(menuOpen(), "a scroll that moved nothing must leave the menu open").toBe(true);
  rect.moveBy(-40);
  scroll();
  await waitFor(() => expect(menuOpen(), "a scroll that moved the anchor closes the menu").toBe(false));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
  setTimelineScrollLeftPx(null, 0);
  useProjectStore.setState({ summary: null });
  endRename();
});

describe("context menus close only when their anchor moves", () => {
  it("the track header's", async () => {
    const track = {
      id: "T1", kind: "Video", label: null, enabled: true, locked: false, muted: false,
      solo: false, role: null, transient: true, layers: [],
    } as TrackSummary;
    const { container } = render(
      <TrackHeader compositionId={null} track={track} height={56} isRevealed={false}
        isExpanded={false} hasKeyframes={false} onToggleExpand={vi.fn()} onMutated={vi.fn().mockResolvedValue(undefined)} />,
    );
    const header = () => container.querySelector('[data-testid="track-header"]')!;
    await holdsUntilItsAnchorMoves(
      () => fireEvent.contextMenu(header(), { clientX: 40, clientY: 110 }),
      header,
    );
  });

  it("the ruler's", async () => {
    const { container } = render(
      <TimelineRuler compositionId={null} pxPerSec={100} totalSec={10} widthPx={1000}
        viewportWidthPx={1000} fpsNum={30} fpsDen={1} onScrub={() => {}} />,
    );
    const strip = () => container.querySelector('[data-testid="timeline-ruler"]')!;
    await holdsUntilItsAnchorMoves(
      () => fireEvent.contextMenu(strip(), { clientX: 300, clientY: 110 }),
      strip,
    );
  });

  it("a marker's", async () => {
    useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, markers_visible: true } }));
    const marker: MarkerSummary = {
      id: "point-1", t_us: 1_000_000, end_t_us: null, label: "", note: "", color_hint: "#ff8800",
      anchor_layer: null, anchor_src_us: null, hibernating: false,
    };
    useProjectStore.getState().apply(summaryFixture({ root: { markers: [marker], tracks: [] } }));
    const { container } = render(
      <MarkerLane compositionId={null} pxPerSec={2000} widthPx={8000} viewportWidthPx={8000} fpsNum={30} fpsDen={1} />,
    );
    const glyph = () => container.querySelector('[data-testid="timeline-marker"][data-marker-id="point-1"]')!;
    await holdsUntilItsAnchorMoves(
      () => fireEvent.contextMenu(glyph(), { clientX: 60, clientY: 110 }),
      glyph,
    );
  });

  it("a Media Pool card's", async () => {
    const card = document.createElement("div");
    document.body.appendChild(card);
    const rect = movableRect(card);
    const onClose = vi.fn();
    const item = { kind: "group", id: "g1", name: "Group 1", durationUs: 1_000_000, refCount: 0 } as unknown as GroupPoolItem;
    render(
      <PoolContextMenu x={60} y={110} card={card} onClose={onClose}
        target={{ kind: "group", item, onOpen: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() }} />,
    );
    await waitFor(() => expect(menuOpen()).toBe(true));
    scroll();
    expect(onClose, "a scroll that moved nothing must leave the menu open").not.toHaveBeenCalled();
    rect.moveBy(-40);
    scroll();
    expect(onClose, "a scroll that moved the card closes the menu").toHaveBeenCalled();
    card.remove();
  });
});
