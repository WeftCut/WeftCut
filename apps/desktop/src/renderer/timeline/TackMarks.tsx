// The tack's Time marks in `TimeMarkOverlay`: what the armed `N` drag points
// at (`TackDragOverlay` takes the pointer, `tackCompose` carries the preview),
// and the new-tack draft's range, held until the draft is sent or dropped. The
// draft card points at that range (`agent/TackComposeCard`). Display only.
import { useCallback, useRef } from "react";

import { formatTimecode } from "../frames";
import { registerTackDraftAnchor, useTackComposeStore, useTackDragPreview, type TackDragPreview } from "../agent/tackCompose";
import { RULER_HEIGHT_PX, timeMarkBoxPx, timeRangeBoxPx, timeRangeEdgesPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";
import { SNAP_TARGET_COLOR } from "./TimelineSnapGuide";

/// Match `TimelineBladeMark`: the flag stays inside the ruler's label band
/// above its bottom 8 px ticks, hung from a stem on the mark's x.
const FLAG_TOP_PX = 1;
const FLAG_HEIGHT_PX = 11;

export interface TackMarksProps {
  /// The composition this Panel shows; null only before a project is open.
  compositionId: string | null;
  pxPerSec: number;
  fpsNum: number;
  fpsDen: number;
}

export function TackMarks({ compositionId, pxPerSec, fpsNum, fpsDen }: TackMarksProps) {
  const dpr = useDevicePixelRatio();
  const preview = useTackDragPreview(compositionId);
  return (
    <>
      <TackDraftRange compositionId={compositionId} pxPerSec={pxPerSec} dpr={dpr} />
      {preview !== null && <TackDragMarks preview={preview} pxPerSec={pxPerSec} fpsNum={fpsNum} fpsDen={fpsDen} dpr={dpr} />}
    </>
  );
}

/** The draft's range: a fill and a line at each end, from the ruler down. */
function TackDraftRange({ compositionId, pxPerSec, dpr }: { compositionId: string | null; pxPerSec: number; dpr: number }) {
  const place = useTackComposeStore((s) => (s.place !== null && s.place.compositionId === compositionId ? s.place : null));
  const unregister = useRef<(() => void) | null>(null);
  const setBand = useCallback((el: HTMLDivElement | null) => {
    unregister.current?.();
    unregister.current = el ? registerTackDraftAnchor(el) : null;
  }, []);

  if (place === null) return null;
  const endUs = place.endTUs ?? place.tUs;
  const edges = timeRangeEdgesPx(place.tUs, endUs, pxPerSec, dpr);
  return (
    <>
      <div
        ref={setBand}
        data-testid="timeline-tack-draft"
        className="tack-drag-range absolute bottom-0"
        style={{ top: RULER_HEIGHT_PX, ...timeRangeBoxPx(place.tUs, endUs, pxPerSec, dpr) }}
      />
      {[edges.from, edges.to].map((edge, i) => (
        <div
          key={i}
          data-testid="timeline-tack-draft-edge"
          className="absolute bottom-0 bg-[var(--tack)]"
          style={{ top: RULER_HEIGHT_PX, ...edge }}
        />
      ))}
    </>
  );
}

/** Before the press, a guide and a timecode flag on the frame under the
 *  pointer; while dragging, the range, each end one line from the ruler down,
 *  and a flag with the span on the moving end. */
function TackDragMarks({ preview, pxPerSec, fpsNum, fpsDen, dpr }: {
  preview: TackDragPreview;
  pxPerSec: number;
  fpsNum: number;
  fpsDen: number;
  dpr: number;
}) {
  const { span, hover } = preview;
  const lo = span === null ? 0 : Math.min(span.fromUs, span.toUs);
  const hi = span === null ? 0 : Math.max(span.fromUs, span.toUs);
  // Each end is one line from the ruler to the lane's foot, so its part in the
  // ruler and its part beside the band round to the same device pixels.
  const edges = span === null ? null : timeRangeEdgesPx(span.fromUs, span.toUs, pxPerSec, dpr);
  const hoverMark = hover === null ? null : timeMarkBoxPx(hover.timeUs, pxPerSec, dpr);

  const flag = edges !== null && span !== null
    ? {
        ...edges.to,
        toFoot: true,
        snapped: span.toSnapped,
        flip: span.flip,
        label: hi > lo
          ? `${formatTimecode(lo, fpsNum, fpsDen)} – ${formatTimecode(hi, fpsNum, fpsDen)}`
          : formatTimecode(lo, fpsNum, fpsDen),
      }
    : hover !== null && hoverMark !== null
      ? { ...hoverMark, toFoot: false, snapped: hover.snapped, flip: hover.flip, label: formatTimecode(hover.timeUs, fpsNum, fpsDen) }
      : null;

  const flagColor = flag?.snapped ? SNAP_TARGET_COLOR : "var(--tack)";
  const flagBorder = flag?.snapped ? `${SNAP_TARGET_COLOR}80` : "color-mix(in srgb, var(--tack) 55%, transparent)";

  return (
    <>
      {span === null && hover !== null && hoverMark !== null && (
        <div
          data-testid="timeline-tack-drag-guide"
          data-snapped={hover.snapped || undefined}
          aria-hidden="true"
          className="tack-drag-guide absolute bottom-0"
          style={{ top: RULER_HEIGHT_PX, ...hoverMark, backgroundColor: flagColor }}
        />
      )}
      {edges !== null && (
        <>
          <div
            data-testid="timeline-tack-drag-range"
            className="tack-drag-range absolute bottom-0"
            style={{ top: RULER_HEIGHT_PX, ...timeRangeBoxPx(lo, hi, pxPerSec, dpr) }}
          />
          <div
            data-testid="timeline-tack-drag-anchor"
            aria-hidden="true"
            className="absolute"
            style={{ top: FLAG_TOP_PX, bottom: 0, ...edges.from, backgroundColor: "var(--tack)" }}
          />
        </>
      )}
      {flag !== null && (
        <div
          data-testid="timeline-tack-drag-flag"
          data-snapped={flag.snapped || undefined}
          aria-hidden="true"
          className="absolute"
          style={{
            top: FLAG_TOP_PX,
            left: flag.left,
            width: flag.width,
            ...(flag.toFoot ? { bottom: 0 } : { height: RULER_HEIGHT_PX - FLAG_TOP_PX }),
            backgroundColor: flagColor,
          }}
        >
          <div
            className={`absolute top-0 flex items-center whitespace-nowrap border bg-black/80 px-1 font-mono text-[length:var(--font-size-micro)] font-medium leading-none text-teal-100 shadow-[0_1px_5px_rgba(0,0,0,0.45)] ${
              flag.flip ? "right-full rounded-l-sm border-r-0" : "left-full rounded-r-sm border-l-0"
            }`}
            style={{ height: FLAG_HEIGHT_PX, borderColor: flagBorder }}
          >
            {flag.label}
          </div>
        </div>
      )}
    </>
  );
}
