import { useLayoutEffect, type RefObject } from "react";
import { useDprVersion } from "./useDprVersion";

/** The track viewport's horizontal scroll range in CSS px, as Chromium holds it
 * for scrolling and for scroll timelines: the content's and the viewport's
 * widths each snapped to whole device pixels, half a pixel rounding up, from
 * layout's 1/64-pixel units. Not `scrollWidth - clientWidth`, which rounds to
 * whole CSS px and is off by up to a pixel when the device pixel ratio is not
 * 1; not the raw box difference, which is off by up to a device pixel at any
 * ratio. Either error drifts the fixed rows against the lanes in proportion to
 * the scroll offset. */
export function scrollRangeCssPx(contentCssPx: number, viewportCssPx: number, dpr: number): number {
  // Box sizes come back as floats; snap to the layout unit first so a size of
  // exactly half a device pixel is not read as just under it.
  const devicePx = (cssPx: number) => Math.round(Math.round(cssPx * dpr * 64) / 64);
  return Math.max(0, (devicePx(contentCssPx) - devicePx(viewportCssPx)) / dpr);
}

/** Keeps `--timeline-max-scroll-x` on `shell` equal to `viewport`'s scroll
 * range, which `.timeline-follow-scroll-x` (`styles/editor.css`) maps the
 * scroll timeline onto. A ResizeObserver reports every size change, a
 * fraction of a pixel included, after layout and before paint, so a zoom's new
 * width and its new range reach the same frame; the device pixel ratio, which
 * changes the snapping without changing a size, re-arms it. */
export function useScrollTimelineRange(
  shellRef: RefObject<HTMLElement | null>,
  viewportRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
): void {
  const dprVersion = useDprVersion();
  useLayoutEffect(() => {
    const shell = shellRef.current;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!shell || !viewport || !content || typeof ResizeObserver === "undefined") return;
    // Widths from the boxes, not the observer's entries: those are rounded to
    // 1/64 CSS px, too coarse to snap right when the ratio is fractional. The
    // viewport has no border, padding or visible scrollbar, so its box is its
    // scrollport.
    const observer = new ResizeObserver(() => {
      shell.style.setProperty(
        "--timeline-max-scroll-x",
        `${scrollRangeCssPx(
          content.getBoundingClientRect().width,
          viewport.getBoundingClientRect().width,
          window.devicePixelRatio,
        )}px`,
      );
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [shellRef, viewportRef, contentRef, dprVersion]);
}
