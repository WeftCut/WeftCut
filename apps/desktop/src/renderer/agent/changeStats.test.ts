import { describe, expect, it } from 'vitest'
import type { ChangeClass, ChangedRange } from '../../shared/review'
import { changeStatKey, changeStats } from './changeStats'

const range = (cls: ChangeClass, seen?: true): Pick<ChangedRange, 'class' | 'seen'> => (seen ? { class: cls, seen } : { class: cls })

describe('changeStats', () => {
  it('counts the ranges left to confirm by class, in diff-stat order', () => {
    const stats = changeStats({ ranges: [range('modified'), range('added'), range('removed'), range('modified'), range('added', true)] })
    expect(stats).toEqual([
      { kind: 'class', class: 'added', count: 1 },
      { kind: 'class', class: 'removed', count: 1 },
      { kind: 'class', class: 'modified', count: 2 },
    ])
  })

  it('keeps every class figure while one is left, so the line has one shape', () => {
    expect(changeStats({ ranges: [range('added'), range('removed', true)] }).map(s => s.kind === 'class' && [s.class, s.count]))
      .toEqual([['added', 1], ['removed', 0], ['modified', 0]])
  })

  it('says all are confirmed once none is left, and notes other timelines when they still have ranges left', () => {
    expect(changeStats({ ranges: [range('added', true), range('modified', true)] })).toEqual([{ kind: 'confirmed', count: 2 }])
    expect(changeStats({ ranges: [range('added', true)], otherUnconfirmed: 3 })).toEqual([{ kind: 'confirmed', count: 1, otherUnconfirmed: 3 }])
    expect(changeStats({ ranges: [] })).toEqual([])
  })

  it('gives each figure of a line its own key', () => {
    const keys = changeStats({ ranges: [range('added')] }).map(changeStatKey)
    expect(new Set(keys).size).toBe(keys.length)
  })
})
