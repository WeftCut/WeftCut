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

/** An Electron accelerator such as `CommandOrControl+Alt+Shift+R` as the keys this platform prints. */
export function stopShortcutLabel(accelerator: string, mac: boolean = isMac): string {
  const parts = accelerator.split("+");
  if (!mac) return parts.map((part) => (part === "CommandOrControl" ? "Ctrl" : part)).join("+");
  const key = parts.filter((part) => !(part in MAC_KEYS)).join("");
  const modifiers = parts.filter((part) => part in MAC_KEYS).map((part) => MAC_KEYS[part]!);
  return MAC_ORDER.filter((symbol) => modifiers.includes(symbol)).join("") + key;
}
