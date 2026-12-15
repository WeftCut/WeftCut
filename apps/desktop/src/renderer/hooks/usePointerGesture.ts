import { useCallback, useEffect, useRef } from "react";

export interface PointerGesture {
  move(event: PointerEvent): void;
  release(event: PointerEvent): void;
  cancel(): void;
}

/// One pointer session, for a caller that is not a component (a press handler
/// shared by many surfaces). Components use `usePointerGesture`, which also
/// ends the session on unmount and on the next one's start.
///
/// Release commits; pointercancel, Escape and window blur only abort. The
/// returned abort is safe to call after the session ended. No window listener
/// survives the session, and a second pointer cannot move or finish this one's
/// edit.
///
/// Escape is consumed: heard in the capture phase and stopped there, so the
/// press that abandons a drag does nothing else (exit the blade, restore a
/// maximized panel, collapse the track reveal: bubble-phase listeners all).
/// The next Escape, with no gesture live, reaches them as usual.
export function beginPointerGesture(pointerId: number, gesture: PointerGesture): () => void {
  let live = true;
  const teardown = () => {
    live = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", abort);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerId === pointerId) gesture.move(event);
  };
  const release = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    teardown();
    gesture.release(event);
  };
  const abort = () => {
    if (!live) return;
    teardown();
    gesture.cancel();
  };
  const cancel = (event: PointerEvent) => {
    if (event.pointerId === pointerId) abort();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    abort();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", abort);
  return abort;
}

/// One owned pointer session per mounted caller (`beginPointerGesture`): a new
/// session aborts the previous one, and unmount aborts the live one. Returns
/// the session's abort, for a caller that ends it on some other signal.
export function usePointerGesture() {
  const abortRef = useRef<(() => void) | null>(null);
  useEffect(() => () => abortRef.current?.(), []);
  return useCallback((pointerId: number, gesture: PointerGesture) => {
    abortRef.current?.();
    const abort = beginPointerGesture(pointerId, gesture);
    abortRef.current = abort;
    return abort;
  }, []);
}
