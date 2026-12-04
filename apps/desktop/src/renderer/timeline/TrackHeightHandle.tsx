import { useTranslation } from "react-i18next";

/// Where each part of a row's height handle anchors. Both centre the band on
/// the middle of the lane's 1px bottom border.
const PLACEMENT = {
  // Inside the lane, absolute positioning ends inside that border: anchor
  // half a pixel below its inner edge, then move down by half the band.
  // `z-[3]` keeps it above the lane's blocks.
  lane: { testId: "track-height-handle", className: "-bottom-[0.5px] z-[3] translate-y-1/2" },
  // In the zero-height row just under the lane's border: anchor half a pixel
  // above the row's top, then move up by half the band.
  header: { testId: "track-header-height-handle", className: "-top-[0.5px] -translate-y-1/2" },
} as const;

/// One part of a track's height handle: a band on the row's bottom line that
/// starts the height drag. The lane and the header column each draw a part.
/// Hovering either lights both, as a drag does: the highlight keys on the
/// track row (`group/track-row` in Timeline.tsx) holding a hovered part.
export function TrackHeightHandle({
  part,
  isResizing,
  onPointerDown,
}: {
  part: keyof typeof PLACEMENT;
  isResizing: boolean;
  onPointerDown: (e: React.PointerEvent) => void;
}) {
  const { t } = useTranslation();
  const { testId, className } = PLACEMENT[part];
  return (
    <div
      data-testid={testId}
      data-height-handle
      className={`absolute inset-x-0 h-1.5 cursor-ns-resize transition-colors duration-75 group-has-[[data-height-handle]:hover]/track-row:bg-blue-400/35 ${className} ${isResizing ? "bg-blue-400/35" : "bg-transparent"}`}
      title={t("timeline.resize_track_hint", {
        defaultValue: "Drag to resize this track",
      })}
      onPointerDown={onPointerDown}
    />
  );
}
