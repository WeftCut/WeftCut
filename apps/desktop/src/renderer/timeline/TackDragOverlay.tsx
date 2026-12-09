// The tack range drag (`N`, ADR 0185): while armed, one overlay on the
// `timeline-shell` takes the next press across the full timeline height (ruler,
// marker/review lanes, drop strip, tracks and blank space below), so a drag
// picks a 1D time range instead of moving clips or starting a marquee. It takes
// the pointer only: what the pointer points at goes to `tackCompose` as the
// drag preview, and `TackMarks` draws it among the Time marks. Esc or a right
// press puts the timeline back.
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { LinkSummary, TrackSummary } from "../ipc";
import { snapFrameRound } from "../frames";
import { modKeyHeld } from "../platform";
import { playheadClockUs } from "../state/playheadProjection";
import {
  disarmTackDrag,
  openTackComposeAt,
  setTackDragPreview,
  useTackDragArmed,
  useTackDragPreview,
  type TackDragPreview,
} from "../agent/tackCompose";
import { resolveTimelineTimeSnap } from "./snapping";

/// Pointer travel below which a press is a click on one frame — the marquee's
/// threshold (`useMarqueeAnchor.ts`), so the two gestures arm alike.
const ARM_TRAVEL_PX = 3;
/// Room the flag needs on the pointer's right before it hangs on the left.
const SINGLE_FLAG_FLIP_PX = 96;
const RANGE_FLAG_FLIP_PX = 168;

export interface TackDragOverlayProps {
  /// The composition this Panel shows; null only before a project is open.
  compositionId: string | null;
  /// `timeline-canvas`: x = 0 is t = 0 on this Panel's axis.
  canvasRef: RefObject<HTMLElement | null>;
  /// Left inset matching the sticky header column on `timeline-shell`.
  headerColPx?: number;
  pxPerSec: number;
  fpsNum: number;
  fpsDen: number;
  snapTracks: readonly TrackSummary[];
  links: readonly LinkSummary[];
  linkByLayerId: ReadonlyMap<string, string>;
  snapEnabled: boolean;
  snapStrengthPx: number;
}

export function TackDragOverlay(props: TackDragOverlayProps) {
  const armed = useTackDragArmed();
  const { compositionId, canvasRef, headerColPx = 0, pxPerSec, fpsNum, fpsDen } = props;
  const preview = useTackDragPreview(compositionId);
  const span = preview?.span ?? null;
  const startX = useRef(0);

  // Capture phase, so Esc ends the drag before a shortcut or the agent panel
  // reads it as "let the review focus go".
  useEffect(() => {
    if (!armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      disarmTackDrag();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [armed]);

  if (!armed || compositionId === null) return null;

  const show = (next: Pick<TackDragPreview, "hover" | "span">) => setTackDragPreview({ compositionId, ...next });

  const shouldFlip = (e: ReactPointerEvent<HTMLDivElement>, thresholdPx: number): boolean => {
    const rect = e.currentTarget.getBoundingClientRect();
    return rect.width > 0 && e.clientX - rect.left > rect.width - thresholdPx;
  };

  const resolveAt = (e: ReactPointerEvent): { timeUs: number; snapped: boolean } | null => {
    const canvas = canvasRef.current;
    if (canvas === null || !(pxPerSec > 0)) return null;
    const rawUs = Math.max(0, Math.round(((e.clientX - canvas.getBoundingClientRect().left) / pxPerSec) * 1_000_000));
    const res = resolveTimelineTimeSnap({
      timeUs: snapFrameRound(rawUs, fpsNum, fpsDen),
      visibleTracks: props.snapTracks,
      links: props.links,
      linkByLayerId: props.linkByLayerId,
      currentTimeUs: playheadClockUs(compositionId),
      fpsNum,
      fpsDen,
      pxPerSec,
      enabled: props.snapEnabled && !modKeyHeld(e),
      strengthPx: props.snapStrengthPx,
    });
    return { timeUs: res.timeUs, snapped: res.boundaryUs !== null };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) {
      disarmTackDrag();
      return;
    }
    const at = resolveAt(e);
    if (at === null) return;
    startX.current = e.clientX;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    show({ hover: null, span: { fromUs: at.timeUs, toUs: at.timeUs, toSnapped: at.snapped, flip: shouldFlip(e, SINGLE_FLAG_FLIP_PX) } });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const at = resolveAt(e);
    if (at === null) return;
    if (span !== null) {
      const isRange = at.timeUs !== span.fromUs;
      show({
        hover: null,
        span: { fromUs: span.fromUs, toUs: at.timeUs, toSnapped: at.snapped, flip: shouldFlip(e, isRange ? RANGE_FLAG_FLIP_PX : SINGLE_FLAG_FLIP_PX) },
      });
    } else {
      show({ hover: { ...at, flip: shouldFlip(e, SINGLE_FLAG_FLIP_PX) }, span: null });
    }
  };

  const onPointerLeave = () => {
    if (span === null) setTackDragPreview(null);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (span === null) return;
    const at = Math.abs(e.clientX - startX.current) < ARM_TRAVEL_PX ? span.fromUs : resolveAt(e)?.timeUs ?? span.toUs;
    const lo = Math.min(span.fromUs, at), hi = Math.max(span.fromUs, at);
    openTackComposeAt({ compositionId, tUs: lo, endTUs: hi > lo ? hi : null });
  };

  return (
    <div
      data-testid="timeline-tack-drag"
      className="tack-drag-cursor pointer-events-auto absolute inset-y-0 right-0 z-[15]"
      style={{ left: headerColPx }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setTackDragPreview(null)}
      onContextMenu={(e) => e.preventDefault()}
    />
  );
}
