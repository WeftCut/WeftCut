// apps/desktop/src/main/state/history.test.ts
import { describe, it, expect } from 'vitest'
import { seededGen } from './ids'
import { blankProject, type Layer, type Project } from './model'
import { colorParams } from './mutations/add'
import { History, type HistoryEntry } from './history'
import { HISTORY_SUMMARY } from './history-labels'
import type { MediaItem } from './model'
import { root, withRoot } from './__tests__/fixtures/project'

const U = { kind: 'User' as const }
// `label_key` is required on a HistoryEntry; these fixtures exercise stack
// mechanics, not labelling, so they all carry the same real key.
const KEY = HISTORY_SUMMARY.layerAdd.key
function entry(p: Project, op: string): HistoryEntry {
  return { op_id: op, actor: U, timestamp: '<TS>', summary: op, label_key: KEY, affected: [], snapshot: p }
}
function freshProject(name: string): Project { return blankProject(seededGen(), name) }

describe('History', () => {
  it('tracks restore ancestry through preferences, undo/redo and abandoned branches', () => {
    const project = freshProject('Provenance')
    const h = new History(project, U, 'seed')
    h.record(entry(project, 'a'))
    h.checkpoint('After A', U, 'cp')
    h.record(entry(project, 'b'))
    h.replaceSettingsEverywhere({ ...project.settings, preview_width: 320 })
    h.replaceMediaPoolEverywhere({})
    h.restoreCheckpoint('cp', 'restore', 'now', U)
    expect(h.effectStates(['a', 'b', 'restore'])).toEqual(['applied', 'reverted', 'applied'])
    h.undo()
    expect(h.effectStates(['a', 'b', 'restore'])).toEqual(['applied', 'applied', 'reverted'])
    h.redo()
    h.record(entry(h.current(), 'c'))
    expect(h.effectStates(['a', 'b', 'c'])).toEqual(['applied', 'reverted', 'applied'])
    h.undo()
    h.record(entry(h.current(), 'd'))
    expect(h.effectStates(['c', 'd'])).toEqual(['reverted', 'applied'])
  })

  it('reports effects outside the bounded provenance horizon as unknown', () => {
    const project = freshProject('Bounded provenance')
    const h = new History(project, U, 'seed')
    h.record(entry(project, 'op0'))
    // Record until op0 falls past the horizon, wherever the product puts it;
    // the cap only stops a horizon that never comes.
    let n = 1
    while (h.effectStates(['op0'])[0] !== 'unknown' && n < 20_000) h.record(entry(project, `op${n++}`))
    const last = `op${n - 1}`
    expect(h.effectStates(['op0', 'op1', last])).toEqual(['unknown', 'applied', 'applied'])
    h.reset(project, U, 'new-seed')
    expect(h.effectStates(['op1', last])).toEqual(['unknown', 'unknown'])
  })

  it('records, undoes, and redoes', () => {
    const h = new History(freshProject('0'), U, 'op0')
    expect(h.canUndo()).toBe(false)
    h.record(entry(freshProject('1'), 'op1'))
    h.record(entry(freshProject('2'), 'op2'))
    expect(h.current().metadata.name).toBe('2')
    expect(h.undo()!.metadata.name).toBe('1')
    expect(h.undo()!.metadata.name).toBe('0')
    expect(h.undo()).toBeNull() // boundary
    expect(h.redo()!.metadata.name).toBe('1')
  })

  it('truncates the redo tail on a new record after undo', () => {
    const h = new History(freshProject('0'), U, 'op0')
    h.record(entry(freshProject('1'), 'op1'))
    h.record(entry(freshProject('2'), 'op2'))
    h.undo() // at '1'
    h.record(entry(freshProject('3'), 'op3'))
    expect(h.current().metadata.name).toBe('3')
    expect(h.redo()).toBeNull() // '2' was truncated
    expect(h.undo()!.metadata.name).toBe('1')
  })

  it('evicts from the front at capacity', () => {
    const h = new History(freshProject('seed'), U, 'seed-op')
    const cap = h.capacity()
    for (let i = 0; i < cap + 50; i++) h.record(entry(freshProject(`e${i}`), `op${i}`))
    expect(h.len()).toBe(cap)
    expect(h.current().metadata.name).toBe(`e${cap + 49}`)
    // The seed and the first 50 records went: the oldest kept is op50.
    expect(h.view(cap).ops[0].op_id).toBe('op50')
  })

  // ── jumpTo — cursor-only random access (undo/redo generalized) ─────────────
  describe('jumpTo', () => {
    /** seed + 3 recorded entries: cursor at 3, states '0'…'3'. */
    function stack() {
      const h = new History(freshProject('0'), U, 'op0')
      for (const n of ['1', '2', '3']) h.record(entry(freshProject(n), `op${n}`))
      return h
    }

    it('jumps BACKWARD to an arbitrary index and returns that snapshot', () => {
      const h = stack()
      expect(h.jumpTo(1)!.metadata.name).toBe('1')
      expect(h.cursorIndex()).toBe(1)
      expect(h.current().metadata.name).toBe('1')
      expect(h.canRedo()).toBe(true) // the tail is still there — nothing was truncated
    })

    it('jumps FORWARD again, and to the seed entry', () => {
      const h = stack()
      h.jumpTo(1)
      expect(h.jumpTo(3)!.metadata.name).toBe('3')
      expect(h.cursorIndex()).toBe(3)
      expect(h.jumpTo(0)!.metadata.name).toBe('0')
      expect(h.canUndo()).toBe(false) // at the bottom
    })

    it('jumping to the CURRENT index is a successful no-op, not a rejection', () => {
      const h = stack()
      expect(h.jumpTo(3)!.metadata.name).toBe('3')
      expect(h.cursorIndex()).toBe(3)
      expect(h.len()).toBe(4) // records nothing
    })

    it('returns null (cursor untouched) for an out-of-range or non-integer index', () => {
      const h = stack()
      for (const bad of [4, 99, -1, 1.5, Number.NaN]) {
        expect(h.jumpTo(bad), `jumpTo(${bad})`).toBeNull()
        expect(h.cursorIndex()).toBe(3)
      }
    })

    it('records NO entry — the stack length is identical before and after', () => {
      const h = stack()
      const before = h.len()
      h.jumpTo(0); h.jumpTo(2); h.jumpTo(1)
      expect(h.len()).toBe(before)
    })

    /// The redo tail dies the moment you edit from mid-stack — the same
    /// "resume from the past" rule undo already has, reached by a different route.
    it('a record() after a jump truncates everything above the jump target', () => {
      const h = stack()
      h.jumpTo(1)
      h.record(entry(freshProject('4'), 'op4'))
      expect(h.len()).toBe(3)          // seed, '1', '4'
      expect(h.current().metadata.name).toBe('4')
      expect(h.redo()).toBeNull()      // '2' and '3' are gone
      expect(h.undo()!.metadata.name).toBe('1')
    })
  })

  describe('evicted', () => {
    it('is 0 until the cap is exceeded, then counts every dropped front entry', () => {
      const h = new History(freshProject('seed'), U, 'op0')
      const cap = h.capacity()
      for (let i = 0; i < cap - 1; i++) h.record(entry(freshProject(`e${i}`), `op${i}`))
      expect(h.len()).toBe(cap)
      expect(h.view(cap).evicted).toBe(0) // exactly at cap — nothing dropped yet
      h.record(entry(freshProject('over'), 'op-over'))
      expect(h.view(cap).evicted).toBe(1)
      for (let i = 0; i < 9; i++) h.record(entry(freshProject(`x${i}`), `opx${i}`))
      expect(h.view(cap).evicted).toBe(10)
      expect(h.len()).toBe(cap) // len is the LIVE length and never tells you this
    })

    /// The Initial entry is NOT spared by the eviction, which is the whole reason
    /// the counter exists: after an overflow the top row is an ordinary op.
    it('drops the Initial entry like any other, leaving evicted as the only signal', () => {
      const h = new History(freshProject('seed'), U, 'op0')
      const cap = h.capacity()
      for (let i = 0; i < cap + 5; i++) h.record(entry(freshProject(`e${i}`), `op${i}`))
      expect(h.view(cap).ops[0].summary).not.toBe('Initial')
      expect(h.view(cap).evicted).toBe(6) // the seed and five records
    })

    it('zeroes on reset (the replace_state path)', () => {
      const h = new History(freshProject('seed'), U, 'op0')
      const cap = h.capacity()
      for (let i = 0; i < cap + 10; i++) h.record(entry(freshProject(`e${i}`), `op${i}`))
      expect(h.view(cap).evicted).toBeGreaterThan(0)
      h.reset(freshProject('new'), U, 'op-reset')
      expect(h.view(cap).evicted).toBe(0)
      expect(h.len()).toBe(1)
    })
  })

  describe('deleteCheckpoint', () => {
    it('removes a present checkpoint and reports true; a second delete reports false', () => {
      const h = new History(freshProject('0'), U, 'op0')
      h.checkpoint('cp', U, 'cpid')
      expect(h.hasCheckpoint('cpid')).toBe(true)
      expect(h.deleteCheckpoint('cpid')).toBe(true)
      expect(h.hasCheckpoint('cpid')).toBe(false)
      expect(h.listCheckpoints()).toEqual([])
      expect(h.deleteCheckpoint('cpid')).toBe(false) // absent → false, no throw
    })

    it('reports false for an id that never existed, and leaves the others alone', () => {
      const h = new History(freshProject('0'), U, 'op0')
      h.checkpoint('keep', U, 'keep-id')
      expect(h.deleteCheckpoint('never-existed')).toBe(false)
      expect(h.listCheckpoints().map((c) => c.id)).toEqual(['keep-id'])
    })

    it('leaves the stack and cursor untouched — a checkpoint is not a stack row', () => {
      const h = new History(freshProject('0'), U, 'op0')
      h.record(entry(freshProject('1'), 'op1'))
      h.checkpoint('cp', U, 'cpid')
      const len = h.len(); const cursor = h.cursorIndex()
      h.deleteCheckpoint('cpid')
      expect(h.len()).toBe(len)
      expect(h.cursorIndex()).toBe(cursor)
    })
  })

  it('holds the lock reason until unlock', () => {
    const h = new History(freshProject('0'), U, 'op0')
    h.record(entry(freshProject('1'), 'op1'))
    h.lock('agent session')
    expect(h.lockReason()).toBe('agent session')
    h.unlock()
    expect(h.lockReason()).toBeNull()
  })

  it('checkpoints survive truncation and restore records a new entry', () => {
    const h = new History(freshProject('0'), U, 'op0')
    h.record(entry(freshProject('1'), 'op1'))
    h.checkpoint('cp', U, 'cpid')
    h.record(entry(freshProject('2'), 'op2'))
    h.undo()
    h.record(entry(freshProject('3'), 'op3')) // truncates '2'
    const len = h.len()
    const restored = h.restoreCheckpoint('cpid', 'op-restore', '<TS>', U)
    expect(restored!.metadata.name).toBe('1')
    expect(h.len()).toBe(len + 1) // a new head, not a cursor move
    expect(h.current().metadata.name).toBe('1')
    expect(h.undo()!.metadata.name).toBe('3')
  })

  it('replaceSettingsEverywhere maps over all snapshots without moving the cursor', () => {
    const h = new History(freshProject('0'), U, 'op0')
    h.record(entry(freshProject('1'), 'op1'))
    const before = h.cursorIndex()
    h.replaceSettingsEverywhere({ preview_width: 640, preview_height: 360, autosave_interval_secs: 30, history_capacity: 200, auto_pair_audio_on_import: false, prefer_proxies: false, proxy_overrides: {}, shot_review: null, pause_review: null, excluded_fonts: [] })
    expect(h.cursorIndex()).toBe(before)
    expect(h.current().settings.preview_width).toBe(640)
    expect(h.undo()!.settings.preview_width).toBe(640) // applied to the older snapshot too
  })

  it('view returns the last N summaries + cursor + len; status mirrors flags', () => {
    const h = new History(freshProject('0'), U, 'op0')
    h.record(entry(freshProject('1'), 'op1'))
    const v = h.view(10)
    expect(v.len).toBe(2); expect(v.cursor).toBe(1); expect(v.ops.length).toBe(2)
    expect(v.ops[0]).toMatchObject({ summary: 'Initial', label_key: 'history.initial' })
    const s = h.status()
    expect(s).toMatchObject({ cursor: 1, len: 2, can_undo: true, can_redo: false })
  })

  /// The whole reason entity names are resolved in main: the layer this entry
  /// deleted is gone from current state, so a renderer holding only current state
  /// could print nothing but a uuid.
  ///
  /// An entry stores the state AFTER its own op, so a DELETE is nameable only
  /// from its predecessor — the case that decides whether `Deleted clip` shows
  /// a name or a uuid, which is the row a user most wants to identify.
  it('view names each ref from whichever stored snapshot holds it', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'labels')
    const held: Layer = {
      id: 'L1', label: 'Clip 01', t_start_us: 0, t_end_us: 1_000_000,
      enabled: true, locked: false, metadata: {},
      params: colorParams({ r: 0, g: 0, b: 0, a: 255 }, 1920, 1080), effects: [],
    }
    const withLayer = withRoot(p0, { tracks: root(p0).tracks.map((t, i) => (i === 0 ? { ...t, layers: [held] } : t)) })
    const h = new History(withLayer, U, gen())
    // The delete entry's own snapshot no longer holds L1 — the PREVIOUS one does,
    // so the name has to come from there.
    h.record({ op_id: gen(), actor: U, timestamp: '<TS>', summary: 'Deleted clip', label_key: 'history.layer.delete', affected: [{ kind: 'Layer', id: 'L1' }], snapshot: p0 })
    h.record({ op_id: gen(), actor: U, timestamp: '<TS>', summary: 'Updated clip', label_key: 'history.layer.update', affected: [{ kind: 'Layer', id: 'L1' }], snapshot: withLayer })
    const ops = h.view(10).ops
    expect(ops[1].entity_labels).toEqual([{ text: 'Clip 01' }])  // deleted here → named from the predecessor
    expect(ops[2].entity_labels).toEqual([{ text: 'Clip 01' }])  // present here → named from its own snapshot
    expect(ops[0].entity_labels).toEqual([])           // parallel to affected: []
  })

  /// Consecutive entries SHARE snapshot objects — entry i's `after` is entry
  /// i+1's `before` — so a naive resolve flattens every snapshot twice. This is
  /// synchronous main-process work whenever a view resolves many rows at once:
  /// the panel's first read, or the first after an `*Everywhere` patch.
  it('flattens each snapshot at most ONCE per view() call', () => {
    const gen = seededGen()
    let reads = 0
    /// A snapshot whose ROOT counts `.tracks` reads. Only Layer refs are used
    /// below, so the label chain touches `tracks` for exactly one reason: flattening.
    const counted = (p: Project): Project => {
      const r = { ...root(p) }
      Object.defineProperty(r, 'tracks', {
        get() { reads += 1; return root(p).tracks },
        enumerable: true, configurable: true,
      })
      return { ...p, compositions: { ...p.compositions, [p.root_id]: r } }
    }
    const base = blankProject(gen, 'memo')
    const h = new History(counted(base), U, gen())
    // A ref NO snapshot holds, so every entry consults its own snapshot AND its
    // predecessor's — the double-flatten the memo removes.
    const ghost = [{ kind: 'Layer' as const, id: 'ghost' }]
    for (let i = 0; i < 3; i++) {
      h.record({ op_id: gen(), actor: U, timestamp: '<TS>', summary: 'Deleted clips',
        label_key: HISTORY_SUMMARY.layerDeleteMulti.key, affected: ghost, snapshot: counted(base) })
    }

    reads = 0
    const v = h.view(10)
    expect(v.ops).toHaveLength(4)
    // 4 snapshots are consulted (the seed only as a predecessor — its own entry
    // has no `affected` and never resolves anything). Un-memoized this is 6:
    // three entries × (own + predecessor).
    expect(reads).toBe(4)
    // …and the answers are unchanged.
    expect(v.ops[1].entity_labels).toEqual([{ text: 'ghost' }])
  })

  /// A ref no stored snapshot holds is the only case that may fall back to a uuid.
  it('view falls back to the raw id when neither snapshot holds the ref', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'labels')
    const h = new History(p0, U, gen())
    h.record({ op_id: gen(), actor: U, timestamp: '<TS>', summary: 'Deleted clip', label_key: 'history.layer.delete', affected: [{ kind: 'Layer', id: 'ghost' }], snapshot: p0 })
    expect(h.view(10).ops[1].entity_labels).toEqual([{ text: 'ghost' }])
  })

  /// `ops` is the LAST `limit` entries, so its positions are not stack indices
  /// unless the whole stack fits. `cursor` is absolute, `jumpTo` takes absolute,
  /// and `window_start` is the only thing that relates the two — without it a
  /// windowed read reports a cursor that indexes past the end of the array it
  /// just handed over.
  describe('window_start', () => {
    it('is 0 when the whole stack fits and total - take when it does not', () => {
      const h = new History(freshProject('0'), U, 'op0')
      for (let i = 1; i < 10; i++) h.record(entry(freshProject(`${i}`), `op${i}`))
      expect(h.len()).toBe(10)

      const whole = h.view(100)
      expect(whole.window_start).toBe(0)
      expect(whole.ops).toHaveLength(10)

      const windowed = h.view(4)
      expect(windowed.window_start).toBe(6)
      expect(windowed.ops).toHaveLength(4)
      // The identity a reader needs: window_start + ops.length === len, and
      // ops[i]'s absolute index is window_start + i.
      expect(windowed.window_start + windowed.ops.length).toBe(windowed.len)
      expect(windowed.ops[0].op_id).toBe('op6')
      // cursor 9 against a 4-element array: absolute, not an offset. Nothing but
      // window_start can tell a consumer that.
      expect(windowed.cursor).toBe(9)
      expect(windowed.cursor).toBeGreaterThanOrEqual(windowed.ops.length)
      expect(windowed.ops[windowed.cursor - windowed.window_start].op_id).toBe('op9')
    })

    it('is independent of `evicted` — they answer different questions', () => {
      const h = new History(freshProject('seed'), U, 'op0')
      const cap = h.capacity()
      for (let i = 0; i < cap + 5; i++) h.record(entry(freshProject(`e${i}`), `op${i}`))
      // The stack is narrower than the project (evicted) AND the window is
      // narrower than the stack (window_start). Only both being 0 means
      // "ops[0] is the start of the project".
      const v = h.view(50)
      expect(v.evicted).toBe(6)
      expect(v.window_start).toBe(cap - 50)
      expect(h.view(cap * 2).window_start).toBe(0)
      expect(h.view(cap * 2).evicted).toBe(6)
    })
  })

  /// The window can start past the entry a delete needs for its name — the
  /// predecessor lookup is an ABSOLUTE index, not one relative to the slice.
  it('names a delete from its predecessor even when the predecessor is outside the window', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'labels')
    const held: Layer = {
      id: 'L1', label: 'Clip 01', t_start_us: 0, t_end_us: 1_000_000,
      enabled: true, locked: false, metadata: {},
      params: colorParams({ r: 0, g: 0, b: 0, a: 255 }, 1920, 1080), effects: [],
    }
    const withLayer = withRoot(p0, { tracks: root(p0).tracks.map((t, i) => (i === 0 ? { ...t, layers: [held] } : t)) })
    const h = new History(withLayer, U, gen())
    h.record({ op_id: gen(), actor: U, timestamp: '<TS>', summary: 'Deleted clip', label_key: 'history.layer.delete', affected: [{ kind: 'Layer', id: 'L1' }], snapshot: p0 })
    const ops = h.view(1).ops // window holds ONLY the delete; its predecessor is the seed
    expect(ops).toHaveLength(1)
    expect(ops[0].entity_labels).toEqual([{ text: 'Clip 01' }])
  })
})

