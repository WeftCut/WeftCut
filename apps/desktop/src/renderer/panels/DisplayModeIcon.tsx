// The track-display glyphs: A/B Roll focuses the two reserved core lanes while
// dimming the hidden outer lanes; All Tracks reveals every lane at full weight.

import type { ReactNode, SVGProps } from "react";

/** Filled-bar height and corner radius for the two A/B Roll core lanes, sized
 *  to leave a crisp gap between the pair at the strip's 16 px icon box. */
const CORE_BAR = { x: 3, width: 18, height: 3.6, rx: 1.2 } as const;

/** Dimmed outer strokes hinting that additional tracks exist outside the
 *  A/B Roll filter. Shortened from the core bars so the hierarchy survives
 *  even on low-contrast displays. */
const HIDDEN_LANE_OPACITY = 0.32;

/** Four equal-weight track rows for All Tracks. Outer rows carry a clip gap so
 *  the silhouette reads as a multi-track timeline rather than a menu stack,
 *  while the two middle rows stay continuous like the A/B core lanes. */
const ALL_TRACK_HEIGHT = 2.8;
const ALL_TRACK_RADIUS = 1;
const ALL_TRACK_CLIPS: readonly { x: number; y: number; width: number }[] = [
  { x: 3, y: 3, width: 10 },
  { x: 15, y: 3, width: 6 },
  { x: 3, y: 8.2, width: 18 },
  { x: 3, y: 13.4, width: 18 },
  { x: 3, y: 18.6, width: 13 },
  { x: 18, y: 18.6, width: 3 },
];

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

/**
 * An `<svg>` on lucide's 24-unit grid wrapping `children`.
 *
 * Called at module scope (never inside a render) so `resolveIcon` returns a
 * stable component identity across strip re-renders.
 */
function glyph(children: ReactNode, name: string) {
  const Glyph = ({ size = 24, ...rest }: GlyphProps) => (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...rest}
    >
      {children}
    </svg>
  );
  Glyph.displayName = name;
  return Glyph;
}

/** A/B Roll: two full-weight core lanes flanked by dimmed hidden tracks. */
export const DisplayModeAbRollIcon = glyph(
  <>
    <path d="M6 3.5h12" strokeOpacity={HIDDEN_LANE_OPACITY} />
    {/* Filled and stroke-less so the bars don't inherit the SVG's 2-wide stroke. */}
    <rect
      x={CORE_BAR.x}
      y={7.2}
      width={CORE_BAR.width}
      height={CORE_BAR.height}
      rx={CORE_BAR.rx}
      fill="currentColor"
      stroke="none"
    />
    <rect
      x={CORE_BAR.x}
      y={13.2}
      width={CORE_BAR.width}
      height={CORE_BAR.height}
      rx={CORE_BAR.rx}
      fill="currentColor"
      stroke="none"
    />
    <path d="M6 20.5h12" strokeOpacity={HIDDEN_LANE_OPACITY} />
  </>,
  "DisplayModeAbRollIcon",
);

/** All Tracks: four full-weight lanes with clip splits on the revealed outer tracks. */
export const DisplayModeAllTracksIcon = glyph(
  <>
    {ALL_TRACK_CLIPS.map((clip) => (
      <rect
        key={`${clip.x}-${clip.y}`}
        x={clip.x}
        y={clip.y}
        width={clip.width}
        height={ALL_TRACK_HEIGHT}
        rx={ALL_TRACK_RADIUS}
        fill="currentColor"
        stroke="none"
      />
    ))}
  </>,
  "DisplayModeAllTracksIcon",
);
