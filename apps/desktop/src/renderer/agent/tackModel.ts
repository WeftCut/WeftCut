// Renderer-side reading of tacks (ADR 0115): grouping for the Tacks tab, the
// set a timeline surface paints, and the marker a tack converts into. Pure —
// the store reads and IPC live in `tackActions.ts`.
import { useMemo } from 'react'
import type { AgentActivitySnapshot, AgentWorkSession, TackView } from '../../shared/agent-activity'
import type { MarkerAnchorArg } from '../ipc'
import { useAgentActivity } from './activityStore'
import { USER_TACK_GROUP, tackGroupOf } from './expansion'

export interface TackGroup {
  /** Expansion key (`tackGroupKey`). */
  key: string
  /** `tackGroupOf` its tacks. */
  id: string | null
  /** The user's own tacks. */
  user: boolean
  /** The work session, while activity still retains it; null for the user's
   *  tacks, tacks made outside a session, or of a session whose record has
   *  been dropped. */
  session: AgentWorkSession | null
  tacks: TackView[]
}

/** Placed tacks first, in timeline order per composition; unplaced ones after,
 *  in creation order (the input order, which `sort` keeps for ties). */
function byPlacement(a: TackView, b: TackView): number {
  if (a.t_us === null || b.t_us === null) return (a.t_us === null ? 1 : 0) - (b.t_us === null ? 1 : 0)
  if (a.composition_id !== b.composition_id) return 0
  return a.t_us - b.t_us
}

/** Tacks grouped as `tackGroupOf` lists them: the user's own first, then
 *  an agent's by the work session that created them, in order of their first
 *  tack. */
export function groupTacks(tacks: readonly TackView[], sessions: readonly AgentWorkSession[], groupKey: (group: string | null) => string): TackGroup[] {
  const groups = new Map<string | null, TackGroup>()
  for (const t of tacks) {
    const id = tackGroupOf(t)
    let g = groups.get(id)
    if (!g) {
      const user = id === USER_TACK_GROUP
      g = { key: groupKey(id), id, user, session: user ? null : sessions.find(s => s.id === id) ?? null, tacks: [] }
      groups.set(id, g)
    }
    g.tacks.push(t)
  }
  const ordered = [...groups.values()].sort((a, b) => Number(b.user) - Number(a.user))
  return ordered.map(g => ({ ...g, tacks: [...g.tacks].sort(byPlacement) }))
}

/** Open tacks placed on `compositionId`'s timeline right now, outdated ones
 *  included — what a timeline surface paints. Resolved and dismissed ones, and
 *  those whose composition is gone, are listed in the panel only. */
export function paintableTacks(tacks: readonly TackView[], compositionId: string | null): TackView[] {
  if (compositionId === null) return []
  return tacks.filter(t => t.status === 'open' && t.composition_id === compositionId && t.t_us !== null)
}

const NO_TACKS: TackView[] = []
export function useCompositionTacks(compositionId: string | null): TackView[] {
  const tacks = useAgentActivity(s => s.snapshot?.tacks ?? NO_TACKS)
  return useMemo(() => paintableTacks(tacks, compositionId), [tacks, compositionId])
}

/** Whether the editor timeline holds its Review lane: the Tacks switch is on and
 *  this project opening has had agent review material — a work session or a
 *  tack of any status.
 *
 *  Deliberately NOT "has open tacks": the row is the ruler family's and adding
 *  one reflows every track below it. Keyed to open or visible tacks, it would
 *  come and go as an agent resolved its last tack or anchored one onto a clip
 *  that slid out of view — a reflow nobody asked for, mid-edit. A work session
 *  begins before the agent's first edit and switches the app to agent mode, so
 *  in practice the row appears while the editor is not on screen, and stays
 *  until the Tacks switch turns it off or another project is opened. Tacks
 *  only: the changes' marks have their own switch (`changesShown`). */
export function reviewLaneExists(tacksShown: boolean, snapshot: Pick<AgentActivitySnapshot, 'sessions' | 'tacks'> | null): boolean {
  return tacksShown && snapshot !== null && (snapshot.sessions.length > 0 || snapshot.tacks.length > 0)
}

export function useReviewLaneExists(): boolean {
  return useAgentActivity(s => reviewLaneExists(s.tacksShown, s.snapshot))
}

/** Open tack ranges merged into disjoint spans, and the instants of point
 *  tacks no span covers — what a strip too thin to pack chips paints at ONE
 *  opacity, so overlapping tacks never darken into a colour of their own. Both
 *  in time order; touching ranges merge. */
export function tackCoverage(tacks: readonly Pick<TackView, 't_us' | 'end_t_us'>[]): { spans: Array<[number, number]>; points: number[] } {
  const ranges: Array<[number, number]> = []
  const points = new Set<number>()
  for (const t of tacks) {
    if (t.t_us === null) continue
    if (t.end_t_us !== null && t.end_t_us > t.t_us) ranges.push([t.t_us, t.end_t_us])
    else points.add(t.t_us)
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const spans: Array<[number, number]> = []
  for (const [start, end] of ranges) {
    const last = spans.at(-1)
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end)
    else spans.push([start, end])
  }
  // A point inside a span is already covered; painted again it would be one
  // more layer of the same hue, the very stacking this exists to avoid.
  const covered = (t: number) => spans.some(([start, end]) => start <= t && t <= end)
  return { spans, points: [...points].filter(t => !covered(t)).sort((a, b) => a - b) }
}

/** The panel's line for whose move it is on an open tack, as an i18n key:
 *  waiting on an agent, with whether one has read the user's last message;
 *  or waiting on the user once an agent has replied. Null when there is
 *  nothing to say — closed, or an agent's tack nobody has answered, whose
 *  being open already says it waits on the user. */
export function tackMoveKey(t: Pick<TackView, 'awaiting' | 'replies' | 'seen_at'>): string | null {
  if (t.awaiting === 'agent') {
    // The last message is the user's: the opening only when nobody replied.
    const last = t.replies.length > 0 ? t.replies[t.replies.length - 1]!.seen_at : t.seen_at
    return last === null ? 'tacks.awaiting_agent_unseen' : 'tacks.awaiting_agent_seen'
  }
  if (t.awaiting === 'user' && t.replies.length > 0) return 'tacks.awaiting_user'
  return null
}

/** Why a tack cannot be located or converted, as an i18n key — or null when
 *  it can. Only a tack whose composition is gone has no place. */
export function tackUnplacedReason(t: TackView): string | null {
  return t.t_us === null ? 'tacks.unplaced_hint' : null
}

/** The `add_marker` a tack converts into: its place, its label and body as the
 *  marker's label and note, and — when the clip its range follows starts at
 *  the tack's start and has a source window — that clip's source instant, so the marker follows the
 *  clip as the tack did (a marker anchors one instant; its region end stays
 *  timeline time). Free otherwise. Null when the tack has no place. */
export function tackMarkerArgs(t: TackView): {
  compositionId: string; tUs: number; endTUs: number | null; label: string; note: string; anchor: MarkerAnchorArg | null
} | null {
  if (t.composition_id === null || t.t_us === null) return null
  const f = t.follows
  const anchor: MarkerAnchorArg | null = f === null || f.src_us === undefined || f.t_us !== t.t_us ? null
    : { layer: f.layer_id, src_us: f.src_us, ...(f.src_fraction ? { src_fraction: f.src_fraction } : {}) }
  return { compositionId: t.composition_id, tUs: t.t_us, endTUs: t.end_t_us, label: t.label, note: t.body, anchor }
}
