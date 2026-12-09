import { RULER_HEIGHT_PX, timeMarkBoxPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";
import { useMediaDragStore } from "./mediaDrag";
import { useTimelineSnapBoundary } from "./timelineSnapFeedbackStore";

/// The colour of a magnetic target. The blade mark takes it while its cut is
/// snapped, in place of a separate guide.
export const SNAP_TARGET_COLOR = "#B5D987";

/** A magnetic target, not a playhead or transition chip: a transient soft
 * pistachio dashed Time mark in `TimeMarkOverlay`, from the ruler's bottom edge
 * down, so it reaches the marker lane as well as the clip lanes. */
export function TimelineSnapGuide({
  compositionId, pxPerSec,
}: {
  compositionId: string | null;
  pxPerSec: number;
}) {
  const gestureBoundaryUs = useTimelineSnapBoundary(compositionId);
  const mediaBoundaryUs = useMediaDragStore(({ dropTarget }) =>
    dropTarget?.compositionId === compositionId ? dropTarget.snapBoundaryUs : null,
  );
  const boundaryUs = mediaBoundaryUs ?? gestureBoundaryUs;
  const dpr = useDevicePixelRatio();
  if (boundaryUs === null) return null;
  const box = timeMarkBoxPx(boundaryUs, pxPerSec, dpr);
  return (
    <div
      data-testid="timeline-snap-guide"
      data-snap-boundary-us={boundaryUs}
      aria-hidden="true"
      className="absolute bottom-0 border-dashed opacity-90"
      style={{
        top: RULER_HEIGHT_PX,
        ...box,
        borderLeftWidth: box.width,
        borderColor: SNAP_TARGET_COLOR,
      }}
    />
  );
}
