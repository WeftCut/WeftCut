// @vitest-environment jsdom
// A walkthrough anchor resolved against the page: which element stands for it,
// and what an unknown name is refused with.
import { afterEach, describe, expect, it } from "vitest";
import { resolveBindings } from "../../shared/shortcutPolicy";
import { PANEL_KINDS } from "../../shared/panelKinds";
import type { ProjectSummary } from "../ipc";
import type { EditorUiRefusal } from "../../shared/editorUi";
import { COMMAND_IDS, commandLabelKey, nearestIds, resolveAnchor, resolveSteps, type AnchorContext, type ResolvedAnchor } from "./anchors";

const LAYER = "0198c2f0-0000-7000-8000-000000000001";
const TRACK = "0198c2f0-0000-7000-8000-000000000002";

const summary = {
  compositions: { root: { tracks: [{ id: TRACK, layers: [{ id: LAYER }] }] } },
} as unknown as ProjectSummary;

const ctx: AnchorContext = { t: (key) => key, bindings: resolveBindings({}), summary };

/// jsdom lays nothing out, so an element counts as on screen when it reports a
/// box, as a rendered one does.
function onScreen(html: string): Element {
  const host = document.createElement("div");
  host.innerHTML = html;
  const el = host.firstElementChild!;
  el.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
  document.body.append(host);
  return el;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("a command anchor", () => {
  it("shows on the command's own button, named with its label and the bound key", () => {
    const button = onScreen('<button data-quick-action="splitAtPlayhead"></button>');
    onScreen('<div data-focus-region="timeline" data-panel-visible="true"></div>');
    const r = resolveAnchor({ command: "splitAtPlayhead" }, "steps[0].anchor", ctx);
    expect(r).toMatchObject({ element: button, shown: { shown_on: "button", label: "actions.split_at_playhead" }, closedPanel: null });
    expect((r as ResolvedAnchor).shown.keys).toBeTruthy();
  });

  it("falls back to the panel its key works in when no button is on screen", () => {
    const panel = onScreen('<div data-focus-region="timeline" data-panel-visible="true"></div>');
    expect(resolveAnchor({ command: "selectAll" }, "a", ctx)).toMatchObject({ element: panel, shown: { shown_on: "panel" } });
  });

  it("shows as its card alone when neither is on screen, offering the panel that would hold it", () => {
    expect(resolveAnchor({ command: "selectAll" }, "a", ctx)).toMatchObject({ element: null, shown: { shown_on: "card" }, closedPanel: "timeline" });
    onScreen('<div data-focus-region="timeline" data-panel-visible="false"></div>');
    expect(resolveAnchor({ command: "selectAll" }, "a", ctx)).toMatchObject({ element: null, closedPanel: "timeline" });
  });

  it("takes the user's own binding over the default", () => {
    const rebound: AnchorContext = { ...ctx, bindings: resolveBindings({ save: ["F9"] }) };
    expect(resolveAnchor({ command: "save" }, "a", rebound)).toMatchObject({ shown: { keys: "F9" } });
  });

  it("names a keyless command without a key", () => {
    const r = resolveAnchor({ command: "openProject" }, "a", ctx) as ResolvedAnchor;
    expect(r.shown.label).toBe("actions.open_project");
    expect("keys" in r.shown).toBe(false);
  });

  it("refuses an id the app does not have, naming where it was and the nearest ids", () => {
    const r = resolveAnchor({ command: "splitClip" }, "steps[2].anchor", ctx);
    expect(r).toMatchObject({ variant: "UnknownCommand", data: { field: "steps[2].anchor", command: "splitClip" } });
    const refusal = r as EditorUiRefusal;
    expect(refusal.data?.nearest).toContain("splitAtPlayhead");
    expect(refusal.message).toContain("steps[2].anchor.command 'splitClip'");
  });
});

describe("a panel anchor", () => {
  it("shows on the visible panel, and as a card that can open it while it is closed", () => {
    expect(resolveAnchor({ panel: "effect" }, "a", ctx)).toMatchObject({ element: null, shown: { shown_on: "card", label: "dock_workspace.panels.effect" }, closedPanel: "effect" });
    const panel = onScreen('<div data-focus-region="effect" data-panel-visible="true"></div>');
    expect(resolveAnchor({ panel: "effect" }, "a", ctx)).toMatchObject({ element: panel, shown: { shown_on: "panel" }, closedPanel: null });
  });

  it("refuses a kind the app does not have, listing every panel", () => {
    expect(resolveAnchor({ panel: "inspector" }, "a", ctx)).toMatchObject({ variant: "UnknownPanel", data: { panel: "inspector", panels: [...PANEL_KINDS] } });
  });
});

describe("a layer or track anchor", () => {
  it("shows on the clip and on the track's header, not on another element sharing the id", () => {
    onScreen(`<div data-track-id="${TRACK}"></div>`);
    const header = onScreen(`<div data-track-header data-track-id="${TRACK}"></div>`);
    onScreen(`<div data-testid="timeline-blade-cut" data-layer-id="${LAYER}"></div>`);
    const clip = onScreen(`<div class="timeline-layer" data-layer-id="${LAYER}"></div>`);
    expect(resolveAnchor({ track_id: TRACK }, "a", ctx)).toMatchObject({ element: header, shown: { shown_on: "track" } });
    expect(resolveAnchor({ layer_id: LAYER }, "a", ctx)).toMatchObject({ element: clip, shown: { shown_on: "layer" } });
  });

  it("shows as its card alone while the clip is not drawn", () => {
    expect(resolveAnchor({ layer_id: LAYER }, "a", ctx)).toMatchObject({ element: null, shown: { shown_on: "card" } });
  });

  it("refuses an id the open project does not hold", () => {
    const other = "0198c2f0-0000-7000-8000-00000000ffff";
    expect(resolveAnchor({ layer_id: other }, "a", ctx)).toMatchObject({ variant: "LayerNotFound", data: { layer: other } });
    expect(resolveAnchor({ track_id: other }, "a", ctx)).toMatchObject({ variant: "TrackNotFound", data: { track: other } });
  });
});

describe("resolving a walkthrough", () => {
  it("resolves every step, or answers the first refusal with its step's place", () => {
    expect(resolveSteps([{ panel: "effect" }, { command: "save" }], ctx)).toHaveLength(2);
    expect(resolveSteps([{ panel: "effect" }, { command: "nope" }], ctx)).toMatchObject({ variant: "UnknownCommand", data: { field: "steps[1].anchor" } });
  });
});

describe("the command catalogue", () => {
  it("gives every command id a label key", () => {
    expect(COMMAND_IDS.filter((id) => commandLabelKey(id) === null)).toEqual([]);
    expect(new Set(COMMAND_IDS).size).toBe(COMMAND_IDS.length);
  });

  it("ranks near ids by the words they share", () => {
    expect(nearestIds("split", COMMAND_IDS)[0]).toBe("splitAtPlayhead");
    expect(nearestIds("zzz", COMMAND_IDS)).toEqual([]);
  });
});
