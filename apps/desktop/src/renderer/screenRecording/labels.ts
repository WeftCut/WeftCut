import type { TFunction } from "i18next";
import type { ScreenRecordingSource } from "../../shared/screenRecording";
import { isMac, rendererOS } from "../platform";

/**
 * Whether the floating control exists on this system. Main decides (it has no
 * way to keep the window out of a Linux recording); this only hides the
 * setting that would do nothing there.
 */
export const floatControlAvailable: boolean = rendererOS !== "linux";

const MAC_KEYS: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", CommandOrControl: "⌘", Command: "⌘" };
/** The order macOS prints modifiers in. */
const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];

/** An Electron accelerator such as `CommandOrControl+Alt+R` as the keys this platform prints. */
export function stopShortcutLabel(accelerator: string, mac: boolean = isMac): string {
  const parts = accelerator.split("+");
  if (!mac) return parts.map((part) => (part === "CommandOrControl" ? "Ctrl" : part)).join("+");
  const key = parts.filter((part) => !(part in MAC_KEYS)).join("");
  const modifiers = parts.filter((part) => part in MAC_KEYS).map((part) => MAC_KEYS[part]!);
  return MAC_ORDER.filter((symbol) => modifiers.includes(symbol)).join("") + key;
}

/**
 * A source as the prompt, the work pill and the floating control name it: a
 * display by its monitor number, a window by its title. The capturer's own
 * display names ("Entire screen", "Screen 1") say nothing of which monitor is
 * which, and the same name read "Entire screen" for a desktop of several.
 */
export function sourceLabel(source: ScreenRecordingSource, t: TFunction): string {
  if (source.kind !== "display") return source.name;
  if (source.allMonitors) return t("screen_recording.display_all_monitors");
  if (source.monitor !== undefined) return t("screen_recording.display_monitor", { number: source.monitor });
  return source.name;
}
