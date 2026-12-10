// PROTOTYPE — throwaway, see `landingProto.ts`. The ruler-edge chip and the
// bar that switches variants; the bar is not part of the design under review.
import { useEffect } from "react";

import { useComposition } from "../state/projectStore";
import { timelineScrollKey, useTimelineScrollStore } from "../state/timelineScrollStore";
import { headerColumnPx } from "../timeline/geometry";
import type { EntityKey } from "../../shared/review";
import { useAgentActivity } from "./activityStore";
import {
  land, LANDING_VARIANT_NAMES, LANDING_VARIANTS, markSeen, setChipMode, setLandingVariant, useLanding,
} from "./landingProto";
import { selectRange } from "./reviewFocus";
import type { ReviewRangeMark } from "./reviewHighlight";
import { selectHighlight, useCompositionChangeRanges, useRangeMarkLabel, useReview } from "./reviewStore";

/// The chips at the ruler's two ends: an agent's edit landed in a changed
/// range that lies outside the visible stretch, on that side. One per side,
/// naming the client; a press focuses the nearest such range, which scrolls
/// it into view and never seeks. A range that comes on screen is seen and
/// stops counting. Says no count: the panel's range bar owns that (ADR 0169).
export function LandingEdgeChips({
  compositionId, pxPerSec, viewportWidthPx,
}: { compositionId: string | null; pxPerSec: number; viewportWidthPx: number }) {
  // The overlay alone, as the clip marks are gated: the ruler's own ranges
  // wait for a work session or a tack (`reviewLaneExists`), and an agent that
  // edits without a session still lands.
  const overlay = useAgentActivity((s) => s.reviewOverlay);
  const resolvedId = useComposition(compositionId)?.id ?? null;
  const ranges = useCompositionChangeRanges(overlay ? resolvedId : null);
  const unseen = useLanding((s) => s.unseen);
  const landed = unseen.size === 0 ? [] : ranges.filter((m) => !m.user && m.range.change_ids.some((id) => unseen.has(id)));
  if (landed.length === 0) return null;
  return <Chips compositionId={compositionId} landed={landed} unseen={unseen} pxPerSec={pxPerSec} viewportWidthPx={viewportWidthPx} />;
}

/// Apart from its parent so the scroll offset is subscribed to only while
/// some landed range is unseen.
function Chips({
  compositionId, landed, unseen, pxPerSec, viewportWidthPx,
}: {
  compositionId: string | null;
  landed: readonly ReviewRangeMark[];
  unseen: ReadonlySet<EntityKey>;
  pxPerSec: number;
  viewportWidthPx: number;
}) {
  const scrollLeft = useTimelineScrollStore((s) => s.scrollLeftPx[timelineScrollKey(compositionId)] ?? 0);
  const client = useLanding((s) => s.client) ?? "agent";
  const label = useRangeMarkLabel();
  const px = (us: number) => (us / 1_000_000) * pxPerSec;
  const viewRight = scrollLeft + viewportWidthPx;
  const before = landed.filter((m) => Math.max(px(m.tEndUs), px(m.tStartUs) + 2) <= scrollLeft);
  const after = landed.filter((m) => px(m.tStartUs) >= viewRight);
  const inView = landed.filter((m) => !before.includes(m) && !after.includes(m));
  const seenKeys = inView.flatMap((m) => m.range.change_ids.filter((id) => unseen.has(id))).join("|");
  useEffect(() => {
    if (seenKeys !== "") markSeen(seenKeys.split("|") as EntityKey[]);
  }, [seenKeys]);
  const left = before.at(-1);
  const right = after[0];
  if (left === undefined && right === undefined) return null;
  const chip = (m: ReviewRangeMark, side: "left" | "right") => (
    <button
      type="button"
      data-testid="landing-edge-chip"
      data-side={side}
      data-change-class={m.cls}
      title={label(m)}
      className="landing-edge-chip"
      style={side === "left" ? { left: 4 } : { right: 4 }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        selectRange(m.range, null, false);
      }}
    >
      {side === "left" ? `← ${client}` : `${client} →`}
    </button>
  );
  return (
    <div className="landing-edge-chips" style={{ left: headerColumnPx() }}>
      {left !== undefined && chip(left, "left")}
      {right !== undefined && chip(right, "right")}
    </div>
  );
}

/// The prototype's own bar: which entrance plays, whether the chip times out,
/// and Replay — the last landing again where its clips still wear a mark,
/// else every clip the review marks at full weight as if one edit had named
/// them all. With nothing marked there is nothing to replay.
export function LandingProtoBar() {
  const variant = useLanding((s) => s.variant);
  const chip = useLanding((s) => s.chip);
  const last = useLanding((s) => s.last);
  const playing = useLanding((s) => s.layers.size);
  const step = (by: number) => {
    const i = LANDING_VARIANTS.indexOf(variant);
    setLandingVariant(LANDING_VARIANTS[(i + by + LANDING_VARIANTS.length) % LANDING_VARIANTS.length]!);
  };
  const replay = () => {
    const h = selectHighlight(useReview.getState());
    const marked = new Set([...[...h.layers.keys()].filter((id) => h.layerWeights.get(id) === "full"), ...h.ghosts.map((g) => g.layerId)]);
    const again = last?.refs.filter((r) => marked.has(r.id)) ?? [];
    if (again.length > 0) return land(last!.client, again);
    land("Claude Code", [...marked].map((id) => ({ kind: "Layer", id })));
  };
  return (
    <div className="landing-proto-bar" data-testid="landing-proto-bar">
      <span className="landing-proto-tag">PROTOTYPE</span>
      <button type="button" onClick={() => step(-1)} aria-label="Previous variant">◀</button>
      <span className="landing-proto-name">{LANDING_VARIANT_NAMES[variant]}</span>
      <button type="button" onClick={() => step(1)} aria-label="Next variant">▶</button>
      <button type="button" onClick={() => setChipMode(chip === "sticky" ? "timed" : "sticky")}>
        chip: {chip === "sticky" ? "until seen" : "6 s"}
      </button>
      <button type="button" onClick={replay}>Replay</button>
      <span className="landing-proto-state">
        {last === null ? "no landing yet" : `last: ${last.client} · ${last.refs.length} named`} · playing {playing}
      </span>
    </div>
  );
}
