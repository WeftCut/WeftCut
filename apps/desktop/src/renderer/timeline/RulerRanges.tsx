import type React from "react";
import { getCommand } from "../commands/registry";
import { useComposition } from "../state/projectStore";
import { hoverRangeTarget, namesRange, rangeKey, selectRange, useReviewFocus } from "../agent/reviewFocus";
import { useCompositionChangeRanges, useRangeMarkLabel } from "../agent/reviewStore";
import { useAgentActivity } from "../agent/activityStore";
import { uiPixels, uiScaled, useUiScale } from "../settings/layoutTheme";
import { UI_METRICS } from "../settings/uiMetrics";
import { rangeSync } from "../../shared/review";
import { timeMarkGlyphLeftPx } from "./geometry";
import { useDevicePixelRatio } from "./hooks/useDprVersion";

/// The narrowest desync range, in baseline px, that still holds its ⇄ beside
/// the onset tick; a narrower one keeps the tick alone.
const SYNC_GLYPH_MIN_PX = 14;

/// The changed ranges (ADR 0169) on the ruler: where the film plays
/// differently from the review baseline, each stretch of the clock washed in
/// its class hue with that hue along the ruler's foot, and a cut point as a ▼
/// down to the foot where baseline content was taken out and what followed
/// closed up — the cut mark's shape on the track lanes below. The ▼ sits on
/// the Time mark at its point (`timeMarkGlyphLeftPx`), so the focus's line
/// under it and the playhead parked there share its centre.
///
/// On the ruler because a range is a stretch of the film's clock, not an item
/// beside the tacks: the Review lane stays the agent's notes, and has its own
/// switch. The ranges follow the Changes switch (`changesShown`) — but the
/// focused range, or each one the focused change makes differ, shows with it
/// off: it was asked for. A change points only at the ranges it makes differ
/// (`namesRange`), never at every range its clip plays across.
///
/// The ruler is the sole scrub surface and stays one: a press here scrubs as
/// it would on the bare ruler, so a range never takes the place the user
/// meant to seek to. The hover names the range; a double press focuses the
/// range itself (`selectRange`) and shows its rows. A right press focuses it
/// too before the ruler's menu opens, so the menu's changed-range rows act on
/// the range pressed.
///
/// A range out of sync (`rangeSync`) marks its onset with a tick and ⇄, since
/// where it starts is the thing to look at; one only out of sync, with no
/// bound sync broken, is drawn as that one fact — a dashed foot, not a wash
/// of changed content.
///
/// A sibling of the ruler strip, not a child: the strip's direct children are
/// its ticks (see the landmine in `TimelineRuler`).
export function RulerRanges({
  compositionId,
  pxPerSec,
  onScrub,
  onContextMenu,
}: {
  compositionId: string | null;
  pxPerSec: number;
  onScrub: (event: React.PointerEvent) => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  const shown = useAgentActivity((s) => s.changesShown);
  const resolvedId = useComposition(compositionId)?.id ?? null;
  const all = useCompositionChangeRanges(resolvedId);
  const label = useRangeMarkLabel();
  const focus = useReviewFocus((s) => s.focus);
  const open = useReviewFocus((s) => (s.focus?.kind === "range" ? s.range : null));
  const hover = useReviewFocus((s) => s.hover);
  useUiScale(); // the ⇄'s room and the ▼'s size
  const dpr = useDevicePixelRatio();
  // A focused range by where it is now, not by the key it was selected under.
  const focusTarget = focus?.kind === "range" ? (open === null ? null : { kind: "range" as const, id: rangeKey(open) }) : focus;
  const hoverTarget = hoverRangeTarget(hover, open);
  const ranges = shown ? all : all.filter((m) => namesRange(focusTarget, m.range));
  if (ranges.length === 0) return null;
  const cutMark = UI_METRICS.timeline.review.rulerCutMark;
  const [cutWidth, cutHeight] = [uiPixels(cutMark.width), uiPixels(cutMark.height)];
  return (
    <div className="pointer-events-none absolute inset-0 z-[4] overflow-hidden">
      {ranges.map((m) => {
        const x = (m.tStartUs / 1_000_000) * pxPerSec;
        const w = ((m.tEndUs - m.tStartUs) / 1_000_000) * pxPerSec;
        const sync = m.cut ? undefined : rangeSync(m.range);
        const selected = namesRange(focusTarget, m.range);
        return (
          <div
            key={m.key}
            data-testid="timeline-ruler-range"
            data-change-class={m.cls}
            data-cut={m.cut || undefined}
            data-seen={m.range.seen || undefined}
            data-selected={selected || undefined}
            data-hovered={namesRange(hoverTarget, m.range) || undefined}
            data-sync={sync}
            title={label(m)}
            className={`ruler-range ruler-range-${m.cls}`}
            style={m.cut
              ? { left: timeMarkGlyphLeftPx(m.tStartUs, pxPerSec, dpr, cutWidth), borderLeftWidth: cutWidth / 2, borderRightWidth: cutWidth / 2, borderTopWidth: cutHeight }
              : { left: x, width: Math.max(2, w) }}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (e.button === 0) onScrub(e);
            }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              selectRange(m.range);
              void getCommand("openAgentPanel")?.run();
            }}
            onContextMenu={(e) => {
              selectRange(m.range);
              onContextMenu(e);
            }}
          >
            {sync !== undefined && w >= uiScaled(SYNC_GLYPH_MIN_PX) && (
              <span aria-hidden="true" className="ruler-range-sync-glyph">⇄</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
