// apps/desktop/src/main/state/reviewSeen.test.ts
// Confirmed marks on changed ranges (ADR 0195): a mark holds while its range
// plays as it did when marked, follows undo, and goes with the baseline.
import { describe, it, expect } from 'vitest'
import { createActor, type ActorHandle } from './actor'
import type { Actor } from './history'
import { seededGen } from './ids'
import { blankProject, type Uuid } from './model'
import { root } from './__tests__/fixtures/project'

const S = 1_000_000
const AGENT: Actor = { kind: 'Agent', client: 'claude' }

function ok(r: ReturnType<ActorHandle['dispatch']>): unknown { if (!r.ok) throw new Error(JSON.stringify(r.error)); return r.value }
/** A colour layer, `alpha` telling it apart from the others. */
const color = (a: ActorHandle, track: Uuid, s: number, e: number, by?: Actor, alpha = 255) => {
  const id = ok(a.dispatch('add_layer', { track, kind: 'color', t_start_us: s, t_end_us: e }, by)) as Uuid
  if (alpha !== 255) ok(a.dispatch('update_layer_params', { layer: id, patch: { kind: 'Color', color: { r: 255, g: 0, b: 0, a: alpha } } }, by))
  return id
}

/** Picture A B C at [0,2) [2,4) [4,6) s, the user's; then an agent ripple
 *  deletes B (a cut point at 2 s) and lays X over C's tail at [3,4) s on
 *  the other track (an added range: C, moved, plays the same there). */
function setup() {
  const gen = seededGen()
  const a = createActor({ initial: blankProject(gen, 'seen'), idGen: gen, clock: () => '<TS>' })
  const [tA, tB] = root(a.snapshot()).tracks.map((t) => t.id)
  color(a, tA!, 0, 2 * S, undefined, 100)
  const b = color(a, tA!, 2 * S, 4 * S, undefined, 150)
  color(a, tA!, 4 * S, 6 * S, undefined, 200)
  ok(a.dispatch('ripple_delete_layers', { layers: [b] }, AGENT))
  const x = color(a, tB!, 3 * S, 4 * S, AGENT)
  return { a, tA: tA!, tB: tB!, x }
}
const ranges = (a: ActorHandle) => a.reviewState().ranges
const at = (a: ActorHandle, t: number) => ranges(a).find(r => r.t_start_us === t * S)!
const seen = (a: ActorHandle) => ranges(a).filter(r => r.seen).map(r => [r.t_start_us / S, r.t_end_us / S])

