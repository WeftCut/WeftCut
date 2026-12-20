import { useLayoutEffect, useRef } from "react";
import type { AnchorFrame } from "../render/timeProjection";
import {
  localPlayheadIn,
  subscribeLocalPlayhead,
} from "../state/playheadProjection";
import { playheadFrameShadowPx, timeMarkBoxPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";

const HEAD_WIDTH_PX = 12;
const HEAD_HEIGHT_PX = 13;

/** A Time mark in `TimeMarkOverlay`, so the head, line and frame shadow are
 * painted once for the whole shell. Playback mutates this leaf's DOM directly
 * without rendering the track tree.
 *
 * The moment is projected into this composition using its already-resolved
 * anchor. An off-screen Group draws nothing (ADR 0053). */
export function TimelinePlayhead({
  compositionId, anchorFrame, pxPerSec, fpsNum, fpsDen, visible,
}: {
  compositionId: string | null;
  anchorFrame: AnchorFrame | null;
  pxPerSec: number;
  fpsNum: number;
  fpsDen: number;
  visible: boolean;
}) {
  const lineRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const dpr = useDevicePixelRatio();
  useLayoutEffect(() => {
    if (!visible) return;
    return subscribeLocalPlayhead(compositionId, anchorFrame, (tUs) => {
      if (lineRef.current) lineRef.current.style.display = tUs === null ? "none" : "block";
      if (tUs === null) return;
      const box = timeMarkBoxPx(tUs, pxPerSec, dpr);
      if (lineRef.current) {
        lineRef.current.style.left = `${box.left}px`;
        lineRef.current.style.width = `${box.width}px`;
      }
      if (shadowRef.current) {
        const shadow = playheadFrameShadowPx(tUs, fpsNum, fpsDen, pxPerSec);
        shadowRef.current.style.display = shadow ? "block" : "none";
        if (shadow) {
          shadowRef.current.style.left = `${shadow.leftPx - box.left}px`;
          shadowRef.current.style.width = `${shadow.widthPx}px`;
        }
      }
    });
  }, [anchorFrame, compositionId, pxPerSec, fpsNum, fpsDen, visible, dpr]);
  const firstPaintUs = localPlayheadIn(compositionId, anchorFrame);
  const firstBox = timeMarkBoxPx(firstPaintUs ?? 0, pxPerSec, dpr);
  return (
    <div
      ref={lineRef}
      data-testid="timeline-playhead"
      className="absolute inset-y-0"
      style={{
        left: firstBox.left,
        width: firstBox.width,
        display: firstPaintUs === null ? "none" : undefined,
      }}
    >
      <div
        ref={shadowRef}
        data-testid="timeline-playhead-frame-shadow"
        className="absolute inset-y-0 border-r border-red-400/25 bg-red-500/[0.08]"
        style={{ display: "none" }}
      />
      {/* Stem starts at `top-0.5` behind the head so the outer wrapper spans
          the full shell height without poking above the head over ruler ranges. */}
      <div className="absolute inset-x-0 bottom-0 top-0.5 rounded-[1px] bg-red-500 shadow-[0_0_0_0.5px_rgba(0,0,0,0.55)]" />
      <div data-testid="timeline-playhead-head" className="absolute top-0 h-4 w-0">
        <svg
          data-testid="timeline-playhead-head-shape"
          width={HEAD_WIDTH_PX}
          height={HEAD_HEIGHT_PX}
          viewBox="0 0 12 13"
          aria-hidden="true"
          className="absolute top-0.5 block"
          style={{ left: (firstBox.width - HEAD_WIDTH_PX) / 2 }}
        >
          <path
            d="M2 0 H10 Q12 0 12 2 V6.2 L6 12.5 L0 6.2 V2 Q0 0 2 0 Z"
            fill="var(--color-red-500)"
          />
          <line
            x1="2"
            y1="0.75"
            x2="10"
            y2="0.75"
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1"
          />
        </svg>
      </div>
    </div>
  );
}
