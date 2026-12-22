// A recording being placed on the timeline, as the target composition's
// timeline shows it while it runs (docs/features.md § Recording): the insert
// line while it counts down, then a view-only row at the top that grows with
// the recorded time. Nothing here is in the project; the clip is committed when
// the file is in the media pool (`recordingStore.ts`).
import { useId, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { recordedMs } from "../../shared/recording";
import { useRecordingStore, type RecordingPlacing } from "../recording/recordingStore";
import { useDevicePixelRatio } from "./hooks/useDprVersion";
import { RULER_HEIGHT_PX, layerSliceRect, timeMarkBoxPx, timeMarkLeftPx, trackHeightPx } from "./geometry";

/// The take placed on `compositionId`, or null; one reference for the whole take.
function usePlacingOn(compositionId: string | null): RecordingPlacing | null {
  return useRecordingStore((s) => (s.placing !== null && s.placing.compositionId === compositionId ? s.placing : null));
}

/** Where the take will start, while it counts down and starts: a 2 px insert
 * line with the seconds left on a tag in the ruler. A Time mark in
 * `TimeMarkOverlay`. */
export function RecordingInsertMark({ compositionId, pxPerSec }: { compositionId: string | null; pxPerSec: number }) {
  const { t } = useTranslation();
  const placing = usePlacingOn(compositionId);
  const armed = useRecordingStore((s) => s.phase === "counting" || s.phase === "starting");
  const countdown = useRecordingStore((s) => s.countdown);
  const dpr = useDevicePixelRatio();
  if (!placing || !armed) return null;
  const box = timeMarkBoxPx(placing.startUs, pxPerSec, dpr);
  return (
    <div data-testid="recording-insert-mark" aria-hidden="true" className="absolute inset-y-0" style={{ left: box.left, width: 2 }}>
      <div className="absolute inset-0 bg-[var(--success)]" />
      {countdown !== null && (
        <span
          className="absolute left-0 top-0.5 flex items-center whitespace-nowrap bg-[var(--success)] px-1 font-mono text-[length:var(--font-size-micro)] font-bold leading-none text-[var(--surface-sunken)]"
          style={{ height: RULER_HEIGHT_PX - 4 }}
        >
          {t("recording.countdown_seconds", { seconds: countdown })}
        </span>
      )}
    </div>
  );
}

/** The growing row at the top of the target composition's track list: header
 * with the recording light and the take's name, body with trailing ticks and a
 * 2 px leading edge. A video band when it records a picture, a sound band when
 * its sound will land, split as a fresh track holding both is.
 *
 * PERFORMANCE: the row renders when the take starts, pauses, resumes or
 * finishes; its width follows the recorded time from one animation-frame loop
 * that writes the style only when the whole-pixel width changes, so the track
 * tree never renders for it. */
export function RecordingPlaceholderRow({
  compositionId, headerColPx, widthPx, pxPerSec, visible,
}: {
  compositionId: string | null;
  headerColPx: number;
  widthPx: number;
  pxPerSec: number;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const placing = usePlacingOn(compositionId);
  const clock = useRecordingStore((s) => s.clock);
  const growing = useRecordingStore((s) => s.phase === "recording");
  const shown = useRecordingStore((s) => s.phase === "recording" || s.phase === "finishing");
  const bodyRef = useRef<HTMLDivElement>(null);
  // An SVG `url(#…)` reference takes no punctuation, which React's ids carry.
  const tickId = `recording-ticks-${useId().replace(/[^\w-]/g, "")}`;

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !clock) return;
    let drawn = -1;
    const draw = () => {
      const px = Math.max(2, Math.round((recordedMs(clock, Date.now()) / 1000) * pxPerSec));
      if (px !== drawn) body.style.width = `${px}px`;
      drawn = px;
    };
    draw();
    // Paused or saving, the width holds; a hidden Panel draws once when shown.
    if (!growing || clock.pausedAt !== null || !visible) return;
    let frame = requestAnimationFrame(function tick() {
      draw();
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [clock, growing, shown, pxPerSec, visible, placing]);

  if (!placing || !shown || !clock) return null;
  const paused = clock.pausedAt !== null;
  const name = placing.name ?? t("recording.take_untitled");
  const height = trackHeightPx();
  const bands = placing.video && placing.sound ? (["top", "bottom"] as const) : (["full"] as const);
  const majorPx = pxPerSec;
  const halfPx = Math.round(pxPerSec / 2);
  return (
    <div
      data-testid="recording-placeholder"
      data-paused={paused || undefined}
      inert
      className="pointer-events-none relative grid shrink-0"
      style={{ gridTemplateColumns: `${headerColPx}px ${widthPx}px`, height }}
    >
      <div className="sticky left-0 z-10 flex items-center gap-1.5 border-r border-border bg-card px-2">
        <span className="recording-dot" data-state={paused ? "paused" : "recording"} />
        <span className="min-w-0 flex-1 truncate text-[length:var(--font-size-caption)] font-medium text-foreground" title={name}>{name}</span>
      </div>
      <div className="relative">
        <div ref={bodyRef} className="absolute inset-y-0" style={{ left: Math.round(timeMarkLeftPx(placing.startUs, pxPerSec)) }}>
          {bands.map((band) => {
            const rect = layerSliceRect(height, band);
            return (
              <div
                key={band}
                className={`absolute inset-x-0 overflow-hidden rounded-l-[var(--radius-card)] border border-r-2 bg-surface-raised/75 ${paused ? "border-border-soft border-r-muted-foreground" : "border-white/15 border-r-[var(--success)]"}`}
                style={{ top: rect.top, height: rect.height }}
              >
                {/* Trailing ticks: a line each second, a short one each half second, from the take's start. */}
                {majorPx >= 4 && (
                  <svg className={`absolute inset-0 size-full ${paused ? "opacity-50" : ""}`} aria-hidden="true">
                    <defs>
                      <pattern id={`${tickId}-${band}`} width={majorPx} height={rect.height} patternUnits="userSpaceOnUse">
                        <rect x={majorPx - 1} y={rect.height - 10} width={1} height={10} fill="rgba(255,255,255,0.28)" />
                        <rect x={majorPx - 1} y={0} width={1} height={4} fill="rgba(255,255,255,0.22)" />
                        {halfPx >= 4 && <rect x={halfPx - 1} y={rect.height - 5} width={1} height={5} fill="rgba(255,255,255,0.14)" />}
                      </pattern>
                    </defs>
                    <rect width="100%" height="100%" fill={`url(#${tickId}-${band})`} />
                  </svg>
                )}
                {band !== "bottom" && (
                  <span className={`relative flex h-full items-center whitespace-nowrap px-2 text-[length:var(--font-size-caption)] font-medium ${paused ? "text-muted-foreground" : "text-foreground"}`}>
                    {name}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