describe('replaceCompositionEverywhere', () => {
  it('runs the transform over every snapshot, leaving the cursor untouched', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'h')
    const h = new History(p0, { kind: 'User' }, gen())
    // record a second snapshot that differs (a duration change)
    const p1 = withRoot(p0, { duration_us: 5_000_000, duration_pinned: true })
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 's', label_key: KEY, affected: [], snapshot: p1 })
    const canvas = { width: 1280, height: 720, fps: { num: 24, den: 1 }, background: { r: 10, g: 20, b: 30, a: 255 } }
    h.replaceCompositionEverywhere((p) => withRoot(p, canvas))
    // head (p1): canvas patched, this transform leaves duration alone
    expect(root(h.current()).width).toBe(1280)
    expect(root(h.current()).fps).toEqual({ num: 24, den: 1 })
    expect(root(h.current()).duration_us).toBe(5_000_000)
    expect(root(h.current()).duration_pinned).toBe(true)
    // earlier snapshot (Initial) also patched
    const initial = h.undo()!
    expect(root(initial).width).toBe(1280)
    expect(root(initial).duration_us).toBe(0)
  })

  /// A transform, not a value copy, precisely so it can read each snapshot: this is
  /// the shape the actor's duration overflow guard relies on.
  it('the transform sees each snapshot, so per-snapshot results can differ', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'h2')
    const h = new History(p0, { kind: 'User' }, gen())
    const p1 = withRoot(p0, { duration_us: 5_000_000 })
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 's', label_key: KEY, affected: [], snapshot: p1 })
    h.replaceCompositionEverywhere((p) => withRoot(p, { duration_us: Math.max(root(p).duration_us, 1_000_000) }))
    expect(root(h.current()).duration_us).toBe(5_000_000) // its own value won
    expect(root(h.undo()!).duration_us).toBe(1_000_000) // the floor won
  })
})

