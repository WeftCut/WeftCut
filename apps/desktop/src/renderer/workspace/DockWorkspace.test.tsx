// @vitest-environment jsdom

import { StrictMode, type ComponentProps, type ComponentType } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DockviewApi } from "dockview-react";

const dockHarness = vi.hoisted(() => ({
  api: null as unknown,
  captures: [] as Record<string, unknown>[],
  readyCalls: 0,
  renderWatermark: false,
  headerApi: null as unknown,
  contentApi: null as unknown,
  contentKind: null as string | null,
  contentInstance: null as string | null,
}));

const previewHarness = vi.hoisted(() => ({
  sequence: 0,
  mounts: 0,
  unmounts: 0,
}));

/// The last props the Timeline was handed, so a test can prove WHICH
/// composition a Panel rendered without mounting the real timeline tree.
const timelineHarness = vi.hoisted(() => ({
  props: null as { compositionId: string | null; tracks: { id: string }[] } | null,
}));

vi.mock("dockview-react", async () => {
  const React = await import("react");
  return {
    DockviewReact: (props: Record<string, unknown>) => {
      dockHarness.captures.push(props);
      // dockview-react keeps its instance across StrictMode's effect replay
      // and fires `onReady` once per instance, not once per effect setup.
      const ready = React.useRef(false);
      React.useEffect(() => {
        if (ready.current) return;
        ready.current = true;
        dockHarness.readyCalls += 1;
        (props.onReady as (event: { api: unknown }) => void)({
          api: dockHarness.api,
        });
      }, [props.onReady]);
      const Watermark = props.watermarkComponent as
        | ComponentType
        | undefined;
      const tabComponents = props.tabComponents as
        | Record<
            string,
            ComponentType<{
              api: unknown;
              tabLocation: "header" | "headerOverflow";
            }>
          >
        | undefined;
      const Tab = tabComponents?.["weftcut-tab"] as
        | ComponentType<{
            api: unknown;
            containerApi: unknown;
            tabLocation: "header" | "headerOverflow";
          }>
        | undefined;
      const components = props.components as
        | Record<
            string,
            ComponentType<{
              api: unknown;
              containerApi: unknown;
              params: { kind: string; instance: string | null };
            }>
          >
        | undefined;
      const Content = components?.["weftcut-panel"];
      return (
        <div data-testid="dockview">
          {dockHarness.renderWatermark && Watermark ? <Watermark /> : null}
          {dockHarness.headerApi && Tab ? (
            <Tab
              api={dockHarness.headerApi}
              containerApi={dockHarness.api}
              tabLocation="header"
            />
          ) : null}
          {dockHarness.contentApi && dockHarness.contentKind && Content ? (
            <Content
              api={dockHarness.contentApi}
              containerApi={dockHarness.api}
              params={{
                kind: dockHarness.contentKind,
                instance: dockHarness.contentInstance,
              }}
            />
          ) : null}
        </div>
      );
    },
    themeAbyss: {
      name: "abyss",
      className: "dockview-theme-abyss",
      colorScheme: "dark",
    },
  };
});

// The Workspace reads `view.json` to unfold this project's timeline tabs after
// every layout apply; an empty document leaves the root's row standing alone.
vi.mock("../ipc", () => ({
  importCancel: vi.fn(),
  viewStateGet: vi.fn().mockResolvedValue({
    composition_tabs: [],
    active_composition_id: null,
    track_heights: {},
    expanded_tracks: [],
  }),
  viewStateSet: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../timeline/Timeline", () => ({
  Timeline: (props: { compositionId: string | null; tracks: { id: string }[] }) => {
    timelineHarness.props = props;
    return null;
  },
}));
vi.mock("../app/PreviewSection", async () => {
  const React = await import("react");
  return {
    PreviewSection: ({ visible }: { visible: boolean }) => {
      const [resource] = React.useState(
        () => `preview-resource-${++previewHarness.sequence}`,
      );
      React.useEffect(() => {
        previewHarness.mounts += 1;
        return () => {
          previewHarness.unmounts += 1;
        };
      }, []);
      return (
        <div
          data-testid="preview-probe"
          data-resource={resource}
          data-visible={visible ? "true" : "false"}
        />
      );
    },
  };
});
vi.mock("../panels/MediaPool", () => ({
  MediaDropZone: ({ children }: { children: React.ReactNode }) => children,
  MediaPool: () => null,
}));
vi.mock("../panels/TransitionsPanel", () => ({ TransitionsPanel: () => null }));
vi.mock("../panels/AttributePanel", () => ({ AttributePanel: () => null }));
vi.mock("../panels/CaptionPanel", () => ({ CaptionPanel: () => null }));
vi.mock("../panels/EffectPanel", () => ({ EffectPanel: () => null }));
vi.mock("../panels/PlayheadPanel", () => ({ PlayheadPanel: () => null }));
vi.mock("../panels/RoleMixerPanel", () => ({ RoleMixerPanel: () => null }));
// Only the throttled hook is stubbed — its timer would keep the inspector
// Panels re-rendering through a test. The rest of the store is real: the anchor
// store reads the playhead when the editing target changes.
vi.mock("../state/playheadStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/playheadStore")>()),
  usePlayheadTimeUsThrottled: () => 0,
}));

