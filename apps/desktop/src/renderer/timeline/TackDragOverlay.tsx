// The tack range drag (`N`, ADR 0185): while armed, one layer over the whole
// `timeline-canvas` takes the next press, so a drag over clips picks a range
// instead of moving them. The press snaps as a blade mark does (frame grid,
// then edges and the playhead while snapping is on; Mod suspends it), a click
// without travel picks one frame, and the release opens the new-tack prompt
// on this Panel's composition. Esc or a right press puts the timeline back.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import type { LinkSummary, TrackSummary } from "../ipc";
import { snapFrameRound } from "../frames";
import { modKeyHeld } from "../platform";
import { playheadClockUs } from "../state/playheadProjection";
import { disarmTackDrag, openTackComposeAt, useTackDragArmed } from "../agent/tackCompose";
import { resolveTimelineTimeSnap } from "./snapping";

/// Pointer travel below which a press is a click on one frame — the marquee's
/// threshold (`useMarqueeAnchor.ts`), so the two gestures arm alike.
const ARM_TRAVEL_PX = 3;

export interface TackDragOverlayProps {
  /// The composition this Panel shows; null only before a project is open.
  compositionId: string | null;
  /// `timeline-canvas`: x = 0 is t = 0 on this Panel's axis.
  canvasRef: RefObject<HTMLElement | null>;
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
  const { t } = useTranslation();
  const armed = useTackDragArmed();
  const { compositionId, canvasRef, pxPerSec, fpsNum, fpsDen } = props;
  const [span, setSpan] = useState<{ fromUs: number; toUs: number } | null>(null);
  const startX = useRef(0);

  // Capture phase, so Esc ends the drag before a shortcut or the agent panel
  // reads it as "let the review focus go".
  useEffect(() => {
    if (!armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setSpan(null);
      disarmTackDrag();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [armed]);

  if (!armed || compositionId === null) return null;

  const timeAt = (e: ReactPointerEvent): number | null => {
    const canvas = canvasRef.current;
    if (canvas === null || !(pxPerSec > 0)) return null;
    const rawUs = Math.max(0, Math.round(((e.clientX - canvas.getBoundingClientRect().left) / pxPerSec) * 1_000_000));
    return resolveTimelineTimeSnap({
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
    }).timeUs;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) {
      setSpan(null);
      disarmTackDrag();
      return;
    }
    const at = timeAt(e);
    if (at === null) return;
    startX.current = e.clientX;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setSpan({ fromUs: at, toUs: at });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (span === null) return;
    const at = timeAt(e);
    if (at !== null) setSpan({ fromUs: span.fromUs, toUs: at });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (span === null) return;
    const at = Math.abs(e.clientX - startX.current) < ARM_TRAVEL_PX ? span.fromUs : timeAt(e) ?? span.toUs;
    const lo = Math.min(span.fromUs, at), hi = Math.max(span.fromUs, at);
    setSpan(null);
    openTackComposeAt({ compositionId, tUs: lo, endTUs: hi > lo ? hi : null });
  };

  const lo = span === null ? 0 : Math.min(span.fromUs, span.toUs);
  const hi = span === null ? 0 : Math.max(span.fromUs, span.toUs);
  return (
    <div
      data-testid="timeline-tack-drag"
      className="pointer-events-auto absolute inset-0 z-[5] cursor-crosshair"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setSpan(null)}
      onContextMenu={(e) => e.preventDefault()}
    >
      {span !== null && (
        <div
          data-testid="timeline-tack-drag-range"
          className="tack-drag-range pointer-events-none absolute inset-y-0"
          style={{ left: (lo / 1_000_000) * pxPerSec, width: Math.max(1, ((hi - lo) / 1_000_000) * pxPerSec) }}
        />
      )}
      <div className="tack-drag-hint pointer-events-none sticky left-2 top-2 inline-block">{t("tacks.drag_hint")}</div>
    </div>
  );
}
