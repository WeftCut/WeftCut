// In/out range glyphs: a shared `[ ]` silhouette with the active side at full
// contrast and the opposite bracket dimmed, plus a crossed pair for clear.

import type { ReactNode, SVGProps } from "react";

/** Vertical span shared across all three glyphs so they share one optical box. */
const SPINE = { top: 4, bottom: 20 } as const;

/** Tighter corner radius than a closed box so the brackets read as sharp NLE
 *  range edges rather than wide C-shapes. */
const CORNER = 1;

/** Bracket spines placed near the outer edges so all three buttons share the
 *  same `[ ]` bounding box. */
const LEFT_SPINE = 4.5;
const RIGHT_SPINE = 19.5;

/** Foot length for Mark In / Mark Out; Clear shortens slightly to hold a crisp
 *  gap around the centre cross at 16 px. */
const MARK_FOOT = 4.5;
const CLEAR_FOOT = 4;

/** Dimmed opposite bracket on Mark In / Mark Out gives each button the full
 *  range context without competing with the active side. */
const INACTIVE_BRACKET_OPACITY = 0.28;

/** Dimmed pair behind the Clear cross so the deletion mark leads at 16 px. */
const CLEAR_BRACKET_OPACITY = 0.5;

/** Diagonal extent of the Clear cross, sized for clearance from the bracket
 *  feet at 16 px. */
const CROSS = { min: 9.5, max: 14.5 } as const;

type GlyphProps = { size?: number | string } & Omit<
  SVGProps<SVGSVGElement>,
  "size"
>;

function bracketPath(side: "left" | "right", spine: number, foot: number) {
  return side === "left"
    ? `M${spine + foot} ${SPINE.top} H${spine + CORNER} a${CORNER} ${CORNER} 0 0 0 -${CORNER} ${CORNER} V${SPINE.bottom - CORNER} a${CORNER} ${CORNER} 0 0 0 ${CORNER} ${CORNER} H${spine + foot}`
    : `M${spine - foot} ${SPINE.top} H${spine - CORNER} a${CORNER} ${CORNER} 0 0 1 ${CORNER} ${CORNER} V${SPINE.bottom - CORNER} a${CORNER} ${CORNER} 0 0 1 -${CORNER} ${CORNER} H${spine - foot}`;
}

/**
 * Wraps `children` in a 24-unit lucide-compatible `<svg>`.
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

/** `[` active, `]` dimmed — range opens here. */
export const MarkInIcon = glyph(
  <>
    <path d={bracketPath("left", LEFT_SPINE, MARK_FOOT)} />
    <path
      d={bracketPath("right", RIGHT_SPINE, MARK_FOOT)}
      strokeOpacity={INACTIVE_BRACKET_OPACITY}
    />
  </>,
  "MarkInIcon",
);

/** `]` active, `[` dimmed — range closes here. */
export const MarkOutIcon = glyph(
  <>
    <path
      d={bracketPath("left", LEFT_SPINE, MARK_FOOT)}
      strokeOpacity={INACTIVE_BRACKET_OPACITY}
    />
    <path d={bracketPath("right", RIGHT_SPINE, MARK_FOOT)} />
  </>,
  "MarkOutIcon",
);

/** `[ × ]` — deletes both range marks. */
export const ClearRangeIcon = glyph(
  <>
    <path
      d={bracketPath("left", LEFT_SPINE, CLEAR_FOOT)}
      strokeOpacity={CLEAR_BRACKET_OPACITY}
    />
    <path
      d={bracketPath("right", RIGHT_SPINE, CLEAR_FOOT)}
      strokeOpacity={CLEAR_BRACKET_OPACITY}
    />
    <path d={`M${CROSS.min} ${CROSS.min} L${CROSS.max} ${CROSS.max}`} />
    <path d={`M${CROSS.max} ${CROSS.min} L${CROSS.min} ${CROSS.max}`} />
  </>,
  "ClearRangeIcon",
);
