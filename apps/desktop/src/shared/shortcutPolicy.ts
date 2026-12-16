import { chordIdentity, parseChord, toElectronAccelerator } from "./chords";
import { ACTION_DEFS, ACTION_IDS, type ActionId } from "./shortcutDefs";
import type { KeybindingsMap } from "./keybindings";

export type EffectiveBindings = Record<ActionId, string[]>;

export function isSystemChord(chord: string, mac: boolean): boolean {
  const parsed = parseChord(chord, mac);
  return !!toElectronAccelerator(chord) &&
    (parsed.meta || parsed.ctrl || parsed.alt || /^F\d+$/.test(parsed.key));
}

export function scopesOverlap(a: ActionId, b: ActionId): boolean {
  if (ACTION_DEFS[a].yieldsTo === b || ACTION_DEFS[b].yieldsTo === a) return false;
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
    result[id] = overrides[id] ?? ACTION_DEFS[id].defaultKeys;
  }
  return result;
}

/// What is refused depends on where the map comes from:
/// - `write`: every conflict.
/// - `import`: a malformed file, or one that conflicts with itself. The file
///   replaces the whole configuration, so its keys win over the defaults of
///   actions it does not mention.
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
    if (!Array.isArray(keys) || !keys.every(k => typeof k === "string") ||
        ["__proto__", "constructor", "prototype"].includes(id)) {
      if (recover) continue;
      throw new Error(`Invalid bindings for ${id}`);
    }
    result[id] = keys;
  }
  const owners = new Map<string, ActionId[]>();
  const ordered = [
    ...ACTION_IDS.filter(id => Object.hasOwn(result, id)),
    ...ACTION_IDS.filter(id => !Object.hasOwn(result, id)),
  ];
  for (const id of ordered) {
    const def = ACTION_DEFS[id];
    const assigned = Object.hasOwn(result, id);
    const keys = result[id] ?? def.defaultKeys;
    const valid = keys.filter(chord => {
      try {
        const key = chordIdentity(chord, mac);
        const previous = owners.get(key) ?? [];
        const conflict = previous.find(other => scopesOverlap(id, other));
        if (conflict && source === "import" && !assigned) return false;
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
    if (valid.length !== keys.length) result[id] = valid;
  }
  return result;
}
