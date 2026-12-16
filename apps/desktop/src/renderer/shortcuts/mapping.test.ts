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
    ["+", "NumpadAdd", false, "Mod++", "CommandOrControl+Plus"],
    ["+", "Equal", true, "Mod+Shift++", "CommandOrControl+Shift+Plus"],
    ["~", "Backquote", true, "Mod+Shift+Backquote", "CommandOrControl+Shift+`"],
    ["{", "BracketLeft", true, "Mod+Shift+[", "CommandOrControl+Shift+["],
    ["}", "BracketRight", true, "Mod+Shift+]", "CommandOrControl+Shift+]"],
  ] as const)("round trips %s on %s through capture and matching", (key, code, shiftKey, spec, expected) => {
    const e = new KeyboardEvent("keydown", { key, code, ctrlKey: true, shiftKey });
    expect(eventToBinding(e)).toBe(spec);
    expect(matchEvent(parseBinding(spec), e)).toBe(true);
    expect(toElectronAccelerator(spec)).toBe(expected);
  });

  it("reads the backslash key under a Chinese input method", () => {
    const e = new KeyboardEvent("keydown", { key: "、", code: "Backslash" });
    expect(eventToBinding(e)).toBe("\\");
    expect(matchEvent(parseBinding("\\"), e)).toBe(true);
    // A Japanese one types the same character on the comma key.
    const comma = new KeyboardEvent("keydown", { key: "、", code: "Comma" });
    expect(eventToBinding(comma)).toBe("Comma");
    expect(matchEvent(parseBinding("\\"), comma)).toBe(false);
  });

  it("canonicalises legacy punctuation spellings", () => {
    expect(bindingsEqual("Mod+`", "Mod+Backquote")).toBe(true);
    expect(bindingsEqual("Mod++", "Mod+Plus")).toBe(true);
    expect(bindingsEqual("Mod+Shift+~", "Mod+Shift+Backquote")).toBe(true);
    expect(bindingsEqual("Shift+>", "Shift+Period")).toBe(true);
    expect(bindingsEqual("Mod+Shift+{", "Mod+Shift+[")).toBe(true);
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

  it.each([
    ["≈", "KeyX", "Alt+X"],
    ["“", "BracketLeft", "Alt+["],
    ["‘", "BracketRight", "Alt+]"],
    // Another layout has a letter on the bracket key; its character stands.
    ["•", "BracketLeft", "Alt+•"],
  ])("maps Option-generated %s on %s back to its key on macOS", async (key, code, spec) => {
    vi.resetModules();
    vi.doMock("@/platform", () => ({ isMac: true, modKeyHeld: (e: KeyboardEvent) => e.metaKey }));
    try {
      const mac = await import("./match");
      const e = new KeyboardEvent("keydown", { key, code, altKey: true });
      expect(mac.eventToBinding(e)).toBe(spec);
      expect(mac.matchEvent(mac.parseBinding(spec), e)).toBe(true);
    } finally { vi.doUnmock("@/platform"); }
  });
});