describe('confirmed marks', () => {
  it('marks one range, and moves the content revision so a reader holding the lists reads them again', () => {
    const { a } = setup()
    expect(ranges(a).map(r => [r.class, r.t_start_us / S, r.t_end_us / S])).toEqual([['removed', 2, 2], ['added', 3, 4]])
    const before = a.reviewState().content_revision
    expect(a.markReviewSeen(at(a, 2), true)).toBe(true)
    expect(seen(a)).toEqual([[2, 2]])
    expect(a.reviewState().content_revision).toBeGreaterThan(before)
    expect(a.markReviewSeen(at(a, 2), false)).toBe(true)
    expect(seen(a)).toEqual([])
  })

  it('goes when what plays in the range changes, and comes back when that is undone', () => {
    const { a, x } = setup()
    a.markReviewSeen(at(a, 3), true)
    const before = seen(a)
    ok(a.dispatch('update_layer_params', { layer: x, patch: { kind: 'Color', color: { r: 0, g: 0, b: 255, a: 255 } } }, AGENT))
    expect(before).toEqual([[3, 4]])
    expect(seen(a)).toEqual([])
    ok(a.dispatch('undo', {}))
    expect(seen(a)).toEqual([[3, 4]])
  })

  it('goes when a cut takes more of the baseline, though the cut stays where it was', () => {
    const { a, tA } = setup()
    a.markReviewSeen(at(a, 2), true)
    const first = root(a.snapshot()).tracks.find(t => t.id === tA)!.layers.find(l => l.t_start_us === 0)!
    ok(a.dispatch('trim_layer', { layer: first.id, edge: 'out', new_t_us: S }, AGENT))
    expect(ranges(a).some(r => r.seen)).toBe(false)
  })

  it('stays on a range edited around but not in', () => {
    const { a, tB } = setup()
    a.markReviewSeen(at(a, 2), true)
    color(a, tB, 5 * S, 6 * S, AGENT)
    expect(seen(a)).toEqual([[2, 2]])
  })

  it('marks nothing where no range stands', () => {
    const { a } = setup()
    const r = at(a, 3)
    expect(a.markReviewSeen({ ...r, t_start_us: r.t_start_us + 1 }, true)).toBe(false)
    expect(seen(a)).toEqual([])
  })

  it('keeps confirmations across unrelated preference and pool updates', () => {
    const { a } = setup()
    a.markReviewSeen(at(a, 3), true)
    const before = seen(a)
    ok(a.dispatch('update_role_flags', { role: 'music', patch: { muted: true } }))
    ok(a.dispatch('add_media', { id: seededGen(1000)(), kind: 'Video', duration_us: S, with_audio: false }))
    expect(seen(a)).toEqual(before)
  })

  it('does not revive a mark after undo and a new review on the very same snapshot', () => {
    const gen = seededGen()
    const a = createActor({ initial: blankProject(gen, 'review'), idGen: gen })
    const layer = color(a, root(a.snapshot()).tracks[0]!.id, 0, S)
    const edit = () => ok(a.dispatch('update_layer_params', {
      layer, patch: { kind: 'Color', color: { r: 0, g: 0, b: 255, a: 255 } },
    }, AGENT))
    edit()
    a.markReviewSeen(at(a, 0), true)
    expect(seen(a)).toEqual([[0, 1]])
    ok(a.dispatch('undo', {}))
    a.pinReviewBaseline()
    edit()
    expect(at(a, 0).class).toBe('modified')
    expect(seen(a)).toEqual([])
  })

  it('keeps a confirmed end-of-film cut point across an earlier ripple', () => {
    const gen = seededGen()
    const a = createActor({ initial: blankProject(gen, 'seen-end'), idGen: gen, clock: () => '<TS>' })
    const [tA] = root(a.snapshot()).tracks.map((t) => t.id)
    const first = color(a, tA!, 0, 2 * S, undefined, 100)
    const tail = color(a, tA!, 2 * S, 6 * S, undefined, 200)
    // Trim 2 s off the tail: creates an end-of-film cut point at 4 s.
    ok(a.dispatch('trim_layer', { layer: tail, edge: 'out', new_t_us: 4 * S }, AGENT))
    expect(ranges(a).map(r => [r.t_start_us / S, r.t_end_us / S])).toEqual([[4, 4]])
    expect(a.markReviewSeen(at(a, 4), true)).toBe(true)
    expect(seen(a)).toEqual([[4, 4]])
    // An earlier ripple shifts the tail left by 2 s: the end cut point moves to 2 s and stays confirmed.
    ok(a.dispatch('ripple_delete_layers', { layers: [first] }, AGENT))
    expect(seen(a)).toEqual([[2, 2]])
  })

  it('keeps a mark when a clip in the range is razor split', () => {
    const gen = seededGen()
    const a = createActor({ initial: blankProject(gen, 'seen-split'), idGen: gen, clock: () => '<TS>' })
    const [tA, tB] = root(a.snapshot()).tracks.map((t) => t.id)
    color(a, tA!, 0, 6 * S, undefined, 100)
    const title = color(a, tB!, 4 * S, 6 * S, undefined, 200)
    // The agent moves the title: it plays at [1,3) s now and no more at [4,6).
    ok(a.dispatch('move_layer', { layer: title, to_track: tB!, t_start_us: 1 * S, escape_link: false }, AGENT))
    expect(ranges(a).map(r => [r.class, r.t_start_us / S, r.t_end_us / S])).toEqual([['added', 1, 3], ['removed', 4, 6]])
    expect(a.markReviewSeen(at(a, 1), true)).toBe(true)
    ok(a.dispatch('split_layer', { layer: title, at_t_us: 2 * S, escape_link: false }, AGENT))
    expect(seen(a)).toEqual([[1, 3]])
  })
})
