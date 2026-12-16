import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// `cyclePlaybackResolution` is the one command in this file that COMMITS,
// and committing means IPC, which a node-env unit test has no bridge for.
// Only the setter is replaced: `playbackResolution` and
// `useAppSettingsStore` stay real, so every check predicate below still
// reads the live store.
vi.mock("../settings/appSettingsStore", async (importActual) => ({
  ...(await importActual<typeof import("../settings/appSettingsStore")>()),
  setPlaybackResolution: vi.fn(() => Promise.resolve({} as never)),
}));

import { buildAppCommands } from "./appCommands";
import { setPlaybackResolution } from "../settings/appSettingsStore";
import { ACTION_DEFS } from "../shortcuts/defs";
import type { HandlerMap } from "../shortcuts/useShortcuts";
import type { LayerSummary, ProjectSummary, TrackSummary } from "../ipc";
import { useProjectStore } from "../state/projectStore";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { clearLayerSelection, setLayerSelection } from "../state/selectionStore";
import { setTool } from "../state/toolStore";
import { useAgentActivity } from "../agent/activityStore";
import { endCrop, useCropEditingStore } from '../state/cropEditingStore';
import { useCompositionAnchorStore } from '../state/compositionAnchorStore';
import en from "../i18n/locales/en-US";
import { summaryFixture } from "../testing/summaryFixture";
import { useProjectTrust } from "../motifs/projectTrust";
import { defaultTransitionDurationUs } from "../timeline/transitions";
import { timeUsAtFrame } from "../frames";

const noop = () => {};

// App's real HandlerMap keys (everything except the Timeline-local link
// op), including the palette action itself.
const handlers: HandlerMap = {
  save: noop, saveAs: noop, closeProject: noop, undo: noop, redo: noop,
  togglePlay: noop, deleteSelected: noop, rippleDeleteSelected: noop,
  copySelected: noop, pasteAtPlayhead: noop,
  splitAtPlayhead: noop, deleteStartToPlayhead: noop, deleteEndFromPlayhead: noop,
  importMedia: noop, export: noop,
  selectTool: noop, toggleBladeMode: noop, selectTextTool: noop, selectHandTool: noop, toggleLog: noop,
  toggleDisplayMode: noop,
  seekFrameBack: noop, seekFrameForward: noop, seekSecondBack: noop,
  seekSecondForward: noop, seekPrevEdit: noop, seekNextEdit: noop,
  seekStart: noop, seekEnd: noop,
  openSearchPalette: noop, openSettings: noop,
};

const menu = {
  openGroup: noop, addToGroup: noop, moveToComposition: noop,
  autoCaptionSelected: noop, detectPausesSelected: noop, describeSelected: noop,
  reviewShots: noop,
  addColorLayer: noop, addTextLayer: noop,
  openMotifPicker: noop,
  openAgentPanel: noop, toggleAgentMode: noop,
  createCheckpoint: noop,
  moveToNewTrack: noop,
  toggleMarkersVisible: noop,
  applyDefaultTransition: noop,
  openVoiceoverDialog: noop,
  recordScreen: noop,
  checkPortability: noop,
  projectTrust: noop,
  packProject: noop,
  openProject: noop,
};

const flags = { busy: false, canUndo: true, canRedo: false, exportLocked: true };

function resolveKey(obj: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<any>((acc, k) => acc?.[k], obj);
}