describe('storedSnapshotsHoldLayer', () => {
  const LAYER: Layer = {
    id: 'layer-1', label: null, t_start_us: 0, t_end_us: 1_000_000,
    enabled: true, locked: false, metadata: {},
    params: colorParams({ r: 0, g: 0, b: 0, a: 255 }, 1920, 1080), effects: [],
  }
  function withLayer(p: Project): Project {
    return withRoot(p, { tracks: root(p).tracks.map((t, i) => (i === 0 ? { ...t, layers: [LAYER] } : t)) })
  }

  it('is false for a stack that has never held a layer', () => {
    const gen = seededGen(); const p0 = blankProject(gen, 's1')
    expect(new History(p0, { kind: 'User' }, gen()).storedSnapshotsHoldLayer()).toBe(false)
  })

  /// The undo backdoor the fps lock closes: the CURRENT state is layer-less, but an
  /// older snapshot is not, so a rate change would land in that snapshot too and undo
  /// would hand back layers quantized to the old grid.
  it('is true when only an OLDER snapshot holds a layer', () => {
    const gen = seededGen(); const p0 = blankProject(gen, 's2')
    const h = new History(withLayer(p0), { kind: 'User' }, gen())
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 'deleted it', label_key: KEY, affected: [], snapshot: p0 })
    expect(root(h.current()).tracks.every((t) => t.layers.length === 0)).toBe(true)
    expect(h.storedSnapshotsHoldLayer()).toBe(true)
  })

  /// The second backdoor: restore_checkpoint reaches snapshots the stack no longer has.
  it('is true when only a CHECKPOINT holds a layer', () => {
    const gen = seededGen(); const p0 = blankProject(gen, 's3')
    const h = new History(withLayer(p0), { kind: 'User' }, gen())
    h.checkpoint('has a layer', { kind: 'User' }, gen())
    // Wipe the stack down to a layer-less head; the checkpoint still holds one.
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 'deleted it', label_key: KEY, affected: [], snapshot: p0 })
    expect(h.storedSnapshotsHoldLayer()).toBe(true)
  })
})

