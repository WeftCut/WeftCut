// apps/desktop/src/main/agent/tackReview.ts
// What a tack the user opens from a changed range of the Changes tab keeps
// of that range (ADR 0195): the range as it was and the changes that made it
// play differently, frozen at creation so an agent reading the tack later
// knows which edit the user was talking about, whatever happened since.
import { rangeCauses, type Change, type ChangedRange } from '../../shared/review'
import type { TackReview, TackReviewChange } from '../../shared/agent-activity'

/** The Review state a tack's range is read from: both lists' ranges, and
 *  both lists. */
export interface ReviewLists { ranges: readonly ChangedRange[]; unreviewed: readonly Change[]; user: readonly Change[] }

/** The changed range of `lists` at `span` on composition `compositionId`, as
 *  a tack keeps it; null when none stands there (it changed since the user
 *  opened the draft). */
export function tackReviewAt(lists: ReviewLists, compositionId: string, span: { t_start_us: number; t_end_us: number }): TackReview | null {
  const r = lists.ranges.find(x => x.composition_id === compositionId && x.t_start_us === span.t_start_us && x.t_end_us === span.t_end_us)
  if (r === undefined) return null
  const agent = new Map(lists.unreviewed.map(c => [c.id, c]))
  const user = new Map(lists.user.map(c => [c.id, c]))
  const changes: TackReviewChange[] = []
  for (const id of rangeCauses(r)) {
    const c = agent.get(id) ?? user.get(id)
    if (c === undefined) continue
    changes.push({
      id, class: c.class, source: agent.has(id) ? 'agent' : 'user', details: structuredClone(c.details),
      ...(c.before_name !== undefined ? { before_name: c.before_name } : {}),
    })
  }
  return { class: r.class, t_start_us: r.t_start_us, t_end_us: r.t_end_us, t_before_start_us: r.before_start_us, t_before_end_us: r.before_end_us, changes }
}
