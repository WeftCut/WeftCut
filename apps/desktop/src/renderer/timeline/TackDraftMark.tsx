// The new-tack draft's range on this Panel's timeline, held from the drag that
// picked it until the draft is sent or dropped. The draft card points at it
// (`agent/TackComposeCard`); display only, every press goes through.
import { useCallback, useRef } from "react";

import { registerTackDraftAnchor, useTackComposeStore } from "../agent/tackCompose";
import { RULER_HEIGHT_PX, TIME_MARK_WIDTH_PX, timeMarkLeftPx } from "./geometry";

export interface TackDraftMarkProps {
  /// The composition this Panel shows; null only before a project is open.
  compositionId: string | null;
  /// Left inset matching the sticky header column on `timeline-shell`.
  headerColPx: number;
  pxPerSec: number;
}

export function TackDraftMark({ compositionId, headerColPx, pxPerSec }: TackDraftMarkProps) {
  const place = useTackComposeStore((s) => (s.place !== null && s.place.compositionId === compositionId ? s.place : null));
  const unregister = useRef<(() => void) | null>(null);
  const setBand = useCallback((el: HTMLDivElement | null) => {
    unregister.current?.();
    unregister.current = el ? registerTackDraftAnchor(el) : null;
  }, []);

  if (place === null) return null;
  const left = timeMarkLeftPx(place.tUs, pxPerSec);
  const width = place.endTUs === null
    ? TIME_MARK_WIDTH_PX
    : Math.max(TIME_MARK_WIDTH_PX, timeMarkLeftPx(place.endTUs, pxPerSec) - left);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 right-0 z-[14] overflow-hidden"
      style={{ left: headerColPx }}
    >
      <div className="timeline-follow-scroll-x absolute inset-0">
        <div
          ref={setBand}
          data-testid="timeline-tack-draft"
          className="tack-drag-range absolute bottom-0"
          style={{ top: RULER_HEIGHT_PX, left, width }}
        />
      </div>
    </div>
  );
}
