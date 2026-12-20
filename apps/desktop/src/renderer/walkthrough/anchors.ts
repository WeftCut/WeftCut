// A walkthrough step's anchor, turned into what stands for it on screen. The
// names are the product's own (`shared/editorUi.ts`); this file is the one
// place that knows which element draws each, so it is what a different shell
// replaces.
import type { EditorUiRefusal, WalkthroughAnchor, WalkthroughStepShown } from "../../shared/editorUi";
import { PANEL_KINDS, type PanelKind } from "../../shared/panelKinds";
import { KEYLESS_COMMAND_LABELS, type KeylessCommandId } from "../commands/keylessCommands";
import type { ProjectSummary } from "../ipc";
import { ACTION_DEFS, ACTION_IDS, type ActionId } from "../shortcuts/defs";
import { resolveAccelerator } from "../shortcuts/match";
import { PANEL_REGISTRY } from "../workspace/panelRegistry";

/// How many near ids a refusal names.
const NEAREST = 5;

export interface AnchorContext {
  t: (key: string) => string;
  /// The effective bindings, defaults overlaid with the user's.
  bindings: Readonly<Record<ActionId, string[]>>;
  summary: ProjectSummary | null;
}

export interface ResolvedAnchor {
  /// What the mark surrounds and the card points at; null when nothing on
  /// screen stands for the anchor now.
  element: Element | null;
  shown: WalkthroughStepShown;
  /// The panel to offer opening when it is what keeps the anchor off screen.
  closedPanel: PanelKind | null;
}

export const COMMAND_IDS: readonly string[] = [...ACTION_IDS, ...Object.keys(KEYLESS_COMMAND_LABELS)];

function isActionId(id: string): id is ActionId {
  return Object.hasOwn(ACTION_DEFS, id);
}

function isPanelKind(v: string): v is PanelKind {
  return (PANEL_KINDS as readonly string[]).includes(v);
}

export function commandLabelKey(id: string): string | null {
  if (isActionId(id)) return ACTION_DEFS[id].labelKey;
  return Object.hasOwn(KEYLESS_COMMAND_LABELS, id) ? KEYLESS_COMMAND_LABELS[id as KeylessCommandId] : null;
}

/// The first key bound to a command as the app displays it; null when it has
/// none.
export function commandKeys(id: string, bindings: AnchorContext["bindings"]): string | null {
  if (!isActionId(id)) return null;
  const first = bindings[id]?.[0];
  return first ? resolveAccelerator(first) : null;
}

/// The panels whose focus arms a command's key; null when it works anywhere.
export function commandPanels(id: string): readonly PanelKind[] | null {
  return isActionId(id) ? ACTION_DEFS[id].scope ?? null : null;
}

function onScreen(el: Element | null): Element | null {
  return el !== null && el.getClientRects().length > 0 ? el : null;
}

