import type { TFunction } from "i18next";
import type { PanelKind } from "../../shared/panelKinds";
import { ACTION_DEFS, type ActionId } from "./defs";

export type ScopeGroupKind = "application" | "panel" | "widget" | "system";
export type ScopeFilterId = "all" | "application" | "widget" | "system" | `panel:${PanelKind}`;

export interface ScopeGroup {
  id: string;
  kind: ScopeGroupKind;
  panels: readonly PanelKind[];
  actions: ActionId[];
}

export interface ScopeFilter {
  id: ScopeFilterId;
  kind: "all" | ScopeGroupKind;
  panel?: PanelKind;
}

const PREFERRED_PANEL_ORDER: readonly PanelKind[] = ["timeline", "preview"];

function panelRank(panel: PanelKind): number {
  const index = PREFERRED_PANEL_ORDER.indexOf(panel);
  return index === -1 ? PREFERRED_PANEL_ORDER.length : index;
}

export function scopeGroupDescriptor(
  id: ActionId,
): { id: string; kind: ScopeGroupKind; panels: readonly PanelKind[] } {
  const def = ACTION_DEFS[id];
  if (def.system) return { id: "system", kind: "system", panels: [] };
  if (def.widget) return { id: "widget", kind: "widget", panels: [] };
  if (def.scope && def.scope.length > 0) {
    const panels = [...def.scope];
    return { id: `panel:${panels.join("+")}`, kind: "panel", panels };
  }
  return { id: "application", kind: "application", panels: [] };
}

function groupRank(group: ScopeGroup): number {
  if (group.kind === "application") return 0;
  if (group.kind === "panel") {
    // Single-panel scopes come first (Timeline, Preview, …); shared multi-panel
    // scopes follow so they sit directly below the panels they span.
    const tier = group.panels.length === 1 ? 10 : 50;
    return tier + panelRank(group.panels[0]!);
  }
  if (group.kind === "widget") return 90;
  return 100;
}

/// Partition an action list into ordered scope groups. Shared multi-panel
/// scopes (e.g. `preview` + `timeline`) stay a distinct group so conflict
/// boundaries remain explicit.
export function groupActionsByScope(ids: readonly ActionId[]): ScopeGroup[] {
  const map = new Map<string, ScopeGroup>();
  for (const id of ids) {
    const desc = scopeGroupDescriptor(id);
    let group = map.get(desc.id);
    if (!group) {
      group = { ...desc, actions: [] };
      map.set(desc.id, group);
    }
    group.actions.push(id);
  }
  return [...map.values()].sort((a, b) => groupRank(a) - groupRank(b));
}

export function deriveScopeFilters(groups: readonly ScopeGroup[]): ScopeFilter[] {
  const filters: ScopeFilter[] = [{ id: "all", kind: "all" }];
  if (groups.some((g) => g.kind === "application")) {
    filters.push({ id: "application", kind: "application" });
  }
  const panels = new Set<PanelKind>();
  for (const g of groups) {
    for (const p of g.panels) panels.add(p);
  }
  const orderedPanels = [...panels].sort((a, b) => panelRank(a) - panelRank(b));
  for (const panel of orderedPanels) {
    filters.push({ id: `panel:${panel}`, kind: "panel", panel });
  }
  if (groups.some((g) => g.kind === "widget")) {
    filters.push({ id: "widget", kind: "widget" });
  }
  if (groups.some((g) => g.kind === "system")) {
    filters.push({ id: "system", kind: "system" });
  }
  return filters;
}

export function groupMatchesScopeFilter(group: ScopeGroup, filter: ScopeFilter): boolean {
  if (filter.kind === "all") return true;
  if (filter.kind === "panel") {
    return group.kind === "panel" && filter.panel !== undefined && group.panels.includes(filter.panel);
  }
  return group.kind === filter.kind;
}

export function scopeGroupLabel(t: TFunction, group: Pick<ScopeGroup, "kind" | "panels">): string {
  if (group.kind === "system") return t("keybindings.system");
  if (group.kind === "widget") return t("keybindings.scope_widgets");
  if (group.kind === "panel") {
    return group.panels.map((panel) => t(`dock_workspace.panels.${panel}`)).join(" / ");
  }
  return t("keybindings.application");
}

export function scopeFilterLabel(t: TFunction, filter: ScopeFilter): string {
  if (filter.kind === "all") return t("keybindings.scope_all");
  if (filter.kind === "system") return t("keybindings.system");
  if (filter.kind === "widget") return t("keybindings.scope_widgets");
  if (filter.kind === "panel" && filter.panel) return t(`dock_workspace.panels.${filter.panel}`);
  return t("keybindings.application");
}
