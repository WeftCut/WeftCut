// Which number boxes the colour picker shows. One choice for every picker, kept
// in localStorage: it is a habit of this machine, not a setting anyone looks up
// or a property of a project.

import { useSyncExternalStore } from "react";

const MODES = ["hex", "rgb", "hsl"] as const;
export type ColorInputMode = (typeof MODES)[number];

const KEY = "weftcut.colorPicker.inputMode";
const listeners = new Set<() => void>();

const read = (): ColorInputMode =>
  MODES.find((mode) => mode === localStorage.getItem(KEY)) ?? MODES[0];

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // `storage` fires in the other windows only.
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/// The current mode, and a step to the next one.
export function useColorInputMode(): [ColorInputMode, () => void] {
  const mode = useSyncExternalStore(subscribe, read);
  const next = () => {
    localStorage.setItem(KEY, MODES[(MODES.indexOf(mode) + 1) % MODES.length]!);
    for (const listener of listeners) listener();
  };
  return [mode, next];
}
