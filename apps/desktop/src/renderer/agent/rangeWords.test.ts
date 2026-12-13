import { describe, expect, it } from 'vitest'
import type { ChangedRange } from '../../shared/review'
import type { Translate } from './changeWords'
import { rangesTotal, rangeWords } from './rangeWords'
import i18n from '../i18n'

const S = 1_000_000
/** Echoes the key and its values, so a test reads what was asked for. */
const t: Translate = (key, values) => `${key}${JSON.stringify(values)}`
const at = (s: number, e: number): ChangedRange => ({
  composition_id: 'root', class: 'modified', t_start_us: s, t_end_us: e, before_start_us: s, before_end_us: e, source: 'review', change_ids: [],
})

describe('rangesTotal', () => {
  it('counts every range and sums how long they run; a cut point adds no time', () => {
    expect(rangesTotal([at(0, 2 * S), at(5 * S, 5 * S)], t)).toBe('changes.range_bar.total{"count":2,"duration":"changes.range.seconds{\\"value\\":\\"2.0\\"}"}')
  })

  it('tells a minute or more as m:ss, where a decimal stops being read', () => {
    expect(rangesTotal([at(0, 65 * S)], t)).toContain('"duration":"1:05"')
  })

  it('with nothing but cut points, names them and no length', () => {
    expect(rangesTotal([at(5 * S, 5 * S)], t)).toBe('changes.range_bar.total_cuts{"count":1}')
  })
})

describe('rangeWords', () => {
  const en = (r: Partial<ChangedRange>) => {
    const { head, notes } = rangeWords({ ...at(2 * S, 3 * S), ...r }, i18n.getFixedT('en-US') as unknown as Translate)
    return [head, ...notes].join(' · ')
  }
  it('a range that changes the film\'s length says how much, verb first', () => {
    expect(en({ class: 'removed', t_end_us: 2 * S, before_end_us: 3 * S })).toBe('Cut 1.0 s')
    expect(en({ class: 'added', before_end_us: 2 * S })).toBe('Inserted 1.0 s')
  })

  it('one in place says what plays differently, then how long the stretch is, not how much', () => {
    expect(en({ class: 'added', only: 'picture' })).toBe('Picture added · 1.0 s')
    expect(en({ class: 'removed', only: 'audio' })).toBe('Sound removed · 1.0 s')
    expect(en({ class: 'modified' })).toBe('Content changed · 1.0 s')
    expect(en({ class: 'modified', before_end_us: 5 * S })).toBe('Content changed · 3.0 s → 1.0 s')
  })

  it('a cut that only one of picture or sound had keeps saying which', () => {
    expect(en({ class: 'removed', t_end_us: 2 * S, before_end_us: 3 * S, only: 'picture' })).toBe('Cut 1.0 s · picture only')
  })
})
