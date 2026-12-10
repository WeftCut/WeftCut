import { describe, expect, it } from "vitest";
import { elapsedLabel } from "./elapsed";
import { stopShortcutLabel } from "./labels";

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
});