function find(selector: string): Element | null {
  for (const el of document.querySelectorAll(selector)) {
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}

/// A command's own button: its Quick Actions entry.
export function commandButton(id: string): Element | null {
  return onScreen(document.querySelector(`[data-quick-action="${CSS.escape(id)}"]`));
}

export function panelElement(kind: PanelKind): Element | null {
  return find(`[data-focus-region="${kind}"][data-panel-visible="true"]`);
}

function hasLayer(summary: ProjectSummary | null, id: string): boolean {
  if (summary === null) return false;
  return Object.values(summary.compositions).some((c) => c.tracks.some((track) => track.layers.some((l) => l.id === id)));
}

function hasTrack(summary: ProjectSummary | null, id: string): boolean {
  if (summary === null) return false;
  return Object.values(summary.compositions).some((c) => c.tracks.some((track) => track.id === id));
}

/// Lowercase words of a camelCase or kebab-case id.
function words(id: string): string[] {
  return id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/// The known ids sharing the most words with an unknown one, best first.
export function nearestIds(unknown: string, known: readonly string[]): string[] {
  const asked = words(unknown);
  const whole = unknown.toLowerCase();
  return known
    .map((id) => {
      const have = words(id);
      const shared = asked.filter((w) => have.some((h) => h.startsWith(w) || w.startsWith(h))).length;
      return { id, score: shared + (id.toLowerCase().includes(whole) ? 1 : 0) };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, NEAREST)
    .map((r) => r.id);
}

function isRefusal(v: ResolvedAnchor | EditorUiRefusal): v is EditorUiRefusal {
  return "variant" in v;
}

/// What stands for `anchor` now, or why it names nothing this app has. `field`
/// is the anchor's place in the call, for the refusal.
export function resolveAnchor(anchor: WalkthroughAnchor, field: string, ctx: AnchorContext): ResolvedAnchor | EditorUiRefusal {
  if ("command" in anchor) {
    const id = anchor.command;
    const labelKey = commandLabelKey(id);
    if (labelKey === null) {
      const nearest = nearestIds(id, COMMAND_IDS);
      const hint = nearest.length > 0 ? `nearest: ${nearest.join(", ")}; ` : "";
      return {
        variant: "UnknownCommand",
        message: `${field}.command '${id}' is not a command of this app — ${hint}read_project { view: "ui" } lists them`,
        data: { field, command: id, nearest },
      };
    }
    const keys = commandKeys(id, ctx.bindings);
    const named = { label: ctx.t(labelKey), ...(keys === null ? {} : { keys }) };
    const button = commandButton(id);
    if (button !== null) return { element: button, shown: { shown_on: "button", ...named }, closedPanel: null };
    const scope = commandPanels(id);
    const panel = scope?.map(panelElement).find((el) => el !== null) ?? null;
    if (panel !== null) return { element: panel, shown: { shown_on: "panel", ...named }, closedPanel: null };
    return { element: null, shown: { shown_on: "card", ...named }, closedPanel: scope?.[0] ?? null };
  }
  if ("panel" in anchor) {
    const kind = anchor.panel;
    if (!isPanelKind(kind)) {
      return {
        variant: "UnknownPanel",
        message: `${field}.panel '${kind}' is not a panel of this app — the panels are ${PANEL_KINDS.join(", ")}`,
        data: { field, panel: kind, panels: [...PANEL_KINDS] },
      };
    }
    const element = panelElement(kind);
    const label = ctx.t(PANEL_REGISTRY[kind].titleKey);
    return element !== null
      ? { element, shown: { shown_on: "panel", label }, closedPanel: null }
      : { element: null, shown: { shown_on: "card", label }, closedPanel: kind };
  }
  if ("layer_id" in anchor) {
    const id = anchor.layer_id;
    if (!hasLayer(ctx.summary, id)) {
      return { variant: "LayerNotFound", message: `${field}.layer_id ${id} is not a layer of the open project — project://tracks lists them`, data: { field, layer: id } };
    }
    // The clip itself: the blade's cut line and a drag ghost carry the id too.
    const element = find(`.timeline-layer[data-layer-id="${CSS.escape(id)}"]`);
    return { element, shown: { shown_on: element !== null ? "layer" : "card" }, closedPanel: null };
  }
  const id = anchor.track_id;
  if (!hasTrack(ctx.summary, id)) {
    return { variant: "TrackNotFound", message: `${field}.track_id ${id} is not a track of the open project — project://tracks lists them`, data: { field, track: id } };
  }
  const element = find(`[data-track-header][data-track-id="${CSS.escape(id)}"]`);
  return { element, shown: { shown_on: element !== null ? "track" : "card" }, closedPanel: null };
}

/// A step that points at nothing: its card alone.
export const CARD_ONLY: ResolvedAnchor = { element: null, shown: { shown_on: "card" }, closedPanel: null };

/// Every step resolved, or the first refusal: one unknown anchor shows none.
export function resolveSteps(anchors: readonly (WalkthroughAnchor | null)[], ctx: AnchorContext): ResolvedAnchor[] | EditorUiRefusal {
  const out: ResolvedAnchor[] = [];
  for (const [i, anchor] of anchors.entries()) {
    const r = anchor === null ? CARD_ONLY : resolveAnchor(anchor, `steps[${i}].anchor`, ctx);
    if (isRefusal(r)) return r;
    out.push(r);
  }
  return out;
}