describe('History.replaceTrackFlagsEverywhere', () => {
  it('patches all snapshots + persists across undo, unrecorded', () => {
    const gen = seededGen(); const p0 = blankProject(gen, 't'); const tid = root(p0).tracks[0].id
    const h = new History(p0, { kind: 'User' }, gen())
    // record a second snapshot so there's something to undo to
    const p1 = withRoot(h.current(), { markers: [...root(h.current()).markers] })
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 'edit', label_key: KEY, affected: [], snapshot: p1 })
    h.replaceTrackFlagsEverywhere(tid, { locked: true })
    expect(root(h.current()).tracks.find((t) => t.id === tid)!.locked).toBe(true)
    expect(h.len()).toBe(2) // not recorded
    const prev = h.undo()!
    expect(root(prev).tracks.find((t) => t.id === tid)!.locked).toBe(true) // persists across undo
  })
  it('only typeof-defined fields apply; absent track is skipped', () => {
    const gen = seededGen(); const p0 = blankProject(gen, 't'); const tid = root(p0).tracks[0].id
    const h = new History(p0, { kind: 'User' }, gen())
    h.replaceTrackFlagsEverywhere(tid, { muted: true })
    const t = root(h.current()).tracks.find((x) => x.id === tid)!
    expect(t.muted).toBe(true); expect(t.locked).toBe(false) // untouched
    h.replaceTrackFlagsEverywhere('ghost', { locked: true }) // no such track → no-op, no throw
    expect(root(h.current()).tracks.every((x) => !x.locked)).toBe(true)
  })
})

