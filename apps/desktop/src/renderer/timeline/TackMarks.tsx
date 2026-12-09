// The tack's Time marks in `TimeMarkOverlay`: what the armed `N` drag points
// at (`TackDragOverlay` takes the pointer, `tackCompose` carries the preview),
// and the new-tack draft's range, held until the draft is sent or dropped. The
// draft card points at that range (`agent/TackComposeCard`). The only parts
// that take the pointer are the grips on the draft's ends.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { formatTimecode } from "../frames";
import {
  focusTackComposeWords,
  registerTackDraftAnchor,
  setTackComposeRange,
  useTackComposeStore,
  useTackDragArmed,
  useTackDragPreview,
  type TackDragPreview,
  type TackPlace,
} from "../agent/tackCompose";
import { RULER_HEIGHT_PX, timeMarkBoxPx, timeRangeBoxPx, timeRangeEdgesPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";
import { SNAP_TARGET_COLOR } from "./TimelineSnapGuide";
import { TIME_MARK_FLAG_TOP_PX, TimeMarkFlag } from "./TimeMarkFlag";
import { tackTimeAt, type TackPointerSource } from "./tackPointerTime";

/// How wide a grip on a draft end takes the pointer, centred on the end.
const GRIP_PX = 8;

export interface TackMarksProps extends TackPointerSource {
  /// The composition this Panel shows; null only before a project is open.
  compositionId: string | null;
}

export function TackMarks(props: TackMarksProps) {
  const { compositionId, pxPerSec, fpsNum, fpsDen } = props;
  const dpr = useDevicePixelRatio();
  const preview = useTackDragPreview(compositionId);
  return (
    <>
      <TackDraftRange compositionId={compositionId} pointer={props} dpr={dpr} />
      {preview !== null && <TackDragMarks preview={preview} pxPerSec={pxPerSec} fpsNum={fpsNum} fpsDen={fpsDen} dpr={dpr} />}
    </>
  );
}

interface EndDrag {
  /// The end left where it was, and the one under the pointer.
  fixedUs: number;
  movingUs: number;
  snapped: boolean;
  /// The place before the press, which Escape puts back.
  before: TackPlace;
}

/** The draft's range: a fill and a line at each end, from the ruler down.
 *  Each line is its end's grip, a few pixels wide: dragging it moves that
 *  end, and the other end stays. The ruler is left to the playhead. A grip on
 *  a clip's edge takes that edge's trim while the draft is open. */
function TackDraftRange({ compositionId, pointer, dpr }: { compositionId: string | null; pointer: TackPointerSource; dpr: number }) {
  const place = useTackComposeStore((s) => (s.place !== null && s.place.compositionId === compositionId ? s.place : null));
  const armed = useTackDragArmed();
  // An `N` drag drawing the range of a draft to replace this one: this range would
  // stack its translucent fill on the new one's, so only the new one is drawn.
  const repicking = useTackComposeStore((s) => s.preview !== null && s.preview.compositionId === compositionId && s.preview.span !== null);
  const [drag, setDrag] = useState<EndDrag | null>(null);
  const unregister = useRef<(() => void) | null>(null);
  const setBand = useCallback((el: HTMLDivElement | null) => {
    unregister.current?.();
    unregister.current = el ? registerTackDraftAnchor(el) : null;
  }, []);

  // A drag that ends any way but a release puts the range back: Escape (in the
  // capture phase, before the card reads it as "drop the draft"), the window
  // losing the focus, or `N` arming, which takes the grips away. Either way
  // the keyboard goes back to the words, as the press took it to the timeline.
  const dragging = drag !== null;
  const before = drag?.before ?? null;
  useEffect(() => {
    if (!dragging || before === null) return;
    const abort = () => {
      setTackComposeRange(before.tUs, before.endTUs ?? before.tUs);
      setDrag(null);
      focusTackComposeWords();
    };
    if (armed) return abort();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      abort();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", abort);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", abort);
    };
  }, [dragging, before, armed]);

  if (place === null) return null;
  const px = pointer.pxPerSec;
  const endUs = place.endTUs ?? place.tUs;
  // While an end moves, it is the range's `to` end, wherever it has crossed to.
  const edges = drag === null
    ? timeRangeEdgesPx(place.tUs, endUs, px, dpr)
    : timeRangeEdgesPx(drag.fixedUs, drag.movingUs, px, dpr);
  const snapped = drag?.snapped ?? false;

  const press = (end: "start" | "end") => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // No text selection or native drag. The press still hands the focus to
    // the timeline (`useFocusRegions`), as any press on it does; letting go
    // hands it back to the words.
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag(end === "start"
      ? { fixedUs: endUs, movingUs: place.tUs, snapped: false, before: place }
      : { fixedUs: place.tUs, movingUs: endUs, snapped: false, before: place });
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    const at = tackTimeAt(pointer, place.compositionId, e);
    if (at === null) return;
    setDrag({ ...drag, movingUs: at.timeUs, snapped: at.snapped });
    setTackComposeRange(drag.fixedUs, at.timeUs);
  };
  const cancel = () => {
    if (drag === null) return;
    setTackComposeRange(drag.before.tUs, drag.before.endTUs ?? drag.before.tUs);
    setDrag(null);
    focusTackComposeWords();
  };
  const release = () => {
    if (drag === null) return;
    setDrag(null);
    focusTackComposeWords();
  };

  return (
    <>
      {/* Kept while hidden: it is the card's anchor. */}
      <div
        ref={setBand}
        data-testid="timeline-tack-draft"
        className="tack-drag-range absolute bottom-0"
        style={{ top: RULER_HEIGHT_PX, ...timeRangeBoxPx(place.tUs, endUs, px, dpr), visibility: repicking ? "hidden" : undefined }}
      />
      {!repicking && [edges.from, edges.to].map((edge, i) => (
        <div
          key={i}
          data-testid="timeline-tack-draft-edge"
          data-snapped={(i === 1 && snapped) || undefined}
          className="absolute bottom-0"
          style={{ top: RULER_HEIGHT_PX, ...edge, backgroundColor: i === 1 && snapped ? SNAP_TARGET_COLOR : "var(--tack)" }}
        />
      ))}
      {/* Off while `N` is armed: a press at an old end picks a new range. A
          held grip may move off its end; its pointer capture keeps the drag. */}
      {!armed && (["start", "end"] as const).map((end) => {
        const box = timeMarkBoxPx(end === "start" ? place.tUs : endUs, px, dpr);
        return (
          <div
            key={end}
            data-testid="timeline-tack-draft-grip"
            data-end={end}
            className="pointer-events-auto absolute cursor-ew-resize"
            style={{ top: RULER_HEIGHT_PX, bottom: 0, width: GRIP_PX, left: box.left + box.width / 2 - GRIP_PX / 2 }}
            onPointerDown={press(end)}
            onPointerMove={move}
            onPointerUp={release}
            onPointerCancel={cancel}
            // After a release this finds no drag; without one, the drag ends where it is.
            onLostPointerCapture={release}
          />
        );
      })}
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

  // The line under the pointer, or at the moving end, is one element from the
  // ruler to the lane's foot: drawn in two, the part in the ruler and the part
  // below differed (the lower one was translucent, so the clips showed in it).
  const flag = edges !== null && span !== null
    ? {
        ...edges.to,
        snapped: span.toSnapped,
        flip: span.flip,
        label: hi > lo
          ? `${formatTimecode(lo, fpsNum, fpsDen)} – ${formatTimecode(hi, fpsNum, fpsDen)}`
          : formatTimecode(lo, fpsNum, fpsDen),
      }
    : hover !== null && hoverMark !== null
      ? { ...hoverMark, snapped: hover.snapped, flip: hover.flip, label: formatTimecode(hover.timeUs, fpsNum, fpsDen) }
      : null;

  const flagColor = flag?.snapped ? SNAP_TARGET_COLOR : "var(--tack)";
  const flagBorder = flag?.snapped ? `${SNAP_TARGET_COLOR}80` : "color-mix(in srgb, var(--tack) 55%, transparent)";

  return (
    <>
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
            style={{ top: TIME_MARK_FLAG_TOP_PX, bottom: 0, ...edges.from, backgroundColor: "var(--tack)" }}
          />
        </>
      )}
      {flag !== null && (
        <div
          data-testid="timeline-tack-drag-flag"
          data-snapped={flag.snapped || undefined}
          aria-hidden="true"
          className="absolute"
          style={{ top: TIME_MARK_FLAG_TOP_PX, bottom: 0, left: flag.left, width: flag.width, backgroundColor: flagColor }}
        >
          <TimeMarkFlag label={flag.label} flip={flag.flip} borderColor={flagBorder} textClassName="text-teal-100" />
        </div>
      )}
    </>
  );
}
