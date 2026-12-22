// The Record dialog's two Timeline switches. Kept in localStorage, like the
// colour picker's boxes (`components/colorInputMode.ts`): a habit of this
// machine, shared by every window and kept across restarts, not an app setting
// or a property of a project. Anything but a stored "true" reads as off.

import { useSyncExternalStore } from "react";

export type TimelineHabit = "placeOnTimeline" | "playTimeline";

const KEYS: Record<TimelineHabit, string> = {
  placeOnTimeline: "weftcut.recording.placeOnTimeline",
  playTimeline: "weftcut.recording.playTimeline",
};
const listeners = new Set<() => void>();

export function readTimelineHabit(habit: TimelineHabit): boolean {
  try {
    return localStorage.getItem(KEYS[habit]) === "true";
  } catch {
    return false;
  }
}

export function writeTimelineHabit(habit: TimelineHabit, on: boolean): void {
  try {
    localStorage.setItem(KEYS[habit], on ? "true" : "false");
  } catch {
    // Storage refused (quota, private mode): the switch still works for this dialog.
  }
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // `storage` fires in the other windows only.
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/// The stored switch, and its setter.
export function useTimelineHabit(habit: TimelineHabit): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, () => readTimelineHabit(habit));
  return [on, (next) => writeTimelineHabit(habit, next)];
}
