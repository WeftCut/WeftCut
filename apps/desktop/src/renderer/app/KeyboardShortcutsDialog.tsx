import { useEffect, useEffectEvent, useMemo, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { Button } from "@/components/ui/button";
import { isMac } from "../platform";
import { ACTION_DEFS, type ActionId } from "../shortcuts/defs";
import { useAllEffectiveBindings } from "../shortcuts/bindings-context";
import { isCompositionKey, resolveAccelerator } from "../shortcuts/match";
import {
  collectBoundEntries,
  createKeyboardLookup,
  EMPTY_MODS,
  hasAnyModifier,
  modsEqual,
  modsFromEvent,
  resolveEventKeycap,
  type BoundEntry,
  type KeycapSpec,
  type ModifierKey,
  type ModifierState,
} from "../shortcuts/keyboardLayout";
import {
  groupActionsByScope,
  scopeGroupLabel,
  type ScopeGroup,
} from "../shortcuts/scopeGroups";
import { requestSettings } from "../settings/settingsRequest";

interface Props {
  onClose: () => void;
}

interface KeyLock {
  keycapId: string;
  mods: ModifierState;
}

interface ModifierPill {
  key: ModifierKey;
  label: string;
}

const MODIFIER_PILLS_WIN: readonly ModifierPill[] = [
  { key: "ctrl", label: "Ctrl" },
  { key: "shift", label: "Shift" },
  { key: "alt", label: "Alt" },
];

const MODIFIER_PILLS_MAC: readonly ModifierPill[] = [
  { key: "meta", label: "⌘" },
  { key: "ctrl", label: "⌃" },
  { key: "alt", label: "⌥" },
  { key: "shift", label: "⇧" },
];

function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.isContentEditable
  );
}

function modifierForKey(key: string): ModifierKey | null {
  if (key === "Control") return "ctrl";
  if (key === "Meta") return "meta";
  if (key === "Shift") return "shift";
  if (key === "Alt") return "alt";
  return null;
}

