import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTimelineScrollBlockPx } from "./hooks/useTimelineScrollBlockPx";
import { RULER_HEIGHT_PX, timeMarkBoxPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";
import { SNAP_TARGET_COLOR } from "./TimelineSnapGuide";
import { TIME_MARK_FLAG_TOP_PX, TimeMarkFlag } from "./TimeMarkFlag";

const BLADE_COLOR = "#fcd34d";
/// Room the flag needs before it flips to the mark's left side.
const FLAG_FLIP_PX = 96;

/** One cut clip's rows, in the mark's own coordinates. */
interface CutSpan {
  layerId: string;
  topPx: number;
  heightPx: number;
}

/**
 * The Blade tool's Time mark in `TimeMarkOverlay`: a line from the ruler's
 * bottom edge down, faint except over the clips the click splits
 * (`bladeCutLayerIds`), and in the ruler a flag carrying the cut's timecode,
 * hung from a stem on the line's x. While
 * the cut is snapped it takes the snap guide's colour; blade mode draws no
 * separate guide.
 *
 * The overlay sits outside the vertically scrolling track viewport, so the
 * solid spans are measured from the clip blocks and re-measured on its scroll,
 * clipped to it so a scrolled-away clip never paints over the ruler rows.
 */
export function TimelineBladeMark({
  compositionId, atUs, snapped, cutLayerIds, label, pxPerSec, widthPx, trackViewportRef,
}: {
  compositionId: string | null;
  atUs: number;
  snapped: boolean;
  cutLayerIds: readonly string[];
  label: string;
  pxPerSec: number;
  widthPx: number;
  trackViewportRef: RefObject<HTMLDivElement | null>;
}) {
  const markRef = useRef<HTMLDivElement>(null);
  const dpr = useDevicePixelRatio();
  const [cuts, setCuts] = useState<readonly CutSpan[]>([]);
  // A native scroll can precede the commit that mounts the new blocks.
  const block = useTimelineScrollBlockPx(compositionId);
  const cutKey = cutLayerIds.join(" ");
  useLayoutEffect(() => {
    const viewport = trackViewportRef.current;
    const mark = markRef.current;
    if (!viewport || !mark) return;
    const ids = new Set(cutKey.split(" "));
    const measure = () => {
      const originY = mark.getBoundingClientRect().top;
      const view = viewport.getBoundingClientRect();
      const next: CutSpan[] = [];
      for (const el of viewport.querySelectorAll<HTMLElement>(".timeline-layer[data-layer-id]")) {
        const layerId = el.dataset.layerId;
        if (layerId === undefined || !ids.has(layerId)) continue;
        const r = el.getBoundingClientRect();
        const top = Math.max(r.top, view.top);
        const bottom = Math.min(r.bottom, view.bottom);
        if (bottom > top) next.push({ layerId, topPx: top - originY, heightPx: bottom - top });
      }
      setCuts((prev) => (sameSpans(prev, next) ? prev : next));
    };
    measure();
    viewport.addEventListener("scroll", measure, { passive: true });
    return () => viewport.removeEventListener("scroll", measure);
  }, [cutKey, trackViewportRef, block, pxPerSec, widthPx]);

  const box = timeMarkBoxPx(atUs, pxPerSec, dpr);
  const x = box.left;
  const color = snapped ? SNAP_TARGET_COLOR : BLADE_COLOR;
  const flip = x > widthPx - FLAG_FLIP_PX;
  return (
    <div
      ref={markRef}
      data-testid="timeline-blade-mark"
      data-at-us={atUs}
      data-snapped={snapped}
      aria-hidden="true"
      className="absolute bottom-0"
      style={{ top: RULER_HEIGHT_PX, ...box }}
    >
      <div className="absolute inset-0 opacity-35" style={{ backgroundColor: color }} />
      {cuts.map((cut) => (
        <div key={cut.layerId} data-testid="timeline-blade-cut" data-layer-id={cut.layerId}
          className="absolute inset-x-0"
          style={{
            top: cut.topPx,
            height: cut.heightPx,
            backgroundColor: color,
            boxShadow: `0 0 0 0.5px rgba(0,0,0,0.65), 0 0 8px ${color}8c`,
          }} />
      ))}
      {/* The stem crosses the ruler's label band to the line, as one more tick
          in the mark's colour. */}
      <div data-testid="timeline-blade-flag" className="absolute inset-x-0"
        style={{ top: TIME_MARK_FLAG_TOP_PX - RULER_HEIGHT_PX, height: RULER_HEIGHT_PX - TIME_MARK_FLAG_TOP_PX, backgroundColor: color }}>
        <TimeMarkFlag label={label} flip={flip} borderColor={`${color}80`} textClassName="text-amber-100" />
      </div>
    </div>
  );
}

function sameSpans(a: readonly CutSpan[], b: readonly CutSpan[]): boolean {
  return a.length === b.length && a.every((s, i) => {
    const t = b[i];
    return t !== undefined && s.layerId === t.layerId && s.topPx === t.topPx && s.heightPx === t.heightPx;
  });
}