describe("buildAppCommands", () => {
  it("derives one command per handled ActionId", () => {
    const ids = buildAppCommands(handlers, menu, flags).map((d) => d.id);
    for (const id of Object.keys(handlers)) {
      if (id !== "openSearchPalette") expect(ids).toContain(id);
    }
  });

  it("leaves out openSearchPalette and the Timeline's link op, without duplicates", () => {
    const defs = buildAppCommands(handlers, menu, flags);
    const ids = defs.map((d) => d.id);
    expect(ids).toContain("save");
    expect(ids).toContain("seekStart");
    expect(ids).not.toContain("openSearchPalette");
    expect(ids).not.toContain("toggleLinkSelected"); // Timeline registers it
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("appends the menu-only commands", () => {
    const ids = buildAppCommands(handlers, menu, flags).map((d) => d.id);
    for (const id of [
      "addColorLayer",
      "addTextLayer",
      "openMotifPicker",
      "openAgentPanel",
      "toggleAgentMode",
      "createCheckpoint",
      "moveToNewTrack",
      "toggleMarkersVisible",
    ]) {
      expect(ids).toContain(id);
    }
  });

  it("holds the way into the agent view during an export, never the way back", () => {
    const toggle = buildAppCommands(handlers, menu, { ...flags, exportLocked: true }).find((d) => d.id === "toggleAgentMode")!;
    expect(toggle.enabled!()).toBe(false);
    useAgentActivity.setState({ mode: "agent" });
    try {
      expect(toggle.enabled!()).toBe(true);
    } finally {
      useAgentActivity.setState({ mode: "editor" });
    }
  });

  // A no-binding command can be a toggle too, and one that can't report its
  // state leaves the palette guessing which way a selection would flip it. The
  // read is live for the same reason the tool checkmarks are: nothing rebuilds
  // the catalogue when an app setting changes.
  it("lets a no-binding command report check state, read live", () => {
    // Built BEFORE the flip, like the tool-checkmark case: a build-time snapshot
    // would report "showing" forever.
    const defs = buildAppCommands(handlers, menu, flags);
    const markers = defs.find((d) => d.id === "toggleMarkersVisible")!;
    expect(markers.actionId).toBe("toggleMarkersVisible");
    expect(markers.checked!()).toBe(true);
    try {
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, markers_visible: false },
      }));
      expect(markers.checked!()).toBe(false);
    } finally {
      useAppSettingsStore.setState((s) => ({
        settings: { ...s.settings, markers_visible: true },
      }));
    }
    // A no-binding command that is not checkable stays that way.
    expect(defs.find((d) => d.id === "createCheckpoint")!.checked).toBeUndefined();
  });

  // One File menu item, two actions (ADR 0182): its label names the one
  // choosing it would take, and it waits until the project's state is known.
  it("labels the project trust item by what it does, and enables it once the trust state is read", () => {
    const trustItem = () => buildAppCommands(handlers, menu, flags).find((d) => d.id === "projectTrust")!;
    const state = (trusted: boolean) => ({ project: "Film", trusted, dismissed: false, prompt: false, motifs: [] });
    try {
      useProjectTrust.setState({ summary: null });
      expect(trustItem().enabled!()).toBe(false);
      useProjectTrust.setState({ summary: state(false) });
      expect(trustItem().enabled!()).toBe(true);
      expect(trustItem().labelKey).toBe("actions.project_trust");
      useProjectTrust.setState({ summary: state(true) });
      expect(trustItem().labelKey).toBe("actions.untrust_project");
      expect(resolveKey(en, "actions.untrust_project")).toBe("Stop trusting this project");
    } finally {
      useProjectTrust.setState({ summary: null, open: false });
    }
  });

  // The self-contained third of the namespace: no binding, no App closure. All
  // four report check state, and all four must read it LIVE — they are built
  // before every flip below, which a build-time snapshot would freeze.
  describe("self-contained toggles", () => {
    it("reports clip snapping live", () => {
      const snap = buildAppCommands(handlers, menu, flags).find(
        (d) => d.id === "toggleTailSnap",
      )!;
      expect(snap.actionId).toBe("toggleTailSnap");
      expect(snap.checked!()).toBe(true);
      try {
        useAppSettingsStore.setState((s) => ({
          settings: { ...s.settings, tail_snap_enabled: false },
        }));
        expect(snap.checked!()).toBe(false);
      } finally {
        useAppSettingsStore.setState((s) => ({
          settings: { ...s.settings, tail_snap_enabled: true },
        }));
      }
    });

    // The three absolute setters: exactly one checked at a time, and none
    // of them ever DISABLED — the current value stays selectable, because
    // greying it out would say the mode is unavailable rather than already
    // chosen. They outlived the strip's collapse to one cycling button
    // because a palette cannot cycle: you type "1/4" and you expect 1/4.
    it("checks exactly one playback resolution and disables none", () => {
      const defs = buildAppCommands(handlers, menu, flags);
      const ids = [
        "setPlaybackResolutionFull",
        "setPlaybackResolutionHalf",
        "setPlaybackResolutionQuarter",
      ] as const;
      const rows = ids.map((id) => defs.find((d) => d.id === id)!);
      for (const row of rows) expect(row.enabled).toBeUndefined();
      try {
        for (const value of ["full", "half", "quarter"] as const) {
          useAppSettingsStore.setState((s) => ({
            settings: { ...s.settings, playback_resolution: value },
          }));
          expect(rows.filter((r) => r.checked!()).length).toBe(1);
        }
      } finally {
        useAppSettingsStore.setState((s) => ({
          settings: { ...s.settings, playback_resolution: "full" },
        }));
      }
    });

    // The strip's one-button form of those three. Every rung is reachable from
    // every other, so there is nothing to gate; and "is the cycle on?" has no
    // answer, so there is nothing to check.
    it("advances one rung per run, off the live value", async () => {
      const cycle = buildAppCommands(handlers, menu, flags).find(
        (d) => d.id === "cyclePlaybackResolution",
      )!;
      expect(cycle.checked).toBeUndefined();
      expect(cycle.enabled).toBeUndefined();
      const commit = vi.mocked(setPlaybackResolution);
      try {
        for (const [from, to] of [
          ["full", "half"],
          // Reading live is the point of this row: a value captured when the
          // command was BUILT would step from `full` again here.
          ["half", "quarter"],
          // The wrap. Without it the button is a one-way trip to quarter.
          ["quarter", "full"],
        ] as const) {
          useAppSettingsStore.setState((s) => ({
            settings: { ...s.settings, playback_resolution: from },
          }));
          commit.mockClear();
          await cycle.run();
          expect(commit, `from ${from}`).toHaveBeenCalledWith(to);
        }
      } finally {
        useAppSettingsStore.setState((s) => ({
          settings: { ...s.settings, playback_resolution: "full" },
        }));
      }
    });
  });

  it("lists Settings once, from the catalogue rather than as a menu-only entry", () => {
    // It carries a binding now (Cmd+, — the macOS App menu's Settings slot), so
    // it arrives through the HandlerMap; appending it again would double it.
    const defs = buildAppCommands(handlers, menu, flags);
    expect(defs.filter((d) => d.id === "openSettings")).toHaveLength(1);
    expect(defs.find((d) => d.id === "openSettings")?.actionId).toBe("openSettings");
  });

  it("every labelKey resolves in the en-US locale", () => {
    for (const d of buildAppCommands(handlers, menu, flags)) {
      expect(typeof resolveKey(en, d.labelKey), d.labelKey).toBe("string");
    }
  });

  it("wires enabled gates to the flags", () => {
    const defs = buildAppCommands(handlers, menu, flags);
    const by = (id: string) => defs.find((d) => d.id === id)!;
    expect(by("undo").enabled!()).toBe(true);
    expect(by("redo").enabled!()).toBe(false);
    expect(by("export").enabled!()).toBe(false);
    expect(by("togglePlay").enabled).toBeUndefined();
  });

  describe("tool checkmarks", () => {
    afterEach(() => setTool("select"));

    it("read toolStore live, not a build-time snapshot", () => {
      // Built BEFORE the tool switch: a snapshot would freeze on "select".
      const defs = buildAppCommands(handlers, menu, flags);
      const by = (id: string) => defs.find((d) => d.id === id)!;
      expect(by("selectTool").checked!()).toBe(true);
      expect(by("toggleBladeMode").checked!()).toBe(false);
      setTool("blade");
      expect(by("selectTool").checked!()).toBe(false);
      expect(by("toggleBladeMode").checked!()).toBe(true);
      setTool("text");
      expect(by("toggleBladeMode").checked!()).toBe(false);
      expect(by("selectTextTool").checked!()).toBe(true);
      // Non-modal commands are not checkable at all.
      expect(by("save").checked).toBeUndefined();
    });

    // Both pointer tools share one gate: a project with no layer has nothing
    // to cut and no canvas to click. Read LIVE off the project mirror, and
    // built BEFORE the first layer lands, for the reason `projectHasLayers`
    // gives: the strip re-renders on that flip in the same commit as App, ahead
    // of any flag App could hand the provider.
    it("greys the Blade and the Text tool together until the project has a layer", () => {
      const defs = buildAppCommands(handlers, menu, flags);
      const by = (id: string) => defs.find((d) => d.id === id)!;
      try {
        useProjectStore.getState().apply({ ...summaryFixture(), layer_count: 0 });
        expect(by("toggleBladeMode").enabled!()).toBe(false);
        expect(by("selectTextTool").enabled!()).toBe(false);
        useProjectStore.getState().apply({ ...summaryFixture(), layer_count: 1 });
        expect(by("toggleBladeMode").enabled!()).toBe(true);
        expect(by("selectTextTool").enabled!()).toBe(true);
      } finally {
        useProjectStore.getState().apply(null);
      }
      // Selection is always available — there is no state it cannot be armed in.
      expect(by("selectTool").enabled).toBeUndefined();
    });
  });

  it("shortcut-backed commands reuse ACTION_DEFS labelKeys", () => {
    const save = buildAppCommands(handlers, menu, flags).find((d) => d.id === "save")!;
    expect(save.labelKey).toBe(ACTION_DEFS.save.labelKey);
    expect(save.actionId).toBe("save");
  });

  // Shared live-store fixtures for the enabled-gate suites below.
  function layer(
    id: string,
    tStartUs: number,
    tEndUs: number,
    cls: "visual" | "audio" = "visual",
  ): LayerSummary {
    const kind = cls === "audio" ? "Audio" : "Color";
    return {
      id, kind, label: id, t_start_us: tStartUs, t_end_us: tEndUs,
      enabled: true, locked: false, color_hint: "#888",
      params: { kind } as LayerSummary["params"], effects: [],
    };
  }
  function track(id: string, layers: LayerSummary[]): TrackSummary {
    return {
      id, kind: "Video", label: id, enabled: true, locked: false,
      muted: false, solo: false, role: null, transient: false, layers,
    };
  }
  function seed(tracks: TrackSummary[]): void {
    const summary: ProjectSummary = summaryFixture({
      project_id: "p",
      name: "p",
      media: [],
      history: { cursor: 0, len: 0, can_undo: false, can_redo: false },
      audio_roles: [],
      root: {
        width: 640,
        height: 360,
        fps_num: 30,
        fps_den: 1,
        duration_pinned: false,
        fps_locked: false,
        duration_us: 0,
        tracks: tracks,
        markers: [],
        transitions: [],
        links: [],
      },
    });
    useProjectStore.getState().apply(summary);
  }

  describe('crop commands', () => {
    const by = (id: string) => buildAppCommands(handlers, menu, flags).find(d => d.id === id)!;
    const video = () => ({ ...layer('video', 0, 1_000_000), kind: 'VideoClip', params: { kind: 'VideoClip', crop: null } } as LayerSummary);
    afterEach(() => {
      endCrop(); clearLayerSelection(); useProjectStore.getState().apply(null);
      useCompositionAnchorStore.setState({ previewTargetId: null });
    });
    it('enters and exits from the same command, and selection tool also exits', () => {
      seed([track('t', [video()])]); setLayerSelection('video', ['video']);
      const command = by('editCrop');
      expect(command.enabled!()).toBe(true);
      void command.run(); expect(command.checked!()).toBe(true);
      expect(useCropEditingStore.getState().layerId).toBe('video');
      void command.run(); expect(command.checked!()).toBe(false);
      void command.run(); setTool('select'); expect(command.checked!()).toBe(false);
    });
    it('gates both entry and reset on the selected video and its locks/visibility', () => {
      expect(by('editCrop').enabled!()).toBe(false);
      for (const over of [{ locked: true }, { enabled: false }]) {
        seed([track('t', [{ ...video(), ...over }])]); setLayerSelection('video', ['video']);
        expect(by('editCrop').enabled!()).toBe(false);
        seed([{ ...track('t', [video()]), ...over }]); setLayerSelection('video', ['video']);
        expect(by('editCrop').enabled!()).toBe(false);
      }
      seed([track('t', [layer('audio', 0, 1_000_000, 'audio')])]); setLayerSelection('audio', ['audio']);
      expect(by('editCrop').enabled!()).toBe(false);
      seed([track('t', [video()])]); setLayerSelection('video', ['video']);
      expect(by('resetCrop').enabled!()).toBe(false);
      const cropped = video();
      if (cropped.params.kind === 'VideoClip') cropped.params.crop = { x: 0.2, y: 0, w: 0.8, h: 1 };
      seed([track('t', [cropped])]); setLayerSelection('video', ['video']);
      expect(by('resetCrop').enabled!()).toBe(true);
    });
  });

  // "Move to a new track" offers itself only when ONE fresh lane could hold the
  // whole selection, so the impossible request never has to be refused after the
  // fact. Both inputs are read live: the commands are built BEFORE the selection
  // is made in every case below, which a build-time snapshot would freeze.
  describe("moveToNewTrack enabled", () => {
    const predicate = () =>
      buildAppCommands(handlers, menu, flags).find((d) => d.id === "moveToNewTrack")!
        .enabled!();

    afterEach(() => {
      clearLayerSelection();
      useProjectStore.getState().apply(null);
    });

    it("is disabled with an empty selection", () => {
      seed([track("t1", [layer("a", 0, 1_000_000)])]);
      expect(predicate()).toBe(false);
    });

    it("is disabled when two selected clips of one class overlap in time", () => {
      seed([
        track("t1", [layer("a", 0, 2_000_000)]),
        track("t2", [layer("b", 1_000_000, 3_000_000)]),
      ]);
      setLayerSelection("a", ["a", "b"]);
      expect(predicate()).toBe(false);
    });

    it("is enabled when the overlapping pair is visual + audio — one lane takes both", () => {
      seed([
        track("t1", [layer("a", 0, 2_000_000)]),
        track("t2", [layer("b", 1_000_000, 3_000_000, "audio")]),
      ]);
      setLayerSelection("a", ["a", "b"]);
      expect(predicate()).toBe(true);
    });

    it("is enabled for two same-class clips that do not overlap", () => {
      seed([
        track("t1", [layer("a", 0, 1_000_000)]),
        track("t2", [layer("b", 1_000_000, 2_000_000)]),
      ]);
      setLayerSelection("a", ["a", "b"]);
      expect(predicate()).toBe(true);
    });

    it("is enabled for a lone clip", () => {
      seed([track("t1", [layer("a", 0, 1_000_000)])]);
      setLayerSelection("a", ["a"]);
      expect(predicate()).toBe(true);
    });
  });

  // Ripple delete gates where plain Delete does not: the ripple can be
  // genuinely impossible, and the palette is one of the four surfaces that has
  // to say so. Read live for moveToNewTrack's reason — the commands are built
  // before the selection is made in both cases below.
  describe("rippleDeleteSelected enabled", () => {
    const predicate = () =>
      buildAppCommands(handlers, menu, flags).find(
        (d) => d.id === "rippleDeleteSelected",
      )!.enabled!();

    afterEach(() => {
      clearLayerSelection();
      useProjectStore.getState().apply(null);
    });

    it("is disabled with an empty selection", () => {
      seed([track("t1", [layer("a", 0, 1_000_000)])]);
      expect(predicate()).toBe(false);
    });

    it("is enabled for a clip whose span closes cleanly", () => {
      seed([
        track("t1", [layer("a", 0, 1_000_000), layer("b", 1_000_000, 2_000_000)]),
      ]);
      setLayerSelection("a", ["a"]);
      expect(predicate()).toBe(true);
    });

    // The planner's verdict, not a selection check: a clip STARTING inside the
    // span being closed has nowhere honest to go, so the palette row greys.
    it("is disabled when a clip starts inside the span being closed", () => {
      seed([
        track("t1", [layer("a", 0, 1_000_000), layer("b", 1_000_000, 2_000_000)]),
        track("t2", [layer("c", 500_000, 800_000)]),
      ]);
      setLayerSelection("a", ["a"]);
      expect(predicate()).toBe(false);
    });
  });

  // "Apply default transition" gates on cut-existence — an eligible adjacency
  // between two visual layers, anywhere. Read live from the project store for
  // the same built-before-seeded reason as moveToNewTrack above.
  describe("applyDefaultTransition enabled", () => {
    const predicate = () =>
      buildAppCommands(handlers, menu, flags).find(
        (d) => d.id === "applyDefaultTransition",
      )!.enabled!();

    // The default duration at the seeded composition's 30 fps; read once the
    // eval module the frame grid needs is loaded.
    let d = 0;
    beforeAll(() => { d = defaultTransitionDurationUs(30, 1); });

    afterEach(() => {
      useProjectStore.getState().apply(null);
    });

    it("is disabled with no project", () => {
      expect(predicate()).toBe(false);
    });

    it("is enabled when two visual layers touch on one track (each exactly the default long — d ≤ min is inclusive)", () => {
      seed([
        track("t1", [layer("a", 0, d), layer("b", d, 2 * d)]),
      ]);
      expect(predicate()).toBe(true);
    });

    it("is disabled when a participant is shorter than the default duration (kernel eligibility, ADR 0048)", () => {
      // A whole frame short: the gate counts in frames, as the add does.
      const short = timeUsAtFrame(29, 30, 1);
      seed([
        track("t1", [layer("a", 0, short), layer("b", short, 3 * d)]),
      ]);
      expect(predicate()).toBe(false);
    });

    it("is disabled when the only adjacency is audio (never a participant)", () => {
      seed([
        track("t1", [
          layer("a", 0, 1_000_000, "audio"),
          layer("b", 1_000_000, 2_000_000, "audio"),
        ]),
      ]);
      expect(predicate()).toBe(false);
    });

    it("is disabled when visual layers merely gap", () => {
      // Both long enough for the default: only the gap can disable it.
      seed([
        track("t1", [layer("a", 0, d), layer("b", d + 100_000, 2 * d + 100_000)]),
      ]);
      expect(predicate()).toBe(false);
    });
  });
});
