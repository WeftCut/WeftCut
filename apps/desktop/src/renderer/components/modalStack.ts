// The open modals in the order they opened, whatever their mount point:
// stacking, the one backdrop, Escape, and whether anything modal is open are
// read from here (ADR 0205). `AppDialog` and the search palette register.
import { useLayoutEffect, useState, useSyncExternalStore } from "react";

/// Render order, not mount order: a dialog that mounts together with one
/// rendered inside it must stay under it, and React runs the inner one's
/// effects first.
let nextTicket = 0;
let stack: readonly number[] = [];
const listeners = new Set<() => void>();

function setStack(next: readonly number[]): void {
  stack = next;
  for (const listener of [...listeners]) listener();
}

/// Calls `listener` whenever a modal opens or closes.
export function subscribeModals(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => stack;

/// Whether any modal is open.
export function modalOpen(): boolean {
  return stack.length > 0;
}

export interface ModalLayer {
  /// Last opened: the one that draws the backdrop and answers Escape.
  top: boolean;
  /// `z-index` for the backdrop (0) and the popup (1): each modal takes the
  /// `--layer-dialog` pair above the one opened before it.
  zIndex: (above: 0 | 1) => string;
}

/// Registers the calling modal for as long as it is mounted (mount == open).
export function useModalLayer(): ModalLayer {
  const [ticket] = useState(() => ++nextTicket);
  useLayoutEffect(() => {
    setStack([...stack, ticket].sort((a, b) => a - b));
    return () => setStack(stack.filter((t) => t !== ticket));
  }, [ticket]);
  const open = useSyncExternalStore(subscribeModals, snapshot);
  // Before its layout effect runs, a modal is the newest one.
  const index = open.indexOf(ticket);
  const depth = index < 0 ? open.length : index;
  return {
    top: index < 0 || index === open.length - 1,
    zIndex: (above) => `calc(var(--layer-dialog) + ${depth * 2 + above})`,
  };
}
