import type { ReactNode } from "react";
import { headerColumnPx } from "./geometry";
import { useUiScale } from "../settings/layoutTheme";

/** Fixed chrome shares the track viewport's time axis, never its vertical
 * scroll or editing surface. It follows horizontal scroll through the
 * viewport's scroll timeline (`.timeline-follow-scroll-x`, `styles/editor.css`),
 * in the frame that scrolls the lanes and without rendering anything. Each row
 * clips its own decorations and hit area. */
export function TimelineFixedRow({
  widthPx, header, children, inert = false,
}: {
  widthPx: number;
  header: ReactNode;
  children: ReactNode;
  inert?: boolean;
}) {
  useUiScale(); // header column width
  return (
    <div inert={inert} className="relative isolate grid min-w-0 overflow-hidden" style={{ gridTemplateColumns: `${headerColumnPx()}px minmax(0, 1fr)` }}>
      <div className="border-r border-border bg-card">{header}</div>
      <div className="min-w-0 overflow-hidden">
        <div className="timeline-follow-scroll-x relative" style={{ width: widthPx }}>{children}</div>
      </div>
    </div>
  );
}
