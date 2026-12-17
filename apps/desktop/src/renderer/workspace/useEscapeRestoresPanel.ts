import { useEffect, useRef } from "react";

import { isCompositionKey, isEditableTarget, isInTransientWidget } from "../shortcuts/match";
import { appActionsSuspended, runWithLogging } from "../shortcuts/useShortcuts";

/// Escape puts a maximized Panel back. It only ever undoes that one state, so
/// it is not an assignable shortcut, and it answers last: a field, an open
/// popup or menu, and a gesture being cancelled all take the press first.
export function useEscapeRestoresPanel(maximized: boolean, restore: () => void): void {
  const restoreRef = useRef(restore);
  useEffect(() => {
    restoreRef.current = restore;
  });

  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.defaultPrevented || e.repeat || isCompositionKey(e) || appActionsSuspended()) return;
      if (isEditableTarget(e.target) || isInTransientWidget(e.target)) return;
      e.preventDefault();
      runWithLogging("toggleMaximizePanel", () => restoreRef.current());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [maximized]);
}
