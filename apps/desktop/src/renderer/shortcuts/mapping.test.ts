// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { chordIdentity, toElectronAccelerator } from "../../shared/chords";
import { checkedOverrides } from "../../shared/shortcutPolicy";
import { bindingsEqual, eventToBinding, matchEvent, parseBinding, resolveAccelerator } from "./match";

describe("shared shortcut notation", () => {
  it.each([true, false])("resolves modifier aliases per platform (Mac %s)", mac => {
    expect(chordIdentity("Mod+S", mac)).toBe(chordIdentity(mac ? "Command+S" : "Control+S", mac));
    expect(() => checkedOverrides({ undo: [mac ? "Cmd+S" : "Ctrl+S"] }, mac)).toThrow();
    expect(() => checkedOverrides({}, mac)).not.toThrow();
  });

  it.each([
    ["+", "NumpadAdd", false, "Mod++"],
    ["+", "Equal", true, "Mod+Shift++"],
    ["~", "Backquote", true, "Mod+Shift+Backquote"],
  ] as const)("round trips %s on %s through capture and matching", (key, code, shiftKey, spec) => {
    const e = new KeyboardEvent("keydown", { key, code, ctrlKey: true, shiftKey });
    expect(eventToBinding(e)).toBe(spec);
    expect(matchEvent(parseBinding(spec), e)).toBe(true);
    expect(toElectronAccelerator(spec)).toContain(key === "+" ? "Plus" : "`");
  });

  it("canonicalises legacy punctuation spellings", () => {
    expect(bindingsEqual("Mod+`", "Mod+Backquote")).toBe(true);
    expect(bindingsEqual("Mod++", "Mod+Plus")).toBe(true);
    expect(bindingsEqual("Mod+Shift+~", "Mod+Shift+Backquote")).toBe(true);
    expect(bindingsEqual("Shift+>", "Shift+Period")).toBe(true);
    expect(toElectronAccelerator("Cmd+F3", false)).toBe("Super+F3");
    expect(resolveAccelerator("Mod++", true)).toBe("⌘+");
    expect(resolveAccelerator("Mod+Shift++", false)).toBe("Ctrl+Shift++");
  });

  it("treats both macOS Command+Shift+Equal spellings as the same zoom shortcut", async () => {
    vi.resetModules();
    vi.doMock("@/platform", () => ({ isMac: true, modKeyHeld: (e: KeyboardEvent) => e.metaKey }));
    try {
      const mac = await import("./match");
      for (const key of ["=", "+"]) {
        const e = new KeyboardEvent("keydown", { key, code: "Equal", metaKey: true, shiftKey: true });
        expect(mac.eventToBinding(e)).toBe("Mod+Shift++");
        expect(mac.matchEvent(mac.parseBinding("Mod+Shift++"), e)).toBe(true);
        expect(mac.matchEvent(mac.parseBinding("Cmd+Shift+="), e)).toBe(true);
        expect(mac.matchEvent(mac.parseBinding("Mod+="), e)).toBe(false);
      }
      expect(mac.bindingsEqual("Cmd+Shift+=", "Mod+Shift++")).toBe(true);
      expect(mac.bindingsEqual("Ctrl+Shift+=", "Ctrl+Shift++")).toBe(false);
      expect(() => checkedOverrides({ save: ["Cmd+Shift+="] }, true)).toThrow(/zoomTimelineIn/);
    } finally { vi.doUnmock("@/platform"); }
  });

  it("maps Option-generated symbols back to letter keys on macOS", async () => {
    vi.resetModules();
    vi.doMock("@/platform", () => ({ isMac: true, modKeyHeld: (e: KeyboardEvent) => e.metaKey }));
    try {
      const mac = await import("./match");
      const e = new KeyboardEvent("keydown", { key: "≈", code: "KeyX", altKey: true });
      expect(mac.eventToBinding(e)).toBe("Alt+X");
      expect(mac.matchEvent(mac.parseBinding("Alt+X"), e)).toBe(true);
    } finally { vi.doUnmock("@/platform"); }
  });
});