import {
  DockWorkspace,
  type DockPanelContracts,
} from "./DockWorkspace";
import {
  DOCK_COMPONENT_ID,
  DOCK_TAB_COMPONENT_ID,
  EDITING_OPEN_PANEL_KINDS,
  PANEL_KINDS,
  stripThickness,
} from "./panelRegistry";
import {
  EDGE_DOCK_FRACTION,
  type DockWorkspaceController,
} from "./dockWorkspaceAdapter";
import {
  focusedCompositionId,
  openComposition,
} from "../state/compositionAnchorStore";
import i18n from "../i18n";
import { useProjectStore } from "../state/projectStore";
import {
  compositionFixture,
  groupLayerFixture,
  summaryFixture,
} from "../testing/summaryFixture";

afterEach(() => cleanup());

function strictModeApi() {
  const panels = new Map<
    string,
    {
      id: string;
      group: {
        panels: unknown[];
        model: { header: { hidden: boolean } };
        api: { isMaximized(): boolean };
      };
      api: {
        id: string;
        title: string;
        group: { panels: unknown[] };
        setActive: ReturnType<typeof vi.fn>;
        setTitle: ReturnType<typeof vi.fn>;
        setSize: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        maximize: ReturnType<typeof vi.fn>;
      };
    }
  >();
  const groups: { panels: unknown[]; model: { header: { hidden: boolean } } }[] =
    [];
  const addPanel = vi.fn((options: Record<string, unknown>) => {
    const position = options.position as
      | { referencePanel?: string; direction?: string }
      | undefined;
    const reference = position?.referencePanel
      ? panels.get(position.referencePanel)
      : undefined;
    const group = position?.direction === "within" && reference
      ? reference.group
      : {
          panels: [] as unknown[],
          model: { header: { hidden: false } },
          api: { isMaximized: () => false },
        };
    if (!groups.includes(group)) groups.push(group);
    const panel = {
      id: String(options.id),
      group,
      api: {} as {
        id: string;
        title: string;
        group: { panels: unknown[] };
        setActive: ReturnType<typeof vi.fn>;
        setTitle: ReturnType<typeof vi.fn>;
        setSize: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        maximize: ReturnType<typeof vi.fn>;
      },
    };
    panel.api = {
      id: panel.id,
      title: String(options.title ?? panel.id),
      group,
      setActive: vi.fn(),
      setTitle: vi.fn((title: string) => {
        panel.api.title = title;
      }),
      setSize: vi.fn(),
      close: vi.fn(() => {
        panels.delete(panel.id);
        const index = group.panels.indexOf(panel);
        if (index >= 0) group.panels.splice(index, 1);
      }),
      maximize: vi.fn(),
    };
    group.panels.push(panel);
    panels.set(panel.id, panel);
    return panel;
  });
  const overlayDisposers: ReturnType<typeof vi.fn>[] = [];
  const onWillShowOverlay = vi.fn(() => {
    const dispose = vi.fn();
    overlayDisposers.push(dispose);
    return { dispose };
  });
  const event = vi.fn(() => ({ dispose: vi.fn() }));
  const onDidLayoutChange = drivableEvent();
  const onWillDragGroup = drivableEvent();
  const onWillDragPanel = drivableEvent();
  const onWillDrop = drivableEvent();
  const clear = vi.fn(() => {
    panels.clear();
    groups.splice(0);
  });
  const toJSON = vi.fn(() => ({
    grid: {
      root: {
        type: "branch",
        data: groups.map((group, index) => {
          const views = group.panels.map((candidate) =>
            String((candidate as { id: string }).id),
          );
          return {
            type: "leaf",
            size: 100,
            data: {
              id: `test-group-${index}`,
              views,
              activeView: views[0],
            },
          };
        }),
        size: 100,
      },
      orientation: "HORIZONTAL",
      width: 1_000,
      height: 800,
    },
    panels: Object.fromEntries([...panels.keys()].map((id) => [id, { id }])),
  }));
  const fromJSON = vi.fn((data: unknown) => {
    clear();
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const candidate = node as { type?: string; data?: unknown };
      if (candidate.type === "branch") {
        for (const child of (candidate.data as unknown[]) ?? []) walk(child);
        return;
      }
      const views = (candidate.data as { views?: string[] } | undefined)?.views ?? [];
      let reference: string | undefined;
      for (const id of views) {
        addPanel({
          id,
          title: id,
          ...(reference
            ? { position: { referencePanel: reference, direction: "within" } }
            : {}),
        });
        reference ??= id;
      }
    };
    walk((data as { grid?: { root?: unknown } })?.grid?.root);
  });
  const api = {
    width: 1_000,
    height: 800,
    get totalPanels() {
      return panels.size;
    },
    get panels() {
      return [...panels.values()];
    },
    get groups() {
      return groups;
    },
    getPanel: (id: string) => panels.get(id),
    addPanel,
    onWillShowOverlay,
    onWillDrop,
    onDidLayoutChange,
    onWillDragGroup,
    onWillDragPanel,
    onDidActivePanelChange: event,
    onDidMaximizedGroupChange: event,
    hasMaximizedGroup: vi.fn(() => false),
    exitMaximizedGroup: vi.fn(),
    clear,
    toJSON,
    fromJSON,
  } as unknown as DockviewApi;
  return {
    api,
    panels,
    addPanel,
    fromJSON,
    onWillShowOverlay,
    overlayDisposers,
    onDidLayoutChange,
    onWillDragGroup,
    onWillDragPanel,
    onWillDrop,
  };
}

