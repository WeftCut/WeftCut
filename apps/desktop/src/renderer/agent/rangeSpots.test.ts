import { describe, expect, it } from 'vitest'
import type { Change, ChangedRange, EntityKey } from '../../shared/review'
import type { TackView } from '../../shared/agent-activity'
import type { ChangeRow } from './changeModel'
import { layoutRanges, tacksOver } from './rangeSpots'

const S = 1_000_000
const change = (id: EntityKey, composition_id: string | null = 'root'): ChangeRow =>
  ({ change: { id, class: 'modified', composition_id, details: [], ranges: [] } as Change, source: 'agent' })
const range = (s: number, e: number, change_ids: EntityKey[]): ChangedRange => ({
  composition_id: 'root', class: 'modified', t_start_us: s * S, t_end_us: e * S, before_start_us: s * S, before_end_us: e * S,
  source: 'review', change_ids,
})

describe('layoutRanges', () => {
  it('lists a change in full under every range it plays in, naming the others', () => {
    const rows = [change('Layer:music'), change('Layer:a'), change('Layer:b')]
    const out = layoutRanges([range(10, 12, ['Layer:music', 'Layer:b']), range(2, 4, ['Layer:a', 'Layer:music'])], rows, 'root')
    expect(out.spots.map(s => [s.index, s.rows.map(r => r.change.id)])).toEqual([
      [1, ['Layer:music', 'Layer:a']],
      [2, ['Layer:music', 'Layer:b']],
    ])
    expect(out.spots[0]!.also.get('Layer:music')).toEqual([2])
    expect(out.spots[1]!.also.get('Layer:music')).toEqual([1])
    expect(out.spots[0]!.also.has('Layer:a')).toBe(false)
  })

  it('lists shared/source changes inside every range they make differ, linking across them', () => {
    const rows = [change('Layer:a'), change('AudioRole:music', null)]
    const out = layoutRanges([range(0, 2, ['Layer:a', 'AudioRole:music']), range(5, 6, ['AudioRole:music'])], rows, 'root')
    expect(out.spots[0]!.rows.map(r => r.change.id)).toEqual(['Layer:a', 'AudioRole:music'])
    expect(out.spots[1]!.rows.map(r => r.change.id)).toEqual(['AudioRole:music'])
    expect(out.spots[0]!.also.get('AudioRole:music')).toEqual([2])
    expect(out.spots[1]!.also.get('AudioRole:music')).toEqual([1])
  })

  it('closes with what plays the same here and with other timelines’ changes', () => {
    const rows = [change('Layer:a'), change('Marker:m'), change('Media:x', null), change('Layer:inner', 'grp')]
    const out = layoutRanges([range(0, 1, ['Layer:a'])], rows, 'root')
    expect(out.still.map(r => r.change.id)).toEqual(['Marker:m', 'Media:x'])
    expect(out.elsewhere.map(g => [g.compositionId, g.rows.map(r => r.change.id)])).toEqual([['grp', ['Layer:inner']]])
  })

  it('counts the changes main marks structural instead of listing them', () => {
    const structural = (id: EntityKey, at: string | null = 'root') => ({ ...change(id, at), change: { ...change(id, at).change, structural: true as const } })
    const rows = [change('Layer:a'), structural('Layer:piece'), structural('Link:l'), structural('Composition:grp', null), structural('Track:inner', 'grp'), change('Marker:m')]
    const out = layoutRanges([range(0, 1, ['Layer:a'])], rows, 'root')
    expect(out.structural).toBe(4)
    expect(out.still.map(r => r.change.id)).toEqual(['Marker:m'])
    // A timeline with nothing but structure left has no section.
    expect(out.elsewhere).toEqual([])
  })

  it('lists no row a range names but the list does not show', () => {
    const out = layoutRanges([range(0, 1, ['Layer:a', 'Layer:hidden'])], [change('Layer:a')], 'root')
    expect(out.spots[0]!.rows.map(r => r.change.id)).toEqual(['Layer:a'])
  })
})

describe('layoutRanges same_ids', () => {
  it('lists a change only under the ranges it makes differ, and not where it plays the same', () => {
    const rows = [change('Layer:bed'), change('Layer:c')]
    const head = { ...range(0, 1, ['Layer:bed']) }
    const lift = { ...range(4, 6, ['Layer:c', 'Layer:bed']), same_ids: ['Layer:bed' as EntityKey] }
    const out = layoutRanges([head, lift], rows, 'root')
    expect(out.spots.map(s => s.rows.map(r => r.change.id))).toEqual([['Layer:bed'], ['Layer:c']])
    expect(out.spots[0]!.also.size).toBe(0)
  })
})

describe('tacksOver', () => {
  const tack = (id: string, t: number, end: number | null, more: Partial<TackView> = {}): TackView =>
    ({ id, status: 'open', composition_id: 'root', t_us: t * S, end_t_us: end === null ? null : end * S, ...more }) as TackView
  const ids = (r: ChangedRange, ts: TackView[]) => tacksOver(r, ts).map(t => t.id)

  it('finds the open tacks overlapping a range on its timeline', () => {
    const ts = [tack('in', 3, 5), tack('before', 0, 2), tack('touching', 4, 6), tack('after', 6, 7),
      tack('closed', 3, 5, { status: 'resolved' }), tack('other', 3, 5, { composition_id: 'grp' }), tack('gone', 3, 5, { composition_id: null, t_us: null })]
    expect(ids(range(2, 6, []), ts)).toEqual(['in', 'touching'])
  })

  it('holds a cut point where a tack spans it, and an instant tack inside a range', () => {
    const cut = range(4, 4, [])
    expect(ids(cut, [tack('over', 3, 5), tack('at', 4, null), tack('beside', 5, 6)])).toEqual(['over', 'at'])
    expect(ids(range(2, 6, []), [tack('point', 3, null), tack('start', 2, null), tack('end', 6, null)])).toEqual(['point', 'start'])
  })
})