function formatKeyCombo(mods: ModifierState, keyLabel: string, mac: boolean): string {
  const parts: string[] = [];
  if (mac) {
    if (mods.ctrl) parts.push("⌃");
    if (mods.alt) parts.push("⌥");
    if (mods.shift) parts.push("⇧");
    if (mods.meta) parts.push("⌘");
    parts.push(keyLabel);
    return parts.join("");
  }
  if (mods.ctrl) parts.push("Ctrl");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  if (mods.meta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

function groupEntriesByScope(entries: readonly BoundEntry[]): Array<{
  group: ScopeGroup;
  items: Array<{ actionId: ActionId; chords: string[] }>;
}> {
  const byAction = new Map<ActionId, string[]>();
  const actionIds: ActionId[] = [];
  for (const entry of entries) {
    let chords = byAction.get(entry.actionId);
    if (!chords) {
      chords = [];
      byAction.set(entry.actionId, chords);
      actionIds.push(entry.actionId);
    }
    if (!chords.includes(entry.chord)) chords.push(entry.chord);
  }
  return groupActionsByScope(actionIds).map((group) => ({
    group,
    items: group.actions.map((actionId) => ({
      actionId,
      chords: byAction.get(actionId) ?? [],
    })),
  }));
}

export function KeyboardShortcutsDialog({ onClose }: Props) {
  const { t } = useTranslation();
  const effective = useAllEffectiveBindings();
  const lookup = useMemo(() => createKeyboardLookup(isMac), []);
  const entries = useMemo(
    () => collectBoundEntries(effective, isMac, lookup),
    [effective, lookup],
  );

  const [pinnedMods, setPinnedMods] = useState<ModifierState>(EMPTY_MODS);
  const [heldMods, setHeldMods] = useState<ModifierState>(EMPTY_MODS);
  const [keyLock, setKeyLock] = useState<KeyLock | null>(null);
  const [pressedKeycapId, setPressedKeycapId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const sheetRef = useRef<HTMLDivElement>(null);

  // Physical held modifiers take live precedence for peeking at layers;
  // otherwise an inspected key keeps its own modifiers until cleared or replaced.
  const displayMods: ModifierState = hasAnyModifier(heldMods)
    ? heldMods
    : (keyLock?.mods ?? pinnedMods);

  const needle = query.trim().toLowerCase();

  const searchEntries = useMemo(() => {
    if (!needle) return null;
    return entries.filter((entry) => {
      const def = ACTION_DEFS[entry.actionId];
      const scope = scopeGroupLabel(t, {
        kind: def.system ? "system" : def.scope?.length ? "panel" : "application",
        panels: def.scope ?? [],
      });
      return [
        t(def.labelKey),
        scope,
        ...(def.hintKey ? [t(def.hintKey)] : []),
        entry.chord,
        resolveAccelerator(entry.chord),
      ].some((text) => text.toLowerCase().includes(needle));
    });
  }, [entries, needle, t]);

  const searchMatchKeys = useMemo(() => {
    const set = new Set<string>();
    if (!searchEntries) return set;
    for (const entry of searchEntries) {
      if (entry.keycapId) set.add(entry.keycapId);
    }
    return set;
  }, [searchEntries]);

  // Bound entries in the active modifier layer, indexed by keycap id for O(1) rendering.
  const layerEntriesByKey = useMemo(() => {
    const map = new Map<string, BoundEntry[]>();
    for (const entry of entries) {
      if (!entry.keycapId || !modsEqual(entry.parsed, displayMods)) continue;
      const list = map.get(entry.keycapId) ?? [];
      list.push(entry);
      map.set(entry.keycapId, list);
    }
    return map;
  }, [entries, displayMods]);

  const layerEntries = useMemo(
    () => entries.filter((entry) => modsEqual(entry.parsed, displayMods)),
    [entries, displayMods],
  );

  const exactKeyEntries = useMemo(() => {
    if (!keyLock) return [];
    return entries.filter(
      (entry) => entry.keycapId === keyLock.keycapId && modsEqual(entry.parsed, keyLock.mods),
    );
  }, [entries, keyLock]);

  const otherKeyEntries = useMemo(() => {
    if (!keyLock) return [];
    return entries.filter(
      (entry) => entry.keycapId === keyLock.keycapId && !modsEqual(entry.parsed, keyLock.mods),
    );
  }, [entries, keyLock]);

  const clearActiveFilter = useEffectEvent((): boolean => {
    if (!keyLock && !hasAnyModifier(pinnedMods) && query.trim() === "") {
      return false;
    }
    setKeyLock(null);
    setPinnedMods(EMPTY_MODS);
    setQuery("");
    return true;
  });

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (isCompositionKey(e)) return;
      if (e.key === "Escape") {
        // First Escape clears any active filter; a second Escape falls through
        // to Base UI's dialog handler to close the sheet.
        if (clearActiveFilter()) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
      if (isTextTarget(e.target)) return;

      const mod = modifierForKey(e.key);
      if (mod) {
        setHeldMods(modsFromEvent(e));
        return;
      }

      const cap = resolveEventKeycap(lookup, e);
      if (!cap || cap.modifier) return;

      e.preventDefault();
      e.stopPropagation();
      const mods = modsFromEvent(e);
      setHeldMods(mods);
      setPressedKeycapId(cap.id);
      setPinnedMods(EMPTY_MODS);
      setQuery("");
      setKeyLock({ keycapId: cap.id, mods });
    }

    function onKeyUp(e: KeyboardEvent) {
      if (isTextTarget(e.target)) return;
      setHeldMods(modsFromEvent(e));
      const cap = resolveEventKeycap(lookup, e);
      if (cap) {
        setPressedKeycapId((prev) => (prev === cap.id ? null : prev));
      }
    }

    function onBlur() {
      setHeldMods(EMPTY_MODS);
      setPressedKeycapId(null);
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [lookup]);

  function toggleModifier(mod: ModifierKey) {
    setKeyLock(null);
    setPinnedMods((prev) => ({ ...prev, [mod]: !prev[mod] }));
  }

  function clearModifiers() {
    setKeyLock(null);
    setPinnedMods(EMPTY_MODS);
  }

  function onKeycapClick(cap: KeycapSpec) {
    if (cap.modifier) {
      toggleModifier(cap.modifier);
      return;
    }
    setQuery("");
    setKeyLock((prev) => {
      if (prev && prev.keycapId === cap.id && modsEqual(prev.mods, displayMods)) {
        return null;
      }
      return { keycapId: cap.id, mods: { ...displayMods } };
    });
  }

  // The sheet itself holds the focus, never a key or a modifier button: every key
  // pressed here is looked up on the map, and the first one after a click would
  // turn on the focus ring of the button that was clicked.
  function keepFocusOnSheet(e: MouseEvent<HTMLDivElement>) {
    const button = (e.target as HTMLElement).closest("button");
    if (!button || button.closest(".shortcuts-sheet-search")) return;
    e.preventDefault();
    sheetRef.current?.focus();
  }

  function openCustomize() {
    onClose();
    requestSettings("keyboard");
  }

  const modPills = isMac ? MODIFIER_PILLS_MAC : MODIFIER_PILLS_WIN;
  const noModActive = !hasAnyModifier(displayMods);

  function renderKeycap(cap: KeycapSpec) {
    if (cap.spacer) {
      return (
        <span
          key={cap.id}
          className="kbd-map-spacer"
          style={{ gridColumn: `span ${cap.span}` }}
          aria-hidden
        />
      );
    }
    if (cap.inert) {
      return (
        <span
          key={cap.id}
          className="kbd-map-key is-inert"
          style={{ gridColumn: `span ${cap.span}` }}
          aria-hidden
        >
          <span className="kbd-map-legend">{cap.label}</span>
        </span>
      );
    }
    if (cap.modifier) {
      const active = displayMods[cap.modifier];
      const physicallyHeld = heldMods[cap.modifier];
      return (
        <button
          key={cap.id}
          type="button"
          tabIndex={-1}
          className={`kbd-map-key is-modifier${active ? " is-active" : ""}${physicallyHeld ? " is-pressed" : ""}`}
          style={{ gridColumn: `span ${cap.span}` }}
          aria-pressed={active}
          data-kbd-mod={cap.modifier}
          onClick={() => onKeycapClick(cap)}
        >
          <span className="kbd-map-legend">{cap.label}</span>
        </button>
      );
    }

    const bound = layerEntriesByKey.get(cap.id) ?? [];
    const selected = keyLock?.keycapId === cap.id;
    const pressed = pressedKeycapId === cap.id;
    const searchMatch = searchMatchKeys.has(cap.id);
    const uniqueLabels = [...new Set(bound.map((b) => t(ACTION_DEFS[b.actionId].labelKey)))];
    const tooltip = uniqueLabels.length > 0 ? uniqueLabels.join(" · ") : undefined;

    return (
      <button
        key={cap.id}
        type="button"
        tabIndex={-1}
        className={
          `kbd-map-key${bound.length > 0 ? " is-bound" : ""}` +
          `${selected ? " is-selected" : ""}` +
          `${pressed ? " is-pressed" : ""}` +
          `${searchMatch ? " is-search-match" : ""}`
        }
        style={{ gridColumn: `span ${cap.span}` }}
        aria-pressed={selected}
        data-kbd-key={cap.id}
        title={tooltip}
        onClick={() => onKeycapClick(cap)}
      >
        {cap.subLabel && <span className="kbd-map-sub">{cap.subLabel}</span>}
        <span className="kbd-map-legend">{cap.label}</span>
        {bound.length > 0 && (
          <span
            className={`kbd-map-dot${uniqueLabels.length > 1 ? " is-multi" : ""}`}
            aria-hidden
          />
        )}
      </button>
    );
  }

  function renderGroupedList(list: readonly BoundEntry[]) {
    const grouped = groupEntriesByScope(list);
    return (
      <div className="shortcuts-sheet-groups">
        {grouped.map(({ group, items }) => (
          <section
            key={group.id}
            className="shortcuts-sheet-group"
            data-sheet-group={group.id}
          >
            <h4 className="shortcuts-sheet-group-title">{scopeGroupLabel(t, group)}</h4>
            <div className="shortcuts-sheet-grid">
              {items.map(({ actionId, chords }) => (
                <div
                  key={actionId}
                  className="shortcuts-sheet-item"
                  data-sheet-action={actionId}
                >
                  <span className="shortcuts-sheet-item-label">
                    {t(ACTION_DEFS[actionId].labelKey)}
                  </span>
                  <span className="shortcuts-sheet-item-chords">
                    {chords.map((chord) => (
                      <kbd key={chord} className="shortcuts-sheet-kbd">
                        {resolveAccelerator(chord)}
                      </kbd>
                    ))}
                  </span>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    );
  }

  const selectedCap = keyLock ? lookup.byKeycapId.get(keyLock.keycapId) : null;
  const selectedComboLabel =
    keyLock && selectedCap ? formatKeyCombo(keyLock.mods, selectedCap.label, isMac) : null;

  return (
    <AppDialog
      title={t("shortcuts_sheet.title")}
      onClose={onClose}
      panelClassName="settings-panel shortcuts-sheet-panel"
      initialFocus={sheetRef}
      headerExtra={
        <Button size="xs" onClick={openCustomize}>
          {t("shortcuts_sheet.customize")}
        </Button>
      }
    >
      <div
        ref={sheetRef}
        tabIndex={-1}
        className="shortcuts-sheet-body"
        onMouseDown={keepFocusOnSheet}
      >
        <div className="shortcuts-sheet-controls">
          <div
            className="shortcuts-sheet-mods"
            role="group"
            aria-label={t("shortcuts_sheet.modifiers_label")}
          >
            <button
              type="button"
              tabIndex={-1}
              className={`keybindings-scope-tab${noModActive ? " is-active" : ""}`}
              aria-pressed={noModActive}
              onClick={clearModifiers}
            >
              {t("shortcuts_sheet.no_modifier")}
            </button>
            {modPills.map((pill) => {
              const active = displayMods[pill.key];
              return (
                <button
                  key={pill.key}
                  type="button"
                  tabIndex={-1}
                  className={`keybindings-scope-tab${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  data-mod-pill={pill.key}
                  onClick={() => toggleModifier(pill.key)}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
          <div className="shortcuts-sheet-search">
            <AppInput
              type="search"
              clearable
              value={query}
              ariaLabel={t("shortcuts_sheet.search")}
              placeholder={t("shortcuts_sheet.search")}
              onValueChange={(value) => {
                setQuery(value);
                if (value.trim()) setKeyLock(null);
              }}
            />
          </div>
        </div>

        <div className="kbd-map" aria-label={t("shortcuts_sheet.keyboard_label")}>
          <div className="kbd-map-main">
            {lookup.mainRows.map((row, rowIndex) => (
              <div
                key={rowIndex}
                className={`kbd-map-row${rowIndex === 0 ? " is-fn" : ""}`}
              >
                {row.map(renderKeycap)}
              </div>
            ))}
          </div>
          <div className="kbd-map-nav">
            {lookup.navRows.map((row, rowIndex) => (
              <div
                key={rowIndex}
                className={`kbd-map-row is-nav${rowIndex === 0 ? " is-fn" : ""}`}
              >
                {row.map(renderKeycap)}
              </div>
            ))}
          </div>
        </div>

        <div className="shortcuts-sheet-meta">
          <span className="shortcuts-sheet-hint">
            {selectedComboLabel
              ? t("shortcuts_sheet.selected_key", { key: selectedComboLabel })
              : t("shortcuts_sheet.press_hint")}
          </span>
          <div className="shortcuts-sheet-meta-right">
            {keyLock && (
              <button
                type="button"
                className="keybindings-reset"
                onClick={() => setKeyLock(null)}
              >
                {t("shortcuts_sheet.clear_selection")}
              </button>
            )}
            <span className="shortcuts-sheet-legend">
              <span className="shortcuts-sheet-legend-dot is-bound" aria-hidden />
              {t("shortcuts_sheet.legend_bound")}
            </span>
          </div>
        </div>

        <div className="shortcuts-sheet-list">
          {searchEntries ? (
            searchEntries.length > 0 ? (
              renderGroupedList(searchEntries)
            ) : (
              <p className="keybindings-empty-state">{t("keybindings.empty")}</p>
            )
          ) : keyLock ? (
            <>
              {exactKeyEntries.length > 0 ? (
                renderGroupedList(exactKeyEntries)
              ) : (
                <p className="shortcuts-sheet-unbound">
                  {t("shortcuts_sheet.unbound_combo")}
                </p>
              )}
              {otherKeyEntries.length > 0 && (
                <div className="shortcuts-sheet-other">
                  <div className="shortcuts-sheet-other-heading">
                    {t("shortcuts_sheet.other_combos")}
                  </div>
                  {renderGroupedList(otherKeyEntries)}
                </div>
              )}
            </>
          ) : layerEntries.length > 0 ? (
            renderGroupedList(layerEntries)
          ) : (
            <p className="keybindings-empty-state">
              {t("shortcuts_sheet.empty_layer")}
            </p>
          )}
        </div>
      </div>
    </AppDialog>
  );
}
