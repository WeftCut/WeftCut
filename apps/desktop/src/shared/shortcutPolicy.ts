import { chordIdentity, parseChord, toElectronAccelerator } from "./chords";
import { ACTION_DEFS, ACTION_IDS, isConfigurableAction, type ActionId } from "./shortcutDefs";
import type { KeybindingsMap } from "./keybindings";

export type EffectiveBindings = Record<ActionId, string[]>;

export function isSystemChord(chord: string, mac: boolean): boolean {
  const parsed = parseChord(chord, mac);
  return !!toElectronAccelerator(chord) &&
    (parsed.meta || parsed.ctrl || parsed.alt || /^F\d+$/.test(parsed.key));
}

export function scopesOverlap(a: ActionId, b: ActionId): boolean {
  const contexts = (id: ActionId): readonly string[] | undefined => {
    const { widget, scope } = ACTION_DEFS[id];
    return widget ? [widget] : scope;
  };
  const left = contexts(a);
  const right = contexts(b);
  return !left || !right || left.some(panel => right.includes(panel));
}

export function chordOwner(
  effective: EffectiveBindings, chord: string, action: ActionId, mac: boolean,
): ActionId | undefined {
  const key = chordIdentity(chord, mac);
  return ACTION_IDS.find(id => id !== action && scopesOverlap(id, action) &&
    effective[id].some(k => chordIdentity(k, mac) === key));
}

export function resolveBindings(overrides: Partial<EffectiveBindings>): EffectiveBindings {
  const result = {} as EffectiveBindings;
  for (const id of ACTION_IDS) {
    result[id] = isConfigurableAction(id)
      ? (overrides[id] ?? ACTION_DEFS[id].defaultKeys)
      : ACTION_DEFS[id].defaultKeys;
  }
  return result;
}

/// Strict on writes, tolerant on startup. Locked defaults take precedence over
/// overrides, and a user assignment takes precedence over a newly shipped
/// configurable default. Recovery never rewrites the original file.
export function checkedOverrides(value: unknown, mac: boolean, recover = false): KeybindingsMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    if (recover) return {};
    throw new Error("Expected a keybinding map");
  }
  const result: KeybindingsMap = {};
  for (const [id, keys] of Object.entries(value)) {
    if (!Array.isArray(keys) || !keys.every(k => typeof k === "string") ||
        ["__proto__", "constructor", "prototype"].includes(id)) {
      if (recover) continue;
      throw new Error(`Invalid bindings for ${id}`);
    }
    if (Object.hasOwn(ACTION_DEFS, id) && !isConfigurableAction(id as ActionId)) {
      if (recover) continue;
      throw new Error(`Shortcut ${id} is not configurable`);
    }
    result[id] = keys;
  }
  const owners = new Map<string, ActionId[]>();
  const ordered = [
    ...ACTION_IDS.filter(id => !isConfigurableAction(id)),
    ...ACTION_IDS.filter(id => isConfigurableAction(id) && Object.hasOwn(result, id)),
    ...ACTION_IDS.filter(id => isConfigurableAction(id) && !Object.hasOwn(result, id)),
  ];
  for (const id of ordered) {
    const def = ACTION_DEFS[id];
    const keys = isConfigurableAction(id) ? (result[id] ?? def.defaultKeys) : def.defaultKeys;
    const valid = keys.filter(chord => {
      try {
        const key = chordIdentity(chord, mac);
        const previous = owners.get(key) ?? [];
        const conflict = previous.find(other => scopesOverlap(id, other));
        if (conflict) throw new Error(`Shortcut ${chord} conflicts with ${conflict} (${id})`);
        if (def.system && !isSystemChord(chord, mac)) throw new Error(`Invalid system shortcut: ${chord}`);
        previous.push(id);
        owners.set(key, previous);
        return true;
      } catch (error) {
        if (!recover) throw error;
        return false;
      }
    });
    if (isConfigurableAction(id) && valid.length !== keys.length) result[id] = valid;
  }
  return result;
}