describe('History.replaceRoleFlagsEverywhere', () => {
  it('sets the role flags on every snapshot (default-filled), surviving undo', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'h')
    const h = new History(p0, { kind: 'User' }, gen())
    const p1 = withRoot(p0, { duration_us: 5_000_000 })
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 's', label_key: KEY, affected: [], snapshot: p1 })
    h.replaceRoleFlagsEverywhere('music', { muted: true })
    expect(h.current().audio_roles.music).toEqual({ gain_db: 0, muted: true, solo: false }) // head patched, defaults filled
    const earlier = h.undo()! // back to the Initial snapshot
    expect(earlier.audio_roles.music).toEqual({ gain_db: 0, muted: true, solo: false }) // earlier patched too
    expect(root(earlier).duration_us).toBe(0) // role-only patch leaves the rest intact
  })
  it('preserves an existing gain_db while toggling solo', () => {
    const gen = seededGen()
    const p0 = { ...blankProject(gen, 'h'), audio_roles: { dialogue: { gain_db: 6, muted: false, solo: false } } }
    const h = new History(p0, { kind: 'User' }, gen())
    h.replaceRoleFlagsEverywhere('dialogue', { solo: true })
    expect(h.current().audio_roles.dialogue).toEqual({ gain_db: 6, muted: false, solo: true })
  })
})

