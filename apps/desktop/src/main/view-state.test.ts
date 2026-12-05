import { describe, it, expect } from 'vitest'
import { DEFAULT_TIMELINE_PX_PER_SEC, viewStateDefaults } from '../shared/view-state'
import { createViewStateStore } from './view-state'
import { errno, memAtomicFs as memFs } from './state/__tests__/fixtures/memAtomicIo'

const WS = '/ws'
const FILE = '/ws/view.json'

const store = (seed?: Record<string, string>) =>
  createViewStateStore({ ...memFs(seed), join: (...p) => p.join('/') })

const tab = (composition_id: string, over: Partial<{ anchor_layer_id: string | null; px_per_sec: number; scroll_left_px: number }> = {}) =>
  ({ composition_id, anchor_layer_id: null, px_per_sec: DEFAULT_TIMELINE_PX_PER_SEC, scroll_left_px: 0, ...over })

describe('view-state store', () => {
  it('defaults when no file', () => {
    expect(store().load(WS)).toEqual(viewStateDefaults())
  })

  it('round-trips the tab list, track heights and expanded tracks', () => {
    const { fs } = memFs()
    const s = createViewStateStore({ fs, join: (...p) => p.join('/') })
    s.save(WS, {
      composition_tabs: [
        tab('comp-root', { px_per_sec: 200, scroll_left_px: 640 }),
        tab('comp-g1', { anchor_layer_id: 'ref-g1', px_per_sec: 40 }),
      ],
      active_composition_id: 'comp-g1',
      preview_render_target_id: 'comp-root',
      track_heights: { t1: 64, t2: 96 },
      expanded_tracks: ['t1'],
    })
    const got = createViewStateStore({ fs, join: (...p) => p.join('/') }).load(WS)
    expect(got.composition_tabs).toEqual([
      tab('comp-root', { px_per_sec: 200, scroll_left_px: 640 }),
      tab('comp-g1', { anchor_layer_id: 'ref-g1', px_per_sec: 40 }),
    ])
    expect(got.active_composition_id).toBe('comp-g1')
    expect(got.preview_render_target_id).toBe('comp-root')
    expect(got.track_heights.t1).toBe(64)
    expect(got.track_heights.t2).toBe(96)
    expect(got.expanded_tracks).toEqual(['t1'])
  })

  it('saves by handing the whole file to the fs atomic replace, never a temp of its own', () => {
    const { fs, files, writes } = memFs()
    createViewStateStore({ fs, join: (...p) => p.join('/') }).save(WS, viewStateDefaults())
    expect(new Set(writes)).toEqual(new Set([FILE]))
    expect([...files.keys()]).toEqual([FILE])
    expect(JSON.parse(files.get(FILE)!)).toEqual(viewStateDefaults())
  })

  it('a save another process blocks leaves the previous file and no temp behind', () => {
    const { fs, files, io } = memFs()
    const s = createViewStateStore({ fs, join: (...p) => p.join('/') })
    s.save(WS, viewStateDefaults())
    const saved = files.get(FILE)
    io.fail('rename', errno('EPERM'))
    expect(() => s.save(WS, { ...viewStateDefaults(), expanded_tracks: ['t1'] })).toThrow('EPERM')
    expect(files.get(FILE)).toBe(saved)
    expect([...files.keys()]).toEqual([FILE])
  })

  it('tolerates an empty file → defaults', () => {
    expect(store({ [FILE]: '' }).load(WS)).toEqual(viewStateDefaults())
  })

  it('tolerates a garbage file → defaults', () => {
    expect(store({ [FILE]: '{ not json' }).load(WS)).toEqual(viewStateDefaults())
  })

  // The blank-timeline trap: a field the renderer reads and this store never
  // wrote must arrive as its default, not as `undefined`.
  it('missing fields inherit defaults', () => {
    expect(store({ [FILE]: '{}' }).load(WS)).toEqual(viewStateDefaults())
  })

  // A tab with no composition names nothing, so there is no Panel to reopen;
  // every other field of a surviving entry is worth defaulting, because a tab
  // is still worth reopening at the default zoom.
  it('drops a tab with no composition id and defaults the rest of one that has it', () => {
    const got = store({
      [FILE]: JSON.stringify({
        composition_tabs: [
          { px_per_sec: 120 },
          { composition_id: 'comp-g1' },
          { composition_id: 'comp-g2', px_per_sec: 'wide', anchor_layer_id: 7 },
          'not-an-object',
        ],
      }),
    }).load(WS)
    expect(got.composition_tabs).toEqual([tab('comp-g1'), tab('comp-g2')])
  })

  it('reads a non-string active tab as none', () => {
    const got = store({ [FILE]: JSON.stringify({ active_composition_id: 42 }) }).load(WS)
    expect(got.active_composition_id).toBeNull()
  })

  it('reads a non-string preview render target as follow-focus', () => {
    const got = store({ [FILE]: JSON.stringify({ preview_render_target_id: 42 }) }).load(WS)
    expect(got.preview_render_target_id).toBeNull()
  })
})
