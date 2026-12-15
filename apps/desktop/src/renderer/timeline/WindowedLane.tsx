import { useCallback, useState, type ReactNode } from "react";
import { ItemRetentionContext, type RetainItem } from "../hooks/useItemRetention";
import { useTimelineScrollBlockPx } from "./hooks/useTimelineScrollBlockPx";
import { timeWindow } from "./timelineWindow";
import type { PaintWindow } from "./spanIndex";

/// Only the rendered list follows scroll. The lane keeps its full geometry,
/// hit targets and editing model even when nothing in it is mounted.
export function WindowedLane({ compositionId, viewportWidthPx, pxPerSec, children }: {
  compositionId: string | null;
  viewportWidthPx: number;
  pxPerSec: number;
  children: (view: PaintWindow) => ReactNode;
}) {
  const left = useTimelineScrollBlockPx(compositionId);
  // A menu and a gesture can own the same block. Each releases its own hold.
  const [holds, setHolds] = useState<{ id: string }[]>([]);
  const retain = useCallback<RetainItem>(id => {
    const hold = { id };
    setHolds(prev => [...prev, hold]);
    return () => setHolds(prev => prev.filter(h => h !== hold));
  }, []);
  const view = timeWindow(left, viewportWidthPx, pxPerSec, holds.map(h => h.id));
  return <ItemRetentionContext.Provider value={retain}>{children(view)}</ItemRetentionContext.Provider>;
}
