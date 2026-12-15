import { timelineScrollKey, useTimelineScrollStore } from "../../state/timelineScrollStore";
import { scrollBlockPx } from "../timelineWindow";

export function useTimelineScrollBlockPx(compositionId: string | null): number {
  const key = timelineScrollKey(compositionId);
  return useTimelineScrollStore(s => scrollBlockPx(s.scrollLeftPx[key] ?? 0));
}
