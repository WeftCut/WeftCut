import type { ReactNode } from "react";
import { headerColumnPx } from "./geometry";
import { useUiScale } from "../settings/layoutTheme";

/** The one layer every Time mark (CONTEXT.md) draws in: the playhead, the snap
 * guide, the blade mark, a tack's range (`TackMarks`) and the review focus's
 * column (`ReviewFocusWash`). It spans the timeline shell from the ruler to the
 * bottom, clips at the time area's edges, lets the pointer through to what is
 * under it (only the grips on a draft tack's ends take it) and follows
 * only horizontal scroll, through the track viewport's scroll timeline
 * (`.timeline-follow-scroll-x`, `styles/editor.css`), so scrolling renders no
 * mark. Children place themselves with `timeMarkLeftPx` on composition time. */
export function TimeMarkOverlay({ children }: { children: ReactNode }) {
  useUiScale(); // header column offset
  return (
    <div
      data-testid="timeline-time-mark-overlay"
      className="pointer-events-none absolute inset-y-0 right-0 z-20 overflow-hidden"
      style={{ left: headerColumnPx() }}
    >
      <div className="timeline-follow-scroll-x absolute inset-0">
        {children}
      </div>
    </div>
  );
}
