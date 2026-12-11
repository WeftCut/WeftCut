import { describe, expect, it } from 'vitest'
import type { Change, ChangedRange, EntityKey } from '../../shared/review'
import type { ChangeRow } from './changeModel'
import { layoutRanges } from './rangeSpots'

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

  it('tells the shared kinds once, and counts them on the ranges whose rows leave them out', () => {
    const rows = [change('Layer:a'), change('AudioRole:music', null)]
    const out = layoutRanges([range(0, 2, ['Layer:a', 'AudioRole:music']), range(5, 6, ['AudioRole:music'])], rows, 'root')
    expect(out.wide.map(r => r.change.id)).toEqual(['AudioRole:music'])
    expect(out.spots[0]!.rows.map(r => r.change.id)).toEqual(['Layer:a'])
    expect(out.spots[0]!.wide).toBe(1)
    // A range of nothing else keeps it as its own row, as it is found by it.
    expect(out.spots[1]!.rows.map(r => r.change.id)).toEqual(['AudioRole:music'])
    expect(out.spots[1]!.wide).toBe(0)
  })

  it('closes with what plays the same here and with other timelines’ changes', () => {
    const rows = [change('Layer:a'), change('Marker:m'), change('Media:x', null), change('Layer:inner', 'grp')]
    const out = layoutRanges([range(0, 1, ['Layer:a'])], rows, 'root')
    expect(out.still.map(r => r.change.id)).toEqual(['Marker:m', 'Media:x'])
    expect(out.elsewhere.map(g => [g.compositionId, g.rows.map(r => r.change.id)])).toEqual([['grp', ['Layer:inner']]])
  })

  it('lists no row a range names but the list does not show', () => {
    const out = layoutRanges([range(0, 1, ['Layer:a', 'Layer:hidden'])], [change('Layer:a')], 'root')
    expect(out.spots[0]!.rows.map(r => r.change.id)).toEqual(['Layer:a'])
  })
})

describe('layoutRanges same_ids', () => {
  it('lists a change only under the ranges it makes differ, and counts it where it plays the same', () => {
    const rows = [change('Layer:bed'), change('Layer:c')]
    const head = { ...range(0, 1, ['Layer:bed']) }
    const lift = { ...range(4, 6, ['Layer:c', 'Layer:bed']), same_ids: ['Layer:bed' as EntityKey] }
    const out = layoutRanges([head, lift], rows, 'root')
    expect(out.spots.map(s => s.rows.map(r => r.change.id))).toEqual([['Layer:bed'], ['Layer:c']])
    expect(out.spots[0]!.also.size).toBe(0)
    expect(out.spots[1]!.same).toBe(1)
  })
})
