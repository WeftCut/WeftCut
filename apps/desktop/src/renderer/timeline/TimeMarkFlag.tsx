/// Top of a Time mark's flag stem in the ruler. The flag keeps to the ruler's
/// label band: the ruler's ticks rise up to 8 px from its bottom edge
/// (`TimelineRuler`), and stay readable around the mark.
export const TIME_MARK_FLAG_TOP_PX = 1;
const FLAG_HEIGHT_PX = 11;

/** A Time mark's timecode in the ruler (the blade mark's cut, a tack's range):
 *  a pill hung beside the mark's stem, on its right, or on its left where the
 *  right has no room. Render it inside the stem; the stem is the owner's, as
 *  each mark runs its stem differently. */
export function TimeMarkFlag({ label, flip, borderColor, textClassName }: {
  label: string;
  flip: boolean;
  borderColor: string;
  /// The label's colour, a literal class so Tailwind sees it.
  textClassName: string;
}) {
  return (
    <div
      className={`absolute top-0 flex items-center whitespace-nowrap border bg-black/80 px-1 font-mono text-[length:var(--font-size-micro)] font-medium leading-none tabular-nums shadow-[0_1px_5px_rgba(0,0,0,0.45)] ${textClassName} ${
        flip ? "right-full rounded-l-sm border-r-0" : "left-full rounded-r-sm border-l-0"
      }`}
      style={{ height: FLAG_HEIGHT_PX, borderColor }}
    >
      {label}
    </div>
  );
}
