// PROTOTYPE (proto/review-ranges): the Changes tab read range first. The
// changed ranges of the timeline on screen (ADR 0169) are the list's spine;
// each holds the rows of its own changes. A change that plays differently in
// several ranges is listed in full under each, naming the others; the kinds
// every range they play in lists (a role's gain, a composition's track
// order, a Motif's files) have one section of their own; what plays
// differently nowhere on this timeline closes the list. Pure: the tab reads
// it, the store feeds it.
import type { ChangedRange, EntityKey } from '../../shared/review'
import { groupChanges, type ChangeGroup, type ChangeRow } from './changeModel'
import { isSharedChange, rangeOwnChanges } from './reviewFocus'

export interface RangeSpot {
  range: ChangedRange
  /** 1-based, in time order on the timeline on screen. */
  index: number
  /** Its own changes that have a row, in the list's row order. */
  rows: ChangeRow[]
  /** A row's change → the other spots (1-based) that list it as their own too. */
  also: ReadonlyMap<string, readonly number[]>
  /** Changes of the shared kinds it lists that its rows do not show. */
  wide: number
  /** Listed changes that play here but play the same here (`same_ids`): what
   *  changed about them is in another range. Counted, not listed. */
  same: number
}

export interface RangeLayout {
  spots: RangeSpot[]
  /** Shared-kind changes any spot lists: told once, above the spots. */
  wide: ChangeRow[]
  /** Listed changes of other timelines that no spot lists, by composition. */
  elsewhere: ChangeGroup[]
  /** Listed changes of this timeline (or of the project) that no range lists
   *  as a cause: the film plays the same for them here. */
  still: ChangeRow[]
}

const byTime = (a: ChangedRange, b: ChangedRange) => a.t_start_us - b.t_start_us || a.t_end_us - b.t_end_us

/** Lay `rows` (the tab's rows in list order) out over `ranges`, the ranges of
 *  timeline `shownId` the bands paint. */
export function layoutRanges(ranges: readonly ChangedRange[], rows: readonly ChangeRow[], shownId: string | null): RangeLayout {
  const order = new Map(rows.map((r, i) => [r.change.id, i]))
  const rowOf = new Map(rows.map(r => [r.change.id as string, r]))
  const sorted = [...ranges].sort(byTime)
  // A range's rows are the changes that make it differ: its own changes,
  // less those that only play through it. A range of nothing else keeps them.
  const causes = (r: ChangedRange) => {
    const own = rangeOwnChanges(r).filter(id => rowOf.has(id))
    const cause = own.filter(id => !r.same_ids?.includes(id))
    return cause.length > 0 ? cause : own
  }
  const ownIds = sorted.map(r => causes(r).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)))
  const spotsOf = new Map<string, number[]>()
  ownIds.forEach((ids, i) => { for (const id of ids) spotsOf.set(id, [...(spotsOf.get(id) ?? []), i + 1]) })
  const placed = new Set<string>()
  const wideIds = new Set<EntityKey>()
  const spots = sorted.map((range, i): RangeSpot => {
    const own = ownIds[i]!
    const mine = new Set<string>(own)
    let wide = 0
    for (const id of range.change_ids) {
      if (!rowOf.has(id) || !isSharedChange(id)) continue
      wideIds.add(id)
      if (!mine.has(id)) wide++
    }
    const also = new Map<string, number[]>()
    for (const id of own) {
      placed.add(id)
      const others = spotsOf.get(id)!.filter(n => n !== i + 1)
      if (others.length > 0) also.set(id, others)
    }
    const same = (range.same_ids ?? []).filter(id => rowOf.has(id) && !mine.has(id) && !isSharedChange(id)).length
    return { range, index: i + 1, rows: own.map(id => rowOf.get(id)!), also, wide, same }
  })
  for (const id of wideIds) placed.add(id)
  const wide = rows.filter(r => wideIds.has(r.change.id))
  const rest = rows.filter(r => !placed.has(r.change.id))
  const still = rest.filter(r => r.change.composition_id === null || r.change.composition_id === shownId)
  const away = rest.filter(r => r.change.composition_id !== null && r.change.composition_id !== shownId)
  const elsewhere = groupChanges(away.filter(r => r.source === 'agent').map(r => r.change), away.filter(r => r.source === 'user').map(r => r.change), null)
  return { spots, wide, elsewhere, still }
}