/** A Group element parented exactly as Dockview parents it: inside the
 *  Splitview whose class names carry the axis it is sized along. Unparented for
 *  a Group outside the grid, which is what floating and popped-out look like. */
function groupElement(axis?: "width" | "height"): HTMLElement {
  const element = document.createElement("div");
  if (axis) {
    const splitview = document.createElement("div");
    splitview.className = `dv-split-view-container ${
      axis === "width" ? "dv-horizontal" : "dv-vertical"
    }`;
    splitview.appendChild(element);
  }
  return element;
}

/** A Dockview `Event` the test can fire, for the hooks that only ever act from
 *  inside a subscription (the strip's thickness pin re-runs on layout change). */
function drivableEvent() {
  const listeners = new Set<(value: unknown) => void>();
  return Object.assign(
    vi.fn((listener: (value: unknown) => void) => {
      listeners.add(listener);
      return { dispose: vi.fn(() => listeners.delete(listener)) };
    }),
    { emit: (value: unknown = {}) => listeners.forEach((listener) => listener(value)) },
  );
}

const contracts: DockPanelContracts = {
  summary: null,
  previewRef: { current: null },
  onSeek: vi.fn(),
  onTogglePlay: vi.fn(),
  previewDecodableOf: () => false,
  revealedTrackId: null,
  keybindings: {},
  importsById: new Map(),
  readinessById: new Map(),
  readinessOf: () => ({ ready: true }),
  optimizeById: new Map(),
  onMutated: async () => {},
  onImportMedia: async () => {},
  selectedLayerId: null,
  onSelectLayer: vi.fn(),
  onRevealTrack: vi.fn(),
};

/// A project whose one Group sits on the root's timeline — placed once, then
/// twice, for the tab's anchor menu.
const GROUP_ID = "comp-lower-third";

function rootWithRefs(...starts: number[]) {
  return summaryFixture({
    root: {
      duration_us: 10_000_000,
      tracks: [
        {
          id: "t-root",
          kind: "Video",
          label: null,
          enabled: true,
          locked: false,
          muted: false,
          solo: false,
          role: null,
          transient: true,
          layers: starts.map((tStartUs, index) =>
            groupLayerFixture({
              id: `ref-${"ab"[index]}`,
              compositionId: GROUP_ID,
              compositionLabel: "Lower third",
              tStartUs,
              tEndUs: tStartUs + 2_000_000,
            }),
          ),
        },
      ],
    },
    groups: [
      compositionFixture({
        id: GROUP_ID,
        label: "Lower third",
        duration_us: 2_000_000,
      }),
    ],
  });
}

const placedOnce = () => rootWithRefs(0);
const placedTwice = () => rootWithRefs(0, 2_000_000);

beforeEach(() => {
  useProjectStore.getState().apply(null);
  timelineHarness.props = null;
  dockHarness.captures.length = 0;
  dockHarness.readyCalls = 0;
  dockHarness.renderWatermark = false;
  dockHarness.headerApi = null;
  dockHarness.contentApi = null;
  dockHarness.contentKind = null;
  dockHarness.contentInstance = null;
  previewHarness.sequence = 0;
  previewHarness.mounts = 0;
  previewHarness.unmounts = 0;
});

function visibilityApi(initial: boolean) {
  let visible = initial;
  const listeners = new Set<() => void>();
  const dispose = vi.fn((listener: () => void) => listeners.delete(listener));
  const api = {
    id: "preview",
    get isVisible() {
      return visible;
    },
    onDidVisibilityChange(listener: () => void) {
      listeners.add(listener);
      return { dispose: () => dispose(listener) };
    },
  };
  return {
    api,
    listenerCount: () => listeners.size,
    setVisible(next: boolean) {
      visible = next;
      for (const listener of listeners) listener();
    },
    dispose,
  };
}

