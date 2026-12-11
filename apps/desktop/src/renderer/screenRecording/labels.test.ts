import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { elapsedLabel } from "./elapsed";
import { sourceLabel, stopShortcutLabel } from "./labels";

describe("recording labels", () => {
  it("prints the stop shortcut with each platform's own key names", () => {
    expect(stopShortcutLabel("CommandOrControl+Alt+Shift+R", false)).toBe("Ctrl+Alt+Shift+R");
    // macOS prints modifiers in its own order, whatever order the accelerator names them in.
    expect(stopShortcutLabel("CommandOrControl+Alt+Shift+R", true)).toBe("⌥⇧⌘R");
    expect(stopShortcutLabel("Shift+CommandOrControl+F9", true)).toBe("⇧⌘F9");
  });
  it("counts whole seconds and adds hours only once there is one", () => {
    expect(elapsedLabel(0)).toBe("0:00");
    expect(elapsedLabel(7_999)).toBe("0:07");
    expect(elapsedLabel(754_000)).toBe("12:34");
    expect(elapsedLabel(3_723_000)).toBe("1:02:03");
    expect(elapsedLabel(-5)).toBe("0:00");
  });
  it("names a display by its monitor number, never the capturer's name, and a window by its title", () => {
    const t = ((key: string, args?: { number?: number }) =>
      key === "screen_recording.display_monitor" ? `Monitor ${args!.number}` : key) as unknown as TFunction;
    expect(sourceLabel({ id: "screen:1:0", kind: "display", name: "Entire screen", monitor: 2 }, t)).toBe("Monitor 2");
    expect(sourceLabel({ id: "screen:-1", kind: "display", name: "Entire screen", allMonitors: true }, t))
      .toBe("screen_recording.display_all_monitors");
    expect(sourceLabel({ id: "window:7:0", kind: "window", name: "Notes" }, t)).toBe("Notes");
    // A display with nothing to number it by keeps what the capturer called it.
    expect(sourceLabel({ id: "screen:3:0", kind: "display", name: "Screen 3" }, t)).toBe("Screen 3");
  });
});
