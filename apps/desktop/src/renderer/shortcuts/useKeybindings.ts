import { useEffect, useState } from "react";
import { keybindingsGet, type KeybindingsMap } from "../ipc";

/// Subscribe before reading so a late startup reply cannot undo a live edit.
export function useKeybindings() {
  const state = useState<KeybindingsMap>({});
  const set = state[1];
  useEffect(() => {
    let initial = true;
    const dispose = window.api?.on?.("keybindings:changed", (value) => {
      initial = false;
      set(value as KeybindingsMap);
    });
    void keybindingsGet().then(value => {
      if (initial) set(value);
    }).catch(() => {});
    return () => {
      initial = false;
      dispose?.();
    };
  }, [set]);
  return state;
}
