// The other editors' key layouts WeftCut ships. Each is an ordinary keybinding
// file, so applying one is an import: it replaces the whole configuration, and
// an action the file leaves out keeps WeftCut's key.
//
// A preset maps an action only onto a key that does the SAME edit in that
// editor. The nudges stay out for that reason: there the nudge keys move the
// clip, here they move keyframes or the sound inside the clip, and a borrowed
// key would shift audio out of sync for a user who expects the clip to move.

import finalCut from "./keybinding-presets/final-cut.json";
import premiere from "./keybinding-presets/premiere.json";
import resolve from "./keybinding-presets/resolve.json";
import type { KeybindingsMap } from "./keybindings";
import { chordIdentity } from "./chords";
import { resolveBindings } from "./shortcutPolicy";
import { ACTION_IDS } from "./shortcutDefs";

export const KEYBINDING_PRESET_IDS = ["premiere", "resolve", "final-cut"] as const;
export type KeybindingPresetId = (typeof KEYBINDING_PRESET_IDS)[number];

export const KEYBINDING_PRESETS: Record<
  KeybindingPresetId, { name: string; file: { overrides: KeybindingsMap } }
> = {
  premiere: { name: "Premiere Pro", file: premiere },
  resolve: { name: "DaVinci Resolve", file: resolve },
  "final-cut": { name: "Final Cut Pro", file: finalCut },
};

/// Which shipped layout these overrides amount to, or null once the user has
/// changed a key. Compared by effective keys, because a row put back by hand
/// stays in the overrides map.
export function matchingLayout(
  overrides: KeybindingsMap, mac: boolean,
): KeybindingPresetId | "default" | null {
  const keysOf = (map: KeybindingsMap) => {
    const effective = resolveBindings(map);
    return ACTION_IDS.map(id => effective[id].map(key => chordIdentity(key, mac)).sort().join(" ")).join("\n");
  };
  const current = keysOf(overrides);
  if (current === keysOf({})) return "default";
  return KEYBINDING_PRESET_IDS.find(id => keysOf(KEYBINDING_PRESETS[id].file.overrides) === current) ?? null;
}
