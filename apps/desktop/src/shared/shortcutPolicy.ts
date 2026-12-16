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
  const left = ACTION_DEFS[a].scope;
  const right = ACTION_DEFS[b].scope;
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

/// Locked defaults take precedence over overrides. What else is refused
/// depends on where the map comes from:
/// - `write`: every conflict, and any override of a locked action.
/// - `import`: a malformed file, or one that conflicts with itself. The file
///   replaces the whole configuration, so its keys win over the defaults of
///   actions it does not mention; what it says about locked actions, and keys
///   locked actions hold, are dropped.
/// - `load`: nothing. The user's keys win likewise, whatever cannot apply is
///   dropped, and the original file is not rewritten.
export function checkedOverrides(
  value: unknown, mac: boolean, source: "write" | "import" | "load" = "write",
): KeybindingsMap {
  const recover = source === "load";
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    if (recover) return {};
    throw new Error("Expected a keybinding map");
  }
  const result: KeybindingsMap = {};
  for (const [id, keys] of Object.entries(value)) {
    if (Object.hasOwn(ACTION_DEFS, id) && !isConfigurableAction(id as ActionId)) {
      if (source !== "write") continue;
      throw new Error(`Shortcut ${id} is not configurable`);
    }
    if (!Array.isArray(keys) || !keys.every(k => typeof k === "string") ||
        ["__proto__", "constructor", "prototype"].includes(id)) {
      if (recover) continue;
      throw new Error(`Invalid bindings for ${id}`);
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
    const assigned = Object.hasOwn(result, id);
    const keys = isConfigurableAction(id) ? (result[id] ?? def.defaultKeys) : def.defaultKeys;
    const valid = keys.filter(chord => {
      try {
        const key = chordIdentity(chord, mac);
        const previous = owners.get(key) ?? [];
        const conflict = previous.find(other => scopesOverlap(id, other));
        if (conflict && source === "import" && (!assigned || !isConfigurableAction(conflict))) return false;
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
