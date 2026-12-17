import { describe, expect, it } from "vitest";
import { KEYBINDING_PRESETS, KEYBINDING_PRESET_IDS, matchingLayout } from "./keybindingPresets";
import { ACTION_IDS } from "./shortcutDefs";
import { checkedOverrides } from "./shortcutPolicy";

const cases = KEYBINDING_PRESET_IDS.flatMap(id => [true, false].map(mac => ({ id, mac })));

describe("keybinding presets", () => {
  it.each(cases)("$id imports unchanged (Mac $mac)", ({ id, mac }) => {
    const { overrides } = KEYBINDING_PRESETS[id].file;
    expect(ACTION_IDS).toEqual(expect.arrayContaining(Object.keys(overrides)));
    // The import adds an entry for every unmentioned action that loses a key,
    // so equality means the preset takes no key from an action silently.
    expect(checkedOverrides(overrides, mac, "import")).toEqual(overrides);
  });

  it.each(cases)("$id is recognised until a key changes (Mac $mac)", ({ id, mac }) => {
    const { overrides } = KEYBINDING_PRESETS[id].file;
    expect(matchingLayout(overrides, mac)).toBe(id);
    expect(matchingLayout({ ...overrides, undo: ["F3"] }, mac)).toBeNull();
  });

  it("recognises the defaults, also when a row was put back by hand", () => {
    expect(matchingLayout({}, false)).toBe("default");
    expect(matchingLayout({ undo: ["Mod+Z"] }, false)).toBe("default");
  });
});
