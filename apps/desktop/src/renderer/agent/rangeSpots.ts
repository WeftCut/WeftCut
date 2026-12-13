// The Changes tab read range first (ADR 0195): the changed ranges of the
// timeline on screen (ADR 0169) are the list's rows, and each holds the rows
// of the changes that make it play differently (`rangeCauses`). A change
// that does so in several ranges is listed in full under each, naming the
// others. The kinds every range they play in lists (a role's gain, a
// composition's track order, a Motif's files) have one section of their own;
// other timelines' changes, and what plays differently nowhere here, close
// the list. Pure: the tab reads it, the store feeds it.
import { isSharedChange, rangeCauses, type ChangedRange, type EntityKey } from '../../shared/review'
import type { TackView } from '../../shared/agent-activity'
import { groupChanges, type ChangeGroup, type ChangeRow } from './changeModel'

export interface RangeSpot {
  range: ChangedRange
  /** 1-based, in time order on the timeline on screen. */
  index: number
  /** Its causes that have a row, in the list's row order. */
  rows: ChangeRow[]
  /** A row's change → the other spots (1-based) it is a cause of too. */
  also: ReadonlyMap<string, readonly number[]>
}

export interface RangeLayout {
  spots: RangeSpot[]
  /** Listed changes of the shared kinds any spot plays: told once, above. */
  wide: ChangeRow[]
  /** The agent's changes of other timelines, by composition. */
  elsewhere: ChangeGroup[]
  /** The agent's changes of this timeline (or of the project) that no range
   *  has as a cause and the user sees outside playback: the film plays the
   *  same for them here. */
  still: ChangeRow[]
  /** How many of the agent's changes are only the structure an edit leaves
   *  (`Change.structural`): counted, not listed. */
  structural: number
}

const byTime = (a: ChangedRange, b: ChangedRange) => a.t_start_us - b.t_start_us || a.t_end_us - b.t_end_us

/** Lay `rows` (the tab's rows in list order) out over `ranges`, the ranges of
 *  timeline `shownId` the bands paint. */
export function layoutRanges(ranges: readonly ChangedRange[], rows: readonly ChangeRow[], shownId: string | null): RangeLayout {
  const order = new Map(rows.map((r, i) => [r.change.id as string, i]))
  const rowOf = new Map(rows.map(r => [r.change.id as string, r]))
  const sorted = [...ranges].sort(byTime)
  const causes = sorted.map(r => rangeCauses(r).filter(id => rowOf.has(id)).sort((a, b) => order.get(a)! - order.get(b)!))
  const spotsOf = new Map<string, number[]>()
  causes.forEach((ids, i) => { for (const id of ids) spotsOf.set(id, [...(spotsOf.get(id) ?? []), i + 1]) })
  const placed = new Set<string>()
  const wideIds = new Set<EntityKey>()
  const spots = sorted.map((range, i): RangeSpot => {
    const mine = causes[i]!
    for (const id of range.change_ids) if (rowOf.has(id) && isSharedChange(id)) wideIds.add(id)
    const also = new Map<string, number[]>()
    for (const id of mine) {
      placed.add(id)
      const others = spotsOf.get(id)!.filter(n => n !== i + 1)
      if (others.length > 0) also.set(id, others)
    }
    return { range, index: i + 1, rows: mine.map(id => rowOf.get(id)!), also }
  })
  for (const id of wideIds) placed.add(id)
  const wide = rows.filter(r => wideIds.has(r.change.id))
  // The user's own changes need no review: listed only where a range they
  // play in names them, never on their own.
  const unplaced = rows.filter(r => !placed.has(r.change.id) && r.source === 'agent')
  const rest = unplaced.filter(r => r.change.structural !== true)
  const here = (r: ChangeRow) => r.change.composition_id === null || r.change.composition_id === shownId
  const elsewhere = groupChanges(rest.filter(r => !here(r)).map(r => r.change), [], null)
  return { spots, wide, elsewhere, still: rest.filter(here), structural: unplaced.length - rest.length }
}

/** The open tacks placed over range `r`: on its timeline, overlapping it. A
 *  cut point is held by a tack from its start to its end, both included; a
 *  tack at one instant, by a range from its start to before its end. Whoever
 *  opened them and however, they are about what plays there. */
export function tacksOver(r: ChangedRange, tacks: readonly TackView[]): TackView[] {
  return tacks.filter(t => {
    if (t.status !== 'open' || t.composition_id !== r.composition_id || t.t_us === null) return false
    const end = t.end_t_us ?? t.t_us
    if (r.t_end_us <= r.t_start_us) return t.t_us <= r.t_start_us && r.t_start_us <= end
    if (end <= t.t_us) return r.t_start_us <= t.t_us && t.t_us < r.t_end_us
    return t.t_us < r.t_end_us && r.t_start_us < end
  })
}
