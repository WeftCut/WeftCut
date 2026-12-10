import { isMac } from "../platform";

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

/** `0:07`, `12:34`, `1:02:03`. */
export function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  return h > 0 ? `${h}:${two(m)}:${two(total % 60)}` : `${m}:${two(total % 60)}`;
}
