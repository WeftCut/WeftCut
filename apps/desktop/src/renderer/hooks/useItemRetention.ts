import { createContext, useCallback, useContext, useLayoutEffect } from "react";
import { usePointerGesture, type PointerGesture } from "./usePointerGesture";

export type RetainItem = (id: string) => () => void;
export const ItemRetentionContext = createContext<RetainItem | null>(null);

export function useRetainItem(id: string, active: boolean) {
  const retain = useContext(ItemRetentionContext);
  useLayoutEffect(() => {
    if (active) return retain?.(id);
  }, [active, id, retain]);
}

/// Unmount cancels a pointer session. Keep its owner from the press, even
/// before the first movement or preview, until that session ends.
export function useRetainedPointerGesture() {
  const retain = useContext(ItemRetentionContext);
  const begin = usePointerGesture();
  return useCallback((id: string, pointerId: number, gesture: PointerGesture) => {
    const drop = retain?.(id);
    return begin(pointerId, {
      move: gesture.move,
      release(event) {
        drop?.();
        gesture.release(event);
      },
      cancel() {
        drop?.();
        gesture.cancel();
      },
    });
  }, [begin, retain]);
}