describe("DockWorkspace React integration", () => {
  it("constructs one adapter layout and one DnD subscription under StrictMode", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;

    const controllers: (DockWorkspaceController | null)[] = [];
    render(
      <StrictMode>
        <DockWorkspace
          contracts={contracts}
          onControllerReady={(controller) => controllers.push(controller)}
        />
      </StrictMode>,
    );

    // The Dock is ready once, but StrictMode repeats this component's effect
    // setup: the replay rebinds a fresh adapter to the same API, whose layout
    // registration is idempotent, and leaves a live controller behind.
    expect(dockHarness.readyCalls).toBe(1);
    expect(controllers.at(-1)).not.toBeNull();
    expect(dock.addPanel).toHaveBeenCalledTimes(EDITING_OPEN_PANEL_KINDS.length);
    expect(dock.panels.size).toBe(EDITING_OPEN_PANEL_KINDS.length);
    // StrictMode tears the first ready effect down and recreates it. Each API
    // lifetime has exactly one subscription; the first is disposed before the
    // second becomes live.
    expect(dock.onWillShowOverlay).toHaveBeenCalledTimes(2);
    expect(dock.overlayDisposers[0]).toHaveBeenCalledOnce();

    const props = dockHarness.captures.at(-1) as unknown as ComponentProps<
      typeof DockWorkspace
    > & {
      components: Record<string, unknown>;
      tabComponents: Record<string, unknown>;
      disableFloatingGroups: boolean;
      dndStrategy: string;
      keyboardNavigation: boolean | undefined;
      announcements: boolean;
    };
    expect(Object.keys(props.components)).toEqual([DOCK_COMPONENT_ID]);
    expect(Object.keys(props.tabComponents)).toEqual([DOCK_TAB_COMPONENT_ID]);
    expect(props.disableFloatingGroups).toBe(true);
    expect(props.dndStrategy).toBe("html5");
    // Keyboard docking moved to dockview-enterprise in v8; passing the option
    // without that module only logs an error, so it stays off.
    expect(props.keyboardNavigation).toBeUndefined();
    expect(props.announcements).toBe(true);
  });

  it("publishes Dockview visibility without remounting an always-rendered Preview", () => {
    const dock = strictModeApi();
    const visibility = visibilityApi(true);
    dockHarness.api = dock.api;
    dockHarness.contentApi = visibility.api;
    dockHarness.contentKind = "preview";

    const view = render(
      <StrictMode>
        <DockWorkspace contracts={contracts} />
      </StrictMode>,
    );

    const probe = screen.getByTestId("preview-probe");
    const resource = probe.dataset.resource;
    expect(probe.dataset.visible).toBe("true");
    expect(visibility.listenerCount()).toBe(1);

    act(() => visibility.setVisible(false));
    expect(screen.getByTestId("preview-probe").dataset.visible).toBe("false");
    expect(screen.getByTestId("preview-probe").dataset.resource).toBe(resource);
    expect(visibility.listenerCount()).toBe(1);

    act(() => visibility.setVisible(true));
    expect(screen.getByTestId("preview-probe").dataset.resource).toBe(resource);

    view.unmount();
    expect(visibility.listenerCount()).toBe(0);
    expect(previewHarness.unmounts).toBe(previewHarness.mounts);
  });

  it.each([
    ["media", true], ["playhead", true], ["preview", false], ["timeline", false],
  ])("applies the export lock to the %s panel according to its role", (kind, locked) => {
    dockHarness.api = strictModeApi().api;
    dockHarness.contentApi = visibilityApi(true).api;
    dockHarness.contentKind = kind;
    const view = render(<DockWorkspace contracts={{ ...contracts, editingLocked: true }} />);
    const panel = document.querySelector(`.weft-dock-panel[data-panel-kind="${kind}"]`)!;

    expect(panel.hasAttribute("inert")).toBe(locked);
    const lock = document.querySelector(".weft-dock-panel-lock");
    expect(!!lock).toBe(locked);
    expect(lock?.closest("[inert]") ?? null).toBeNull();
    // The Panel behind is inert, so the overlay itself must say why to a
    // screen reader: not hidden from it, and carrying the reason as text.
    if (lock) {
      expect(lock.closest('[aria-hidden="true"]')).toBeNull();
      expect(lock.textContent).toBe(i18n.t("dock_workspace.locked_during_export"));
    }

    view.rerender(<DockWorkspace contracts={contracts} />);
    expect(panel.hasAttribute("inert")).toBe(false);
    expect(document.querySelector(".weft-dock-panel-lock")).toBeNull();
  });

  it("maximizes from the tab chrome", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "effect",
      title: "Effect",
      group: { panels: [{ id: "attribute" }, { id: "effect" }] },
    };

    render(<DockWorkspace contracts={contracts} />);

    const effect = dock.panels.get("effect");
    fireEvent.doubleClick(
      document.querySelector('.weft-dock-tab[data-panel-kind="effect"]')!,
    );
    expect(effect?.api.maximize).toHaveBeenCalledOnce();
  });

  it.each(PANEL_KINDS)("closes only the right-clicked %s panel from its tab", async (kind) => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: kind,
      title: kind,
      group: { panels: [{ id: kind }, { id: "other-panel" }] },
    };

    render(<DockWorkspace contracts={contracts} />);
    const panel = dock.panels.get(kind) ?? dock.addPanel({ id: kind, title: kind });
    const otherPanels = [...dock.panels.values()].filter((other) => other !== panel);

    fireEvent.contextMenu(document.querySelector(`.weft-dock-tab[data-panel-kind="${kind}"]`)!);
    fireEvent.click(await screen.findByText("Close Panel"));

    expect(panel.api.close).toHaveBeenCalledOnce();
    for (const other of otherPanels) expect(other.api.close).not.toHaveBeenCalled();
    expect(screen.queryByText("Close Panel")).toBeNull();
  });

  it("dismisses a panel tab's context menu with Escape without closing the panel", async () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "effect",
      title: "Effect",
      group: { panels: [{ id: "effect" }] },
    };
    render(<DockWorkspace contracts={contracts} />);

    fireEvent.contextMenu(document.querySelector('.weft-dock-tab[data-panel-kind="effect"]')!);
    await screen.findByText("Close Panel");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    expect(screen.queryByText("Close Panel")).toBeNull();
    expect(dock.panels.get("effect")?.api.close).not.toHaveBeenCalled();
  });

  // A bound timeline Panel is addressed by its composition, but everything the
  // user and the stylesheet see is the kind — the tab title, the panel marker
  // and the focus region an ADR 0041 scope is matched against.
  it("marks a bound timeline Panel and its tab by kind", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "timeline:comp-7",
      title: "Timeline",
      group: { panels: [{ id: "timeline:comp-7" }] },
    };
    dockHarness.contentApi = {
      id: "timeline:comp-7",
      isVisible: true,
      onDidVisibilityChange: () => ({ dispose: vi.fn() }),
    };
    dockHarness.contentKind = "timeline";
    dockHarness.contentInstance = "comp-7";

    render(<DockWorkspace contracts={contracts} />);

    expect(
      document.querySelector('.weft-dock-tab[data-panel-kind="timeline"]'),
    ).not.toBeNull();
    const panel = document.querySelector<HTMLElement>(
      '.weft-dock-panel[data-panel-kind="timeline"]',
    );
    expect(panel?.dataset.focusRegion).toBe("timeline");
  });

  // The heart of ADR 0053: a timeline Panel renders the composition its own
  // address names. Two of them can therefore stand open showing different
  // timelines, whichever one the keyboard happens to be in.
  it("renders the composition its address names, not the focused one", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.contentApi = {
      id: `timeline:${GROUP_ID}`,
      isVisible: true,
      onDidVisibilityChange: () => ({ dispose: vi.fn() }),
    };
    dockHarness.contentKind = "timeline";
    dockHarness.contentInstance = GROUP_ID;
    useProjectStore.getState().apply(placedOnce());

    render(<DockWorkspace contracts={contracts} />);

    // The root has focus — nothing opened the Group — and the Panel still draws
    // the Group's own (empty) track list rather than the root's.
    expect(focusedCompositionId()).toBe(placedOnce().root_id);
    expect(timelineHarness.props?.compositionId).toBe(GROUP_ID);
    expect(timelineHarness.props?.tracks).toEqual([]);
  });

  // The tab strip IS the navigation the breadcrumb was (ADR 0053), so the two
  // things a crumb row used to say have to be on the tab: which composition
  // this is, and how the Panel got there.
  it("names a Group's tab after its composition and prints the route in the tooltip", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: `timeline:${GROUP_ID}`,
      title: "Timeline",
      group: { panels: [{ id: `timeline:${GROUP_ID}` }] },
    };
    useProjectStore.getState().apply(placedOnce());

    render(<DockWorkspace contracts={contracts} />);
    act(() => {
      openComposition(GROUP_ID, "ref-a");
    });

    const tab = document.querySelector<HTMLElement>(
      '.weft-dock-tab[data-panel-kind="timeline"]',
    );
    expect(tab?.querySelector(".weft-dock-tab-label")?.textContent).toBe(
      "Lower third",
    );
    expect(tab?.title).toBe("fixture › Lower third");
  });

  // Kind alone stops identifying a timeline tab as soon as a second composition
  // is open, and the only other thing a tab strip offers is order — which every
  // drag changes. So the tab carries the composition half of its Panel id.
  it("carries the composition its Panel id names on the tab", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: `timeline:${GROUP_ID}`,
      title: "Timeline",
      group: { panels: [{ id: `timeline:${GROUP_ID}` }] },
    };
    useProjectStore.getState().apply(placedOnce());

    render(<DockWorkspace contracts={contracts} />);

    const tab = document.querySelector<HTMLElement>(
      '.weft-dock-tab[data-panel-kind="timeline"]',
    );
    expect(tab?.dataset.panelInstance).toBe(GROUP_ID);
  });

  it("offers every placement of a Group placed twice, and none of a Group placed once", async () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: `timeline:${GROUP_ID}`,
      title: "Timeline",
      group: { panels: [{ id: `timeline:${GROUP_ID}` }] },
    };
    useProjectStore.getState().apply(placedOnce());

    render(<DockWorkspace contracts={contracts} />);
    act(() => {
      openComposition(GROUP_ID, "ref-a");
    });
    const tab = document.querySelector('.weft-dock-tab[data-panel-kind="timeline"]')!;

    // One placement is not a choice, so the submenu is not offered at all.
    fireEvent.contextMenu(tab);
    expect(await screen.findByText("Close Panel")).toBeTruthy();
    expect(screen.queryByText("Switch instance")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    act(() => {
      useProjectStore.getState().apply(placedTwice());
    });
    fireEvent.contextMenu(tab);
    // The rows themselves are `anchorEntryLabel`'s, covered in
    // `timelineTabName.test.ts`; what the tab decides is whether to offer them.
    expect(await screen.findByText("Switch instance")).toBeTruthy();
    expect(screen.getByTitle("Choose the placement instance this Group timeline refers to")).toBeTruthy();
  });

  // The strip's grip IS this tab, repositioned by CSS onto the button row. The
  // `--grip` class is what `workspace.css` keys its `:has()` scope off, so its
  // presence/absence is the whole contract between renderer and stylesheet.
  it("renders Quick Actions as a drag grip while it is alone in its group", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "quick-actions",
      title: "Quick Actions",
      group: { panels: [{ id: "quick-actions" }], element: groupElement("width") },
      width: 44,
      height: 400,
      onDidDimensionsChange: () => ({ dispose: () => {} }),
    };

    render(<DockWorkspace contracts={contracts} />);

    const grip = document.querySelector<HTMLElement>(".weft-dock-tab--grip");
    expect(grip).toBeTruthy();
    expect(grip?.dataset.panelKind).toBe("quick-actions");
    // A full-height column puts the grip on top, so the glyph lies flat.
    expect(grip?.dataset.orientation).toBe("vertical");
    expect(document.querySelector(".weft-dock-tab-label")).toBeNull();
  });

  // Tabbed in with other Panels there must be a real tab — otherwise there is
  // no way to switch to the strip at all.
  it("falls back to a normal tab once Quick Actions shares a group", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "quick-actions",
      title: "Quick Actions",
      group: {
        panels: [{ id: "attribute" }, { id: "quick-actions" }],
        element: groupElement("width"),
      },
      width: 240,
      height: 400,
      onDidDimensionsChange: () => ({ dispose: () => {} }),
    };

    render(<DockWorkspace contracts={contracts} />);

    expect(document.querySelector(".weft-dock-tab--grip")).toBeNull();
    expect(
      document.querySelector('.weft-dock-tab[data-panel-kind="quick-actions"]'),
    ).toBeTruthy();
  });

  it("does not maximize the strip on a double-clicked grip", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "quick-actions",
      title: "Quick Actions",
      group: { panels: [{ id: "quick-actions" }], element: groupElement("width") },
      width: 44,
      height: 400,
      onDidDimensionsChange: () => ({ dispose: () => {} }),
    };

    render(<DockWorkspace contracts={contracts} />);

    fireEvent.doubleClick(document.querySelector(".weft-dock-tab--grip")!);
    expect(dock.panels.get("quick-actions")?.api.maximize).not.toHaveBeenCalled();
  });

  it("closes the strip from the grip's context menu", async () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.headerApi = {
      id: "quick-actions",
      title: "Quick Actions",
      group: { panels: [{ id: "quick-actions" }], element: groupElement("width") },
      width: 44,
      height: 400,
      onDidDimensionsChange: () => ({ dispose: () => {} }),
    };

    render(<DockWorkspace contracts={contracts} />);

    // Captured up front: closing removes the panel from the harness's map.
    const strip = dock.panels.get("quick-actions");
    fireEvent.contextMenu(document.querySelector(".weft-dock-tab--grip")!);
    fireEvent.click(await screen.findByText("Close Panel"));
    expect(strip?.api.close).toHaveBeenCalledOnce();
  });

  interface StripGroupOptions {
    width: number;
    height: number;
    groupPanels: { id: string }[];
    /** The axis the Dock Tree reports for the strip's Group. Omitted for a
     *  Group outside the grid, where the strip falls back to its own shape. */
    axis?: "width" | "height";
  }

  /** One Dock Group, shaped as Dockview builds them. A factory rather than an
   *  inline literal because a layout restore REPLACES the Group object under a
   *  reused Panel, and the pin has to follow it there. */
  function stripGroup(options: StripGroupOptions) {
    return {
      element: groupElement(options.axis),
      panels: options.groupPanels,
      model: { header: { hidden: false }, headerPosition: "top" },
      api: {
        width: options.width,
        height: options.height,
        setConstraints: vi.fn(),
        setSize: vi.fn(),
      },
    };
  }

  type StripGroup = ReturnType<typeof stripGroup>;

  /** Swap the Group out from under the mounted Panel, the way a layout restore
   *  does: `fromJSON` rebuilds every Group object but REUSES the Panel, so
   *  `api.group` points somewhere new while the Panel's React tree — and every
   *  effect in it — carries on untouched. */
  function restoreIntoGroup(replacement: StripGroup): void {
    (dockHarness.contentApi as { group: StripGroup }).group = replacement;
  }

  /** Mount the strip as the sole Panel content with a given Group geometry.
   *  The Group's size doubles as the Panel's: the header takes its slice out of
   *  the strip's LONG axis, so the short axis the pin cares about is the same
   *  number on both. */
  function renderStrip(options: StripGroupOptions) {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    const group = stripGroup(options);
    dockHarness.contentApi = {
      id: "quick-actions",
      width: options.width,
      height: options.height,
      group,
      isVisible: true,
      onDidVisibilityChange: () => ({ dispose: () => {} }),
      onDidDimensionsChange: () => ({ dispose: () => {} }),
    };
    dockHarness.contentKind = "quick-actions";
    render(<DockWorkspace contracts={contracts} />);
    return { group, dock };
  }

  // Why the header moves at all: see QuickActionsDockPanel in DockWorkspace.tsx.
  describe("Quick Actions header position", () => {
    it("moves the header beside a row of buttons", () => {
      const { group } = renderStrip({
        width: 400,
        height: 44,
        axis: "height",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.model.headerPosition).toBe("left");
    });

    it("keeps the header above a column of buttons", () => {
      const { group } = renderStrip({
        width: 44,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.model.headerPosition).toBe("top");
    });

    it("leaves a shared group's header alone", () => {
      const { group } = renderStrip({
        width: 400,
        height: 44,
        axis: "height",
        groupPanels: [{ id: "attribute" }, { id: "quick-actions" }],
      });
      expect(group.model.headerPosition).toBe("top");
    });

    it("restores the header when the strip unmounts", () => {
      const { group } = renderStrip({
        width: 400,
        height: 44,
        axis: "height",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.model.headerPosition).toBe("left");
      cleanup();
      expect(group.model.headerPosition).toBe("top");
    });

    // `headerPosition` is not carried in a persisted snapshot (normalizeNode
    // keeps only views/activeView/id), so a restored Group always comes back
    // with Dockview's default `top`. Aiming it once at mount left a restored
    // row of buttons with the grip stranded above them instead of beside them.
    it("re-aims the header at the Group a restore rebuilt", () => {
      const { group, dock } = renderStrip({
        width: 400,
        height: 44,
        axis: "height",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.model.headerPosition).toBe("left");

      const restored = stripGroup({
        width: 400,
        height: 44,
        axis: "height",
        groupPanels: [{ id: "quick-actions" }],
      });
      restoreIntoGroup(restored);
      act(() => dock.onDidLayoutChange.emit());

      expect(restored.model.headerPosition).toBe("left");
    });
  });

  // Which axis may be capped, and when it must not be, is the whole story:
  // see useFixedStripThickness in DockWorkspace.tsx.
  describe("Quick Actions fixed thickness", () => {
    const UNBOUNDED = Number.MAX_SAFE_INTEGER;

    function constraints(group: StripGroup) {
      const calls = group.api.setConstraints.mock.calls;
      return calls[calls.length - 1]?.[0] as Record<string, number> | undefined;
    }

    /** The cap a bar laid out along `axis` holds: its short axis fixed at the
     *  strip thickness, its long axis free. */
    function pinned(axis: "width" | "height") {
      const thickness = stripThickness();
      return axis === "width"
        ? {
            minimumWidth: thickness,
            minimumHeight: thickness,
            maximumWidth: thickness,
            maximumHeight: UNBOUNDED,
          }
        : {
            minimumWidth: thickness,
            minimumHeight: thickness,
            maximumHeight: thickness,
            maximumWidth: UNBOUNDED,
          };
    }

    it("pins a column of buttons to a fixed width", () => {
      const { group } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(constraints(group)).toEqual(pinned("width"));
      expect(group.api.setSize).toHaveBeenCalledWith({ width: stripThickness() });
    });

    it("pins a row of buttons to a fixed height", () => {
      const { group } = renderStrip({
        width: 400,
        height: 200,
        axis: "height",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(constraints(group)).toEqual(pinned("height"));
      expect(group.api.setSize).toHaveBeenCalledWith({ height: stripThickness() });
    });

    it("leaves a bar that already fits its thickness alone", () => {
      const { group } = renderStrip({
        width: stripThickness(),
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.api.setSize).not.toHaveBeenCalled();
    });

    it("keeps a shared group free to size for its other Panels", () => {
      const { group } = renderStrip({
        width: 400,
        height: 200,
        axis: "height",
        groupPanels: [{ id: "attribute" }, { id: "quick-actions" }],
      });
      expect(constraints(group)).toEqual({
        maximumWidth: UNBOUNDED,
        maximumHeight: UNBOUNDED,
      });
      expect(group.api.setSize).not.toHaveBeenCalled();
    });

    // The cap must be gone before the drop re-splits the grid, or the clamp
    // lands on the new split's long axis and shrink-wraps whatever it contains.
    it("lifts the cap for the length of a Dock drag", () => {
      const { group, dock } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });

      act(() => dock.onWillDragGroup.emit({ group }));
      expect(constraints(group)).toEqual({
        maximumWidth: UNBOUNDED,
        maximumHeight: UNBOUNDED,
      });

      act(() => {
        document.dispatchEvent(new Event("dragend"));
      });
      expect(constraints(group)).toEqual(pinned("width"));
    });

    // A Panel dragged out of a shared group takes its tab — the drag source —
    // with it, so `dragend` fires on a detached node that no listener can see.
    // Waiting for it left the cap released for the rest of the session.
    it("re-pins from the drop itself, with no dragend to be had", async () => {
      const { group, dock } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });

      act(() => dock.onWillDragPanel.emit({ panel: { id: "quick-actions" } }));
      expect(constraints(group)).toEqual({
        maximumWidth: UNBOUNDED,
        maximumHeight: UNBOUNDED,
      });

      await act(async () => {
        dock.onWillDrop.emit();
      });
      expect(constraints(group)).toEqual(pinned("width"));
    });

    // A Group whose container cannot spare the thickness reports back a size we
    // never asked for; re-requesting it on every layout pass would never end.
    it("stops resizing a group that refuses the thickness", () => {
      const { group, dock } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(group.api.setSize).toHaveBeenCalledTimes(1);

      act(() => dock.onDidLayoutChange.emit());
      act(() => dock.onDidLayoutChange.emit());
      expect(group.api.setSize).toHaveBeenCalledTimes(1);
    });

    // A layout restore (`fromJSON`) rebuilds every Group object while REUSING
    // the Panel, so the strip wakes up in a Group this effect has never
    // written to — and none of its deps changed, so it never re-runs. Reading
    // the Group once at setup left the pin talking to the discarded object
    // while the live one kept whatever width the restore's proportional
    // relayout produced (measured at 67px against a 44px bar), and the
    // autosave wrote that width straight back to disk.
    it("follows the Panel into the Group a restore rebuilt", () => {
      const { group, dock } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      const capped = constraints(group);

      const restored = stripGroup({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      restoreIntoGroup(restored);
      act(() => dock.onDidLayoutChange.emit());

      expect(constraints(restored)).toEqual(pinned("width"));
      expect(restored.api.setSize).toHaveBeenCalledWith({ width: stripThickness() });
      // The discarded Group is left exactly as it was — no write follows the
      // Panel out of it.
      expect(constraints(group)).toEqual(capped);
    });

    // The refusals are a per-Group ledger. Carrying one across a rebuild would
    // make the new Group inherit a "we already tried that" verdict it never
    // gave, and the bar would never be resized to thickness there.
    it("does not carry one Group's refusals into the next", () => {
      const { group, dock } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      // 200 is now a refused size on the original Group.
      act(() => dock.onDidLayoutChange.emit());
      expect(group.api.setSize).toHaveBeenCalledTimes(1);

      const restored = stripGroup({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      restoreIntoGroup(restored);
      act(() => dock.onDidLayoutChange.emit());

      expect(restored.api.setSize).toHaveBeenCalledWith({ width: stripThickness() });
    });

    // The bug this rule exists for: a bar docked beside the Timeline gets a
    // cell far wider than it is tall, and reading that as a row lays the
    // buttons out across the one axis that cannot be pinned — leaving a
    // horizontal strip adrift in a tall empty block.
    it("takes its axis from the Dock Tree over the Group's shape", () => {
      const { group } = renderStrip({
        width: 718,
        height: 210,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(
        document.querySelector('[role="toolbar"]')?.getAttribute("aria-orientation"),
      ).toBe("vertical");
      expect(constraints(group)).toEqual(pinned("width"));
    });

    // Floating and popped-out Groups have no branch to read, and no splitter to
    // pin against either.
    it("caps nothing for a Group that is not in the grid", () => {
      const { group } = renderStrip({
        width: 200,
        height: 400,
        groupPanels: [{ id: "quick-actions" }],
      });
      expect(constraints(group)).toEqual({
        maximumWidth: UNBOUNDED,
        maximumHeight: UNBOUNDED,
      });
      expect(group.api.setSize).not.toHaveBeenCalled();
    });

    it("releases the cap when the strip unmounts", () => {
      const { group } = renderStrip({
        width: 200,
        height: 400,
        axis: "width",
        groupPanels: [{ id: "quick-actions" }],
      });
      cleanup();
      expect(constraints(group)).toEqual({
        maximumWidth: UNBOUNDED,
        maximumHeight: UNBOUNDED,
      });
    });
  });

  it("passes no tab context menu to Dockview", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;

    render(<DockWorkspace contracts={contracts} />);

    const props = dockHarness.captures[
      dockHarness.captures.length - 1
    ] as Record<string, unknown>;
    expect(props.getTabContextMenuItems).toBeUndefined();
  });

  it("widens drop targets and sizes the overlay to the resulting split", () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;

    render(<DockWorkspace contracts={contracts} />);

    const props = dockHarness.captures[
      dockHarness.captures.length - 1
    ] as unknown as {
      dropOverlayModel: (params: { location: string }) => unknown;
      dndEdges: unknown;
    };

    // A group's split band is half of it, the layout a split produces, and its
    // activation zone stops short of the middle, which stays a merge.
    const content = props.dropOverlayModel({ location: "content" }) as {
      activationSize: { value: number; type: string };
      size: { value: number; type: string };
    };
    expect(content.size).toEqual({ value: 50, type: "percentage" });
    expect(content.activationSize.type).toBe("percentage");
    expect(content.activationSize.value).toBeLessThan(50);
    expect(props.dropOverlayModel({ location: "tab" })).toBeUndefined();
    expect(
      props.dropOverlayModel({ location: "header_space" }),
    ).toBeUndefined();
    // The whole-workspace edge band: a hittable activation width, and a band
    // matching the EDGE_DOCK_FRACTION slice the adapter's repair delivers.
    // (Its capture-phase tab-strip hijack is bowed out in the adapter.)
    expect(props.dndEdges).toMatchObject({
      size: { value: EDGE_DOCK_FRACTION * 100, type: "percentage" },
    });
  });

  it("renders Open Panel and Reset Workspace recovery for an empty tree", async () => {
    const dock = strictModeApi();
    dockHarness.api = dock.api;
    dockHarness.renderWatermark = true;

    render(<DockWorkspace contracts={contracts} />);

    expect(screen.getByRole("region", { name: "Empty workspace" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Open Panel/ }));
    fireEvent.click(await screen.findByText("Role Mixer"));
    expect(dock.addPanel.mock.calls.some(([options]) =>
      (options as { id?: string }).id === "role-mixer"
    )).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Reset Workspace" }));
    expect(dock.fromJSON).toHaveBeenCalledOnce();
    expect(new Set(dock.panels.keys())).toEqual(new Set(EDITING_OPEN_PANEL_KINDS));
    expect(dock.panels.has("role-mixer")).toBe(false);
  });
});
