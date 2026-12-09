// Where a pointer points on a timeline, for the gestures that place a tack's
// range: the `N` drag (`TackDragOverlay`) and the ends of the draft's range
// (`TackMarks`). Both read the time the same way, so an end dragged later
// lands where the same pointer would have put it in the first drag.
import type { RefObject } from "react";

import type { LinkSummary, TrackSummary } from "../ipc";
import { snapFrameRound } from "../frames";
import { modKeyHeld } from "../platform";
import { playheadClockUs } from "../state/playheadProjection";
import { resolveTimelineTimeSnap } from "./snapping";

/** What a Panel knows that turns a pointer x into a time on its axis. */
export interface TackPointerSource {
  /// `timeline-canvas`: x = 0 is t = 0 on this Panel's axis. Read at each
  /// event, so a view scrolled mid-gesture keeps the time under the pointer.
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

/** The frame under the pointer, pulled onto a snap target in reach unless the
 *  platform modifier is held. Null while the Panel has no layout. */
export function tackTimeAt(
  src: TackPointerSource,
  compositionId: string,
  e: { clientX: number; ctrlKey: boolean; metaKey: boolean },
): { timeUs: number; snapped: boolean } | null {
  const canvas = src.canvasRef.current;
  if (canvas === null || !(src.pxPerSec > 0)) return null;
  const rawUs = Math.max(0, Math.round(((e.clientX - canvas.getBoundingClientRect().left) / src.pxPerSec) * 1_000_000));
  const res = resolveTimelineTimeSnap({
    timeUs: snapFrameRound(rawUs, src.fpsNum, src.fpsDen),
    visibleTracks: src.snapTracks,
    links: src.links,
    linkByLayerId: src.linkByLayerId,
    currentTimeUs: playheadClockUs(compositionId),
    fpsNum: src.fpsNum,
    fpsDen: src.fpsDen,
    pxPerSec: src.pxPerSec,
    enabled: src.snapEnabled && !modKeyHeld(e),
    strengthPx: src.snapStrengthPx,
  });
  return { timeUs: res.timeUs, snapped: res.boundaryUs !== null };
}