describe('History.replaceMediaPoolEverywhere', () => {
  const mediaItem = (id: string): MediaItem => ({
    id, label: null, path_abs: 'media/clip.bin', path_rel: null, kind: 'Video',
    metadata: { duration_us: 4_000_000, video: null, audio: null, container_format: null },
    file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '2026-01-01T00:00:00Z',
    decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null,
  })
  it('sets the pool on every snapshot, leaving the cursor put and surviving undo', () => {
    const gen = seededGen()
    const p0 = blankProject(gen, 'h')
    const h = new History(p0, { kind: 'User' }, gen())
    // record a second snapshot (an unrelated edit) so there are two entries to patch
    const p1 = withRoot(p0, { duration_us: 5_000_000 })
    h.record({ op_id: gen(), actor: { kind: 'User' }, timestamp: '<TS>', summary: 's', label_key: KEY, affected: [], snapshot: p1 })
    const id = '00000000-0000-0000-0000-0000000000aa'
    h.replaceMediaPoolEverywhere({ [id]: mediaItem(id) })
    expect(Object.keys(h.current().media_pool)).toEqual([id]) // head patched
    const earlier = h.undo()! // back to the Initial snapshot
    expect(Object.keys(earlier.media_pool)).toEqual([id])       // earlier snapshot patched too (durable across undo)
    expect(root(earlier).duration_us).toBe(0)             // pool-only patch leaves the rest intact
  })
})
