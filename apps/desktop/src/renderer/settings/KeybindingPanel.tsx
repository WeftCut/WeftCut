import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { XIcon } from "lucide-react";
import { open as openDialog, save as saveDialog } from "@/bridge/dialog";
import {
  keybindingsExport,
  keybindingsImport,
  keybindingsResetAll,
  keybindingsSet,
  type KeybindingsMap,
} from "../ipc";
import { ACTION_DEFS, ACTION_IDS, type ActionId } from "../shortcuts/defs";
import { isMac } from "../platform";
import { resolveBindings, chordOwner } from "../../shared/shortcutPolicy";
import { bindingsEqual } from "../shortcuts/match";
import {
  KeybindingCapture,
  bindingLabel,
} from "./KeybindingCapture";
import { Button } from "@/components/ui/button";
import { AppInput } from "../components/AppInput";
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
  const [capturing, setCapturing] = useState<ActionId | "search" | null>(null);
  const [query, setQuery] = useState("");
  const [filterKey, setFilterKey] = useState<string | null>(null);
  const scope = (id: ActionId) => {
    const def = ACTION_DEFS[id];
    if (def.system) return t("keybindings.system");
    if (def.widget) return t(`keybindings.${def.widget}`);
    return def.scope?.map(panel => t(`dock_workspace.panels.${panel}`)).join(" / ") ?? t("keybindings.application");
  };
  const needle = query.trim().toLowerCase();
  const visible = ACTION_IDS.filter(id => {
    const keys = effective[id];
    if (filterKey) return keys.some(key => bindingsEqual(key, filterKey));
    return !needle || [t(ACTION_DEFS[id].labelKey), scope(id), ...keys, ...keys.map(bindingLabel)]
      .some(text => text.toLowerCase().includes(needle));
  });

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

  async function onResetAll() {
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
      <div className="keybindings-toolbar">
        <AppInput
          type="search"
          clearable
          value={query}
          ariaLabel={t("keybindings.search")}
          placeholder={t("keybindings.search")}
          onValueChange={value => { setQuery(value); setFilterKey(null); }}
        />
        {capturing === "search" ? (
          <KeybindingCapture
            effective={effective}
            onCancel={() => setCapturing(null)}
            onCommit={key => { setQuery(bindingLabel(key)); setFilterKey(key); setCapturing(null); }}
          />
        ) : (
          <Button size="sm" onClick={() => setCapturing("search")}>{t("keybindings.find_key")}</Button>
        )}
      </div>
      <div className="keybindings-toolbar">
        <Button size="sm" onClick={onResetAll}>
          {t("keybindings.reset_all")}
        </Button>
        <Button size="sm" onClick={onExport}>
          {t("keybindings.export")}
        </Button>
        <Button size="sm" onClick={onImport}>
          {t("keybindings.import")}
        </Button>
      </div>
      {visible.length === 0 && <p className="settings-blurb">{t("keybindings.empty")}</p>}
      <table className="keybindings-table">
        <tbody>
          {visible.map((id) => {
            const def = ACTION_DEFS[id];
            const chords = effective[id];
            const atDefault = isAtDefault(effective, id);
            return (
              <tr key={id} className="keybindings-row" data-action={id}>
                <td className="keybindings-label">
                  {t(def.labelKey)}
                  {/* The dispatch rule, for the actions whose label can only
                      name one of the two things the key does. */}
                  {def.hintKey && (
                    <div className="keybindings-hint">{t(def.hintKey)}</div>
                  )}
                </td>
                <td className="keybindings-scope">{scope(id)}</td>
                <td className="keybindings-chords">
                  {chords.length === 0 && (
                    <span className="keybindings-empty">
                      {t("keybindings.no_binding")}
                    </span>
                  )}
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
                  ) : (
                    <button
                      type="button"
                      className="keybindings-add"
                      onClick={() => setCapturing(id)}
                    >
                      {t("keybindings.add")}
                    </button>
                  )}
                </td>
                <td className="keybindings-row-actions">
                  {!atDefault && (
                    <button
                      type="button"
                      className="keybindings-reset"
                      onClick={() => onResetRow(id)}
                    >
                      {t("keybindings.reset")}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
