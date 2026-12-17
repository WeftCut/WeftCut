import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, PlusIcon, XIcon } from "lucide-react";
import { open as openDialog, save as saveDialog } from "@/bridge/dialog";
import {
  keybindingsApplyPreset,
  keybindingsExport,
  keybindingsImport,
  keybindingsResetAll,
  keybindingsSet,
  type KeybindingsMap,
} from "../ipc";
import {
  ACTION_DEFS,
  ACTION_IDS,
  type ActionId,
} from "../shortcuts/defs";
import {
  deriveScopeFilters,
  groupActionsByScope,
  groupMatchesScopeFilter,
  scopeFilterLabel,
  scopeGroupLabel,
  type ScopeFilterId,
} from "../shortcuts/scopeGroups";
import { isMac } from "../platform";
import { resolveBindings, chordOwner } from "../../shared/shortcutPolicy";
import {
  KEYBINDING_PRESETS,
  KEYBINDING_PRESET_IDS,
  matchingLayout,
  type KeybindingPresetId,
} from "../../shared/keybindingPresets";
import { bindingsEqual } from "../shortcuts/match";
import {
  KeybindingCapture,
  bindingLabel,
} from "./KeybindingCapture";
import { Button } from "@/components/ui/button";
import { AppInput } from "../components/AppInput";
import { AppMenuPositioner } from "../components/PopupPositioner";
import { AppIcon } from "@/components/AppIcon";

interface Props {
  /// Current overrides loaded by App.tsx. Missing entries inherit the
  /// default from `ACTION_DEFS`. An empty array means "explicitly
  /// unbound."
  keybindings: KeybindingsMap;
  /// App.tsx owns the state; this callback hands it back updated maps
  /// after every successful mutation. We avoid full-refetches by
  /// reusing the returned map from the backend's import/export
  /// commands or by mutating locally and posting the result.
  onChanged: (next: KeybindingsMap) => void;
  /// Surface errors back to the parent so the panel's existing error
  /// banner can render them.
  onError: (message: string | null) => void;
}

const SCOPE_GROUPS = groupActionsByScope(ACTION_IDS);
const SCOPE_FILTERS = deriveScopeFilters(SCOPE_GROUPS);

/// True if the action's effective bindings equal its defaults
/// in display order. Used to decide whether the per-row Reset button
/// should be visible.
function isAtDefault(
  effective: Record<ActionId, string[]>,
  id: ActionId,
): boolean {
  const def = ACTION_DEFS[id].defaultKeys;
  const cur = effective[id];
  if (def.length !== cur.length) return false;
  // Equal lengths (guarded above) ⇒ every `def` index is in-bounds for `cur`.
  return def.every((k, i) => bindingsEqual(k, cur[i]!));
}

