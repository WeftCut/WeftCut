// The tack range drag (`N`, ADR 0185): while armed, one overlay on the
// `timeline-shell` takes the next press across the full timeline height (ruler,
// marker/review lanes, drop strip, tracks and blank space below), so a drag
// picks a 1D time range instead of moving clips or starting a marquee. Before
// press, a snapped vertical guide line and ruler timecode flag track the
// pointer; during a drag, the ruler flag shows the selected span. Esc or a
// right press puts the timeline back.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { LinkSummary, TrackSummary } from "../ipc";
import { formatTimecode, snapFrameRound } from "../frames";
import { modKeyHeld } from "../platform";
import { playheadClockUs } from "../state/playheadProjection";
import { disarmTackDrag, openTackComposeAt, useTackDragArmed } from "../agent/tackCompose";
import { RULER_HEIGHT_PX, TIME_MARK_WIDTH_PX, TIME_RANGE_EDGE_PX, timeMarkLeftPx, timeRangeBoxPx, timeRangeEdgesPx } from "./geometry";
import { resolveTimelineTimeSnap } from "./snapping";
import { SNAP_TARGET_COLOR } from "./TimelineSnapGuide";

/// Pointer travel below which a press is a click on one frame — the marquee's
/// threshold (`useMarqueeAnchor.ts`), so the two gestures arm alike.
const ARM_TRAVEL_PX = 3;
/// Match `TimelineBladeMark`: the flag stays inside the ruler's label band
/// above its bottom 8 px ticks, hung from a stem on the mark's x.
const FLAG_TOP_PX = 1;
const FLAG_HEIGHT_PX = 11;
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
  const [span, setSpan] = useState<{ fromUs: number; toUs: number; toSnapped: boolean; flip: boolean } | null>(null);
  const [hover, setHover] = useState<{ timeUs: number; snapped: boolean; flip: boolean } | null>(null);
  const startX = useRef(0);

  // Capture phase, so Esc ends the drag before a shortcut or the agent panel
  // reads it as "let the review focus go".
  useEffect(() => {
    if (!armed) {
      setSpan(null);
      setHover(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setSpan(null);
      setHover(null);
      disarmTackDrag();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [armed]);

  if (!armed || compositionId === null) return null;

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
      setSpan(null);
      setHover(null);
      disarmTackDrag();
      return;
    }
    const at = resolveAt(e);
    if (at === null) return;
    startX.current = e.clientX;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setHover(null);
    setSpan({ fromUs: at.timeUs, toUs: at.timeUs, toSnapped: at.snapped, flip: shouldFlip(e, SINGLE_FLAG_FLIP_PX) });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const at = resolveAt(e);
    if (at === null) return;
    if (span !== null) {
      const isRange = at.timeUs !== span.fromUs;
      setSpan({
        fromUs: span.fromUs,
        toUs: at.timeUs,
        toSnapped: at.snapped,
        flip: shouldFlip(e, isRange ? RANGE_FLAG_FLIP_PX : SINGLE_FLAG_FLIP_PX),
      });
    } else {
      setHover({ ...at, flip: shouldFlip(e, SINGLE_FLAG_FLIP_PX) });
    }
  };

  const onPointerLeave = () => {
    if (span === null) setHover(null);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (span === null) return;
    const at = Math.abs(e.clientX - startX.current) < ARM_TRAVEL_PX ? span.fromUs : resolveAt(e)?.timeUs ?? span.toUs;
    const lo = Math.min(span.fromUs, at), hi = Math.max(span.fromUs, at);
    setSpan(null);
    setHover(null);
    openTackComposeAt({ compositionId, tUs: lo, endTUs: hi > lo ? hi : null });
  };

  const lo = span === null ? 0 : Math.min(span.fromUs, span.toUs);
  const hi = span === null ? 0 : Math.max(span.fromUs, span.toUs);
  const range = timeRangeBoxPx(lo, hi, pxPerSec);
  // Each end is one line from the ruler to the lane's foot, so its part in the
  // ruler and its part beside the band round to the same device pixels.
  const edges = span === null ? null : timeRangeEdgesPx(span.fromUs, span.toUs, pxPerSec);

  const activeFlag = edges !== null && span !== null
    ? {
        x: edges.to,
        width: TIME_RANGE_EDGE_PX,
        toFoot: true,
        snapped: span.toSnapped,
        flip: span.flip,
        label: hi > lo
          ? `${formatTimecode(lo, fpsNum, fpsDen)} – ${formatTimecode(hi, fpsNum, fpsDen)}`
          : formatTimecode(lo, fpsNum, fpsDen),
      }
    : hover !== null
      ? {
          x: timeMarkLeftPx(hover.timeUs, pxPerSec),
          width: TIME_MARK_WIDTH_PX,
          toFoot: false,
          snapped: hover.snapped,
          flip: hover.flip,
          label: formatTimecode(hover.timeUs, fpsNum, fpsDen),
        }
      : null;

  const flagColor = activeFlag?.snapped ? SNAP_TARGET_COLOR : "var(--tack)";
  const flagBorder = activeFlag?.snapped
    ? `${SNAP_TARGET_COLOR}80`
    : "color-mix(in srgb, var(--tack) 55%, transparent)";

  return (
    <div
      data-testid="timeline-tack-drag"
      className="tack-drag-cursor pointer-events-auto absolute inset-y-0 right-0 z-[15] overflow-hidden"
      style={{ left: headerColPx }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setSpan(null)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="timeline-follow-scroll-x pointer-events-none absolute inset-0">
        {span === null && hover !== null && (
          <div
            data-testid="timeline-tack-drag-guide"
            data-snapped={hover.snapped || undefined}
            aria-hidden="true"
            className="tack-drag-guide absolute bottom-0"
            style={{
              top: RULER_HEIGHT_PX,
              left: timeMarkLeftPx(hover.timeUs, pxPerSec),
              width: TIME_MARK_WIDTH_PX,
              backgroundColor: flagColor,
            }}
          />
        )}
        {edges !== null && (
          <>
            <div
              data-testid="timeline-tack-drag-range"
              className="tack-drag-range absolute bottom-0"
              style={{ top: RULER_HEIGHT_PX, ...range }}
            />
            <div
              data-testid="timeline-tack-drag-anchor"
              aria-hidden="true"
              className="absolute"
              style={{
                top: FLAG_TOP_PX,
                bottom: 0,
                left: edges.from,
                width: TIME_RANGE_EDGE_PX,
                backgroundColor: "var(--tack)",
              }}
            />
          </>
        )}
        {activeFlag !== null && (
          <div
            data-testid="timeline-tack-drag-flag"
            data-snapped={activeFlag.snapped || undefined}
            aria-hidden="true"
            className="absolute"
            style={{
              top: FLAG_TOP_PX,
              left: activeFlag.x,
              width: activeFlag.width,
              ...(activeFlag.toFoot ? { bottom: 0 } : { height: RULER_HEIGHT_PX - FLAG_TOP_PX }),
              backgroundColor: flagColor,
            }}
          >
            <div
              className={`absolute top-0 flex items-center whitespace-nowrap border bg-black/80 px-1 font-mono text-[length:var(--font-size-micro)] font-medium leading-none text-teal-100 shadow-[0_1px_5px_rgba(0,0,0,0.45)] ${
                activeFlag.flip ? "right-full rounded-l-sm border-r-0" : "left-full rounded-r-sm border-l-0"
              }`}
              style={{ height: FLAG_HEIGHT_PX, borderColor: flagBorder }}
            >
              {activeFlag.label}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