export function KeybindingPanel({
  keybindings,
  onChanged,
  onError,
}: Props) {
  const { t } = useTranslation();
  const effective = useMemo(() => resolveBindings(keybindings), [keybindings]);
  const layout = useMemo(() => matchingLayout(keybindings, isMac), [keybindings]);
  const [capturing, setCapturing] = useState<ActionId | "search" | null>(null);
  const [query, setQuery] = useState("");
  const [filterKey, setFilterKey] = useState<string | null>(null);
  const [activeScope, setActiveScope] = useState<ScopeFilterId>("all");
  const tabRefs = useRef<Partial<Record<ScopeFilterId, HTMLButtonElement | null>>>({});

  const needle = query.trim().toLowerCase();

  // First filter every group by text query or captured chord so tab counts stay
  // accurate while searching, then apply the selected scope tab.
  const matchedGroups = useMemo(() => {
    return SCOPE_GROUPS.map((group) => {
      const scopeText = scopeGroupLabel(t, group);
      const actions = group.actions.filter((id) => {
        const keys = effective[id];
        if (filterKey) return keys.some((key) => bindingsEqual(key, filterKey));
        if (!needle) return true;
        const def = ACTION_DEFS[id];
        const searchable = [
          t(def.labelKey),
          scopeText,
          ...(def.hintKey ? [t(def.hintKey)] : []),
          ...keys,
          ...keys.map(bindingLabel),
        ];
        return searchable.some((text) => text.toLowerCase().includes(needle));
      });
      return { group, actions };
    });
  }, [effective, filterKey, needle, t]);

  const activeFilter = SCOPE_FILTERS.find((f) => f.id === activeScope) ?? SCOPE_FILTERS[0]!;
  const visibleGroups = matchedGroups.filter(
    ({ group, actions }) => actions.length > 0 && groupMatchesScopeFilter(group, activeFilter),
  );

  const countForFilter = (filter: (typeof SCOPE_FILTERS)[number]): number =>
    matchedGroups.reduce(
      (sum, { group, actions }) => sum + (groupMatchesScopeFilter(group, filter) ? actions.length : 0),
      0,
    );

  const onTabsKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const ids = SCOPE_FILTERS.map((f) => f.id);
    const idx = ids.indexOf(activeScope);
    let next: ScopeFilterId | undefined;
    if (e.key === "ArrowRight") next = ids[(idx + 1) % ids.length];
    else if (e.key === "ArrowLeft") next = ids[(idx - 1 + ids.length) % ids.length];
    else if (e.key === "Home") next = ids[0];
    else if (e.key === "End") next = ids[ids.length - 1];
    if (next) {
      e.preventDefault();
      setActiveScope(next);
      tabRefs.current[next]?.focus();
    }
  };

  async function applyOverride(action: ActionId, keys: string[]) {
    try {
      onError(null);
      await keybindingsSet(action, keys);
      onChanged({ ...keybindings, [action]: keys });
    } catch (e) {
      onError(String(e));
    }
  }

  async function onAddCommitted(action: ActionId, binding: string) {
    setCapturing(null);
    const current = effective[action];
    if (current.some((k) => bindingsEqual(k, binding))) return; // dedupe
    await applyOverride(action, [...current, binding]);
  }

  async function onRemoveChord(action: ActionId, chord: string) {
    const current = effective[action];
    const next = current.filter((k) => !bindingsEqual(k, chord));
    await applyOverride(action, next);
  }

  async function onResetRow(action: ActionId) {
    // Per-row reset blocks if a default would conflict with a
    // currently-bound chord on another action.
    const defaults = ACTION_DEFS[action].defaultKeys;
    for (const d of defaults) {
      const owner = chordOwner(effective, d, action, isMac);
      if (owner) {
        onError(
          t("keybindings.reset_blocked", {
            chord: bindingLabel(d),
            action: t(ACTION_DEFS[owner].labelKey),
          }),
        );
        return;
      }
    }
    await applyOverride(action, defaults);
  }

  /// One click away from losing keys the user chose by hand, so it asks; a
  /// shipped layout can be picked again, so leaving one does not.
  const confirmReplace = () =>
    layout !== null || window.confirm(t("keybindings.replace_confirm"));

  async function onApplyPreset(id: KeybindingPresetId) {
    if (!confirmReplace()) return;
    try {
      onError(null);
      onChanged(await keybindingsApplyPreset(id));
    } catch (e) {
      onError(String(e));
    }
  }

  async function onResetAll() {
    if (!confirmReplace()) return;
    try {
      onError(null);
      await keybindingsResetAll();
      onChanged({});
    } catch (e) {
      onError(String(e));
    }
  }

  async function onExport() {
    try {
      onError(null);
      const dest = await saveDialog({
        title: t("keybindings.export_title"),
        defaultPath: "weftcut-keybindings.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (typeof dest !== "string") return;
      await keybindingsExport(dest);
    } catch (e) {
      onError(String(e));
    }
  }

  async function onImport() {
    try {
      onError(null);
      const src = await openDialog({
        title: t("keybindings.import_title"),
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (typeof src !== "string") return;
      const next = await keybindingsImport(src);
      onChanged(next);
    } catch (e) {
      onError(String(e));
    }
  }

  return (
    <div className="keybindings">
      <div className="keybindings-head">
        <div className="keybindings-top">
          <p className="keybindings-blurb">{t("settings.keybindings_blurb")}</p>
          <div className="keybindings-actions">
            <Menu.Root>
              <Menu.Trigger render={<Button size="xs" />}>
                {t("keybindings.presets")}
                <AppIcon icon={ChevronDown} size="caption" aria-hidden />
              </Menu.Trigger>
              <Menu.Portal>
                <AppMenuPositioner align="start" sideOffset={4} className="app-popup-positioner">
                  <Menu.Popup className="app-menu-list">
                    <Menu.RadioGroup value={layout}>
                      {KEYBINDING_PRESET_IDS.map((id) => (
                        <Menu.RadioItem
                          key={id}
                          value={id}
                          closeOnClick
                          className="app-menu-item"
                          onClick={() => void onApplyPreset(id)}
                        >
                          <span className="app-menu-item-check" aria-hidden="true">
                            <Menu.RadioItemIndicator>
                              <AppIcon icon={Check} size="body" />
                            </Menu.RadioItemIndicator>
                          </span>
                          <span className="app-menu-item-label">{KEYBINDING_PRESETS[id].name}</span>
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.Popup>
                </AppMenuPositioner>
              </Menu.Portal>
            </Menu.Root>
            <Button size="xs" onClick={onImport}>
              {t("keybindings.import")}
            </Button>
            <Button size="xs" onClick={onExport}>
              {t("keybindings.export")}
            </Button>
            <Button size="xs" onClick={onResetAll}>
              {t("keybindings.reset_all")}
            </Button>
          </div>
        </div>

        <div className="keybindings-search-row">
          <AppInput
            type="search"
            clearable
            value={query}
            ariaLabel={t("keybindings.search")}
            placeholder={t("keybindings.search")}
            onValueChange={(value) => {
              if (!query.trim() && value.trim()) setActiveScope("all");
              setQuery(value);
              setFilterKey(null);
            }}
          />
          {capturing === "search" ? (
            <KeybindingCapture
              effective={effective}
              onCancel={() => setCapturing(null)}
              onCommit={(key) => {
                setActiveScope("all");
                setQuery(bindingLabel(key));
                setFilterKey(key);
                setCapturing(null);
              }}
            />
          ) : (
            <Button size="sm" onClick={() => setCapturing("search")}>
              {t("keybindings.find_key")}
            </Button>
          )}
        </div>

        <div
          className="keybindings-scopes"
          role="tablist"
          aria-label={t("keybindings.scope_filter_label")}
          onKeyDown={onTabsKeyDown}
        >
          {SCOPE_FILTERS.map((filter) => {
            const selected = activeScope === filter.id;
            const count = countForFilter(filter);
            return (
              <button
                key={filter.id}
                ref={(el) => {
                  tabRefs.current[filter.id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                data-scope-tab={filter.id}
                className={`keybindings-scope-tab${selected ? " is-active" : ""}${count === 0 ? " is-empty" : ""}`}
                onClick={() => setActiveScope(filter.id)}
              >
                <span>{scopeFilterLabel(t, filter)}</span>
                <span className="keybindings-scope-count">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="keybindings-list" role="tabpanel">
        {visibleGroups.length === 0 ? (
          <p className="keybindings-empty-state">{t("keybindings.empty")}</p>
        ) : (
          visibleGroups.map(({ group, actions }) => (
            <section
              key={group.id}
              className="keybindings-group"
              data-scope-group={group.id}
              aria-label={scopeGroupLabel(t, group)}
            >
              <div className="keybindings-group-header">
                <h4 className="keybindings-group-title">{scopeGroupLabel(t, group)}</h4>
                <span className="keybindings-group-count">{actions.length}</span>
              </div>
              <div className="keybindings-group-rows">
                {actions.map((id) => {
                  const def = ACTION_DEFS[id];
                  const chords = effective[id];
                  const atDefault = isAtDefault(effective, id);
                  return (
                    <div
                      key={id}
                      className="keybindings-row"
                      data-action={id}
                      data-modified={!atDefault || undefined}
                    >
                      <div className="keybindings-info">
                        <div className="keybindings-label">
                          <span>{t(def.labelKey)}</span>
                        </div>
                        {/* The dispatch rule, for the actions whose label can only
                            name one of the two things the key does. */}
                        {def.hintKey && (
                          <div className="keybindings-hint">{t(def.hintKey)}</div>
                        )}
                      </div>
                      <div className="keybindings-chords">
                        {chords.map((chord) => (
                          <span key={chord} className="keybindings-chip">
                            <span className="keybindings-chip-label">
                              {bindingLabel(chord)}
                            </span>
                            <button
                              type="button"
                              className="keybindings-chip-remove"
                              title={t("keybindings.remove_hint")}
                              aria-label={t("keybindings.remove_hint")}
                              onClick={() => onRemoveChord(id, chord)}
                            >
                              <AppIcon icon={XIcon} size="caption" aria-hidden />
                            </button>
                          </span>
                        ))}
                        {capturing === id ? (
                          <KeybindingCapture
                            effective={effective}
                            ownerId={id}
                            onCommit={(binding) => onAddCommitted(id, binding)}
                            onCancel={() => setCapturing(null)}
                          />
                        ) : chords.length === 0 ? (
                          <button
                            type="button"
                            className="keybindings-add is-unbound"
                            onClick={() => setCapturing(id)}
                          >
                            {t("keybindings.add")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="keybindings-add is-compact"
                            title={t("keybindings.add")}
                            aria-label={t("keybindings.add")}
                            onClick={() => setCapturing(id)}
                          >
                            <AppIcon icon={PlusIcon} size="caption" aria-hidden />
                          </button>
                        )}
                        {!atDefault && (
                          <button
                            type="button"
                            className="keybindings-reset"
                            onClick={() => onResetRow(id)}
                          >
                            {t("keybindings.reset")}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
