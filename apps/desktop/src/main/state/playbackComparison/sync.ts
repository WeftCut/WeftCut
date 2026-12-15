import type { AudioRole, Layer } from '../model'
import { clockAt, firstEndingAfter, placeAt, sameInput, sliceAt, type Item, type Side, type Timeline } from './signature'

/** Layers whose content is a stretch of source time: only their displacement
 *  says anything about sync (a title or a colour has no source to drift
 *  against the picture). */
const SYNCED_KINDS: ReadonlySet<Layer['params']['kind']> = new Set(['VideoClip', 'Audio', 'CompositionRef'])

/** What a modified stretch says about sync, before its range is joined with
 *  its neighbours. */
export interface SyncFacts {
  /** As `ChangedRange.sync_offset_us`, `sound_lag_us`, `sound_role`,
   *  `sync_between` and `sync_bound`; absent unless two displacements differ. */
  offset?: number
  lag?: number
  role?: AudioRole
  between?: 'picture' | 'sound'
  bound?: true
  /** Everything playing on either side plays with the same values somewhere
   *  on the other side, and so does every transition — save content that
   *  plays nowhere now (`goneUntil`). */
  same: boolean
  /** Where baseline content that plays nowhere now stops, -Infinity when
   *  none: a hole the picture closed up over. Sync-only holds only while it
   *  lies at the range's onset, within the offset (`goneAtOnset`). */
  goneUntil: number
}

/** One composition's layers on each side, by id. */
export interface Entities {
  before: ReadonlyMap<string, Layer>; now: ReadonlyMap<string, Layer>
  /** Layer id → the links holding it on either side. */
  links: ReadonlyMap<string, readonly string[]>
}

/** The layers playing in `[t0, t1)` of `tl`, by id. */
function playingIn(tl: Timeline, t0: number, t1: number): Map<string, Item> {
  const items = new Map<string, Item>()
  for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
    const sl = tl.slices[i]!
    for (const x of sl.items) items.set(x.layer.id, x)
  }
  return items
}

/** The items of one thing whose content is a stretch of source time, in
 *  content order, for finding the ones that play a given stretch of it. */
interface Shelf { items: Item[]; spans: [number, number][]; longest: number }

/** What a timeline plays, for finding where a stretch of content plays on
 *  it. */
interface Contents {
  tl: Timeline
  /** Every item that plays, by layer id. */
  byId: Map<string, Item>
  /** The items that play by position (`Item.timed`), by what they play. */
  shelves: Map<string, Shelf>
}

const contentsKept = new WeakMap<Timeline, Contents>()
function contentsOf(tl: Timeline): Contents {
  const hit = contentsKept.get(tl)
  if (hit) return hit
  const byId = new Map<string, Item>()
  for (const sl of tl.slices) {
    for (const x of sl.items) if (!byId.has(x.layer.id)) byId.set(x.layer.id, x)
  }
  const byKey = new Map<string, Item[]>()
  for (const x of byId.values()) {
    if (!x.timed) continue
    const of = byKey.get(x.key)
    if (of) of.push(x)
    else byKey.set(x.key, [x])
  }
  const shelves = new Map<string, Shelf>()
  for (const [key, items] of byKey) {
    const order = items.map(x => ({ x, span: contentSpanOf(x, x.layer.t_start_us, x.layer.t_end_us) })).sort((p, q) => p.span[0] - q.span[0])
    shelves.set(key, { items: order.map(o => o.x), spans: order.map(o => o.span), longest: order.reduce((m, o) => Math.max(m, o.span[1] - o.span[0]), 0) })
  }
  const out: Contents = { tl, byId, shelves }
  contentsKept.set(tl, out)
  return out
}

/** The content time `x` plays over `[t0, t1)`. */
function contentSpanOf(x: Item, t0: number, t1: number): [number, number] {
  const a = clockAt(x, t0).src_us, e = clockAt(x, t1).src_us
  return a <= e ? [a, e] : [e, a]
}

/** The items on `shelf` whose content overlaps `[from, to)`. */
function onShelf(shelf: Shelf, from: number, to: number): Item[] {
  let lo = 0, hi = shelf.spans.length
  const floor = from - shelf.longest
  while (lo < hi) { const mid = (lo + hi) >> 1; if (shelf.spans[mid]![0] < floor) lo = mid + 1; else hi = mid }
  const out: Item[] = []
  for (let i = lo; i < shelf.spans.length && shelf.spans[i]![0] < Math.max(to, from + 1); i++) if (shelf.spans[i]![1] > from) out.push(shelf.items[i]!)
  return out
}

/** How far each colour, text or still that both timelines hold moved, now
 *  minus baseline, by its start and by its end. Such a layer has no source to
 *  be followed by: the pieces of one cut since play as far off as it does. */
const untimedMovesKept = new WeakMap<Contents, WeakMap<Contents, number[]>>()
function untimedMoves(before: Contents, now: Contents): number[] {
  let byNow = untimedMovesKept.get(before)
  if (!byNow) untimedMovesKept.set(before, byNow = new WeakMap())
  let moves = byNow.get(now)
  if (moves) return moves
  const found = new Set<number>()
  for (const x of before.byId.values()) {
    if (x.timed) continue
    const y = now.byId.get(x.layer.id)
    if (!y || y.timed || y.key !== x.key) continue
    found.add(y.layer.t_start_us - x.layer.t_start_us).add(y.layer.t_end_us - x.layer.t_end_us)
  }
  found.delete(0)
  byNow.set(now, moves = [...found])
  return moves
}

/** `parts` less `[a, e)`. */
function less(parts: readonly [number, number][], a: number, e: number): [number, number][] {
  const out: [number, number][] = []
  for (const [p, q] of parts) {
    if (e <= p || a >= q) { out.push([p, q]); continue }
    if (a > p) out.push([p, a])
    if (e < q) out.push([e, q])
  }
  return out
}

/** A layer playing in a stretch, followed to where the other side plays its
 *  content. */
interface Followed {
  x: Item
  /** What of its time in the stretch no layer of the other side answers yet. */
  left: [number, number][]
  /** Some layer of the other side plays some of its content. */
  found: boolean
  /** Everything found plays the same there. */
  same: boolean
  /** Where, in its own time, what answers for its content changes. */
  edges: number[]
}

/** Both sides of a stretch, each layer followed onto the other side. */
interface Following {
  fromNow: Followed[]; fromBefore: Followed[]
  /** Layer id → how far its content moved, now minus baseline, for the kinds
   *  whose displacement says something about sync (`SYNCED_KINDS`). */
  deltas: Map<string, Set<number>>
}

/** `[b, b1)` of `tla` on the baseline and `[c, c1)` of `tlb` now, each layer
 *  followed to where the other side plays its content, whichever layer plays
 *  it there: its displacement is how far that moved, so a razor split inside
 *  the stretch changes nothing. The same layer is asked first, then the
 *  nearest; a layer answers for a stretch of its content once, so a copy laid
 *  over its original is not the original. A Group is one layer, its content
 *  the Group's own time. */
export function follow(A: Side, tla: Timeline, b: number, b1: number, B: Side, tlb: Timeline, c: number, c1: number): Following {
  const deltas = new Map<string, Set<number>>()
  // Baseline first, as the alignment compares.
  const samePlay = (bx: Item, bt: number, cx: Item, ct: number, d: number) => {
    // Shelves hold one representative per layer. Transitions belong to
    // the slice where the matched source instant actually plays.
    const x = sliceAt(tla, bt)?.items.find(i => i.layer === bx.layer)
    const y = sliceAt(tlb, ct)?.items.find(i => i.layer === cx.layer)
    return !!x && !!y && sameInput(A, x, bt, B, y, ct, d)
  }
  /** One side's layers in the stretch `[t0, t1)`, to be followed onto `to`;
   *  `sign` turns a shift onto that side into now minus baseline. */
  const side = (items: Iterable<Item>, t0: number, t1: number, to: Contents, sign: 1 | -1) => {
    const taken = new Map<Layer, [number, number][]>()
    const all: Followed[] = [...items].map(x => ({ x, left: [[Math.max(t0, x.layer.t_start_us), Math.min(t1, x.layer.t_end_us)]], found: false, same: true, edges: [] }))
    /** `f` takes what is free of `y` where `y`, `shift` away, plays what
     *  `f.x` still lacks; with `alike`, only where it plays the same. */
    const take = (f: Followed, y: Item, shift: number, alike: boolean) => {
      let held = taken.get(y.layer)
      for (const [u, v] of f.left) {
        const p = Math.max(u, y.layer.t_start_us - shift), q = Math.min(v, y.layer.t_end_us - shift)
        if (q <= p) continue
        let free: [number, number][] = [[p + shift, q + shift]]
        for (const [g, h] of held ?? []) free = less(free, g, h)
        for (const [g, h] of free) {
          const same = sign === 1 ? samePlay(f.x, g - shift, y, g, h - g) : samePlay(y, g, f.x, g - shift, h - g)
          if (alike && !same) continue
          if (!held) taken.set(y.layer, held = [])
          held.push([g, h])
          f.left = less(f.left, g - shift, h - shift)
          f.edges.push(g - shift, h - shift)
          f.found = true
          if (!same) f.same = false
          if (!SYNCED_KINDS.has(f.x.layer.params.kind)) continue
          let ds = deltas.get(f.x.layer.id)
          if (!ds) deltas.set(f.x.layer.id, ds = new Set())
          ds.add(sign * shift)
        }
      }
    }
    /** How far from `f.x`'s place `y` plays the content `f.x` plays. */
    const shiftTo = (f: Followed, y: Item) => { const s = f.left[0]?.[0] ?? f.x.layer.t_start_us; return placeAt(y, clockAt(f.x, s)) - s }
    return {
      all,
      /** The same layer on the other side, where it still plays that content. */
      own: () => {
        for (const f of all) {
          const y = to.byId.get(f.x.layer.id)
          if (!y || y.timed !== f.x.timed || (f.x.timed && y.key !== f.x.key)) continue
          take(f, y, f.x.timed ? shiftTo(f, y) : y.layer.t_start_us - f.x.layer.t_start_us, false)
        }
      },
      /** Whichever other layers play the content a timed layer still lacks,
       *  the least displaced first. */
      others: () => {
        for (const f of all) {
          if (!f.x.timed || f.left.length === 0) continue
          const shelf = to.shelves.get(f.x.key)
          if (!shelf) continue
          const [from, until] = contentSpanOf(f.x, f.left[0]![0], f.left.at(-1)![1])
          const found = onShelf(shelf, from, until).filter(y => y.layer.id !== f.x.layer.id).map(y => ({ y, shift: shiftTo(f, y) }))
          for (const { y, shift } of found.sort((p, q) => Math.abs(p.shift) - Math.abs(q.shift))) take(f, y, shift, false)
        }
      },
      /** The other pieces of a colour, a text or a still, looked for as far
       *  off as the followed content went or as any such layer moved
       *  (`untimedMoves`). */
      untimed: (moves: Iterable<number>) => {
        for (const f of all) {
          if (f.x.timed) continue
          for (const d of moves) {
            for (const [u, v] of [...f.left]) {
              const seen = new Set<Layer>()
              for (let i = firstEndingAfter(to.tl, u + sign * d); i < to.tl.slices.length && to.tl.slices[i]!.start < v + sign * d; i++) {
                for (const y of to.tl.slices[i]!.items) {
                  if (y.timed || y.key !== f.x.key || seen.has(y.layer)) continue
                  seen.add(y.layer)
                  take(f, y, sign * d, true)
                }
              }
            }
          }
        }
      },
    }
  }
  const was = playingIn(tla, b, b1), is = playingIn(tlb, c, c1)
  const fromNow = side(is.values(), c, c1, contentsOf(tla), -1), fromBefore = side(was.values(), b, b1, contentsOf(tlb), 1)
  for (const s of [fromNow, fromBefore]) s.own()
  for (const s of [fromNow, fromBefore]) s.others()
  const moves = new Set<number>([0])
  for (const ds of deltas.values()) for (const d of ds) moves.add(d)
  for (const d of untimedMoves(contentsOf(tla), contentsOf(tlb))) moves.add(d)
  for (const s of [fromNow, fromBefore]) s.untimed(moves)
  return { fromNow: fromNow.all, fromBefore: fromBefore.all, deltas }
}

/** Displacement is relative to a simultaneously playing source. Two
 *  consecutive shots exchanged on one track cannot drift against each other. */
function concurrent(tl: Timeline, start: number, end: number): boolean {
  for (let i = firstEndingAfter(tl, start); i < tl.slices.length && tl.slices[i]!.start < end; i++) {
    let count = 0
    for (const x of tl.slices[i]!.items) if (SYNCED_KINDS.has(x.layer.params.kind) && ++count > 1) return true
  }
  return false
}

export function syncFacts(A: Side, tla: Timeline, b: number, b1: number, B: Side, tlb: Timeline, c: number, c1: number, sides: Entities): SyncFacts {
  if (!concurrent(tla, b, b1) && !concurrent(tlb, c, c1)) return { same: false, goneUntil: -Infinity }
  const { before, now } = sides
  const { fromNow, fromBefore, deltas } = follow(A, tla, b, b1, B, tlb, c, c1)
  const all = new Set<number>()
  for (const ds of deltas.values()) for (const d of ds) all.add(d)
  let same = true, goneUntil = -Infinity
  for (const f of fromNow) if (!f.found || !f.same || f.left.length > 0) same = false
  for (const f of fromBefore) {
    if (!f.found) { goneUntil = Math.max(goneUntil, Math.min(b1, f.x.layer.t_end_us)) }
    else if (!f.same || f.left.length > 0) same = false
  }
  if (all.size < 2) return { same: false, goneUntil }
  const facts: SyncFacts = { offset: Math.max(...all) - Math.min(...all), same, goneUntil }
  const sound = new Set<number>(), picture = new Set<number>(), dialogue = new Set<number>(), roles = new Set<AudioRole>()
  const byLink = new Map<string, Set<number>>()
  for (const [id, ds] of deltas) {
    const p = (now.get(id) ?? before.get(id))!.params
    for (const d of ds) {
      (p.kind === 'Audio' ? sound : picture).add(d)
      if (p.kind === 'Audio' && p.role === 'dialogue') dialogue.add(d)
      for (const link of sides.links.get(id) ?? []) {
        let at = byLink.get(link)
        if (!at) byLink.set(link, at = new Set())
        at.add(d)
      }
    }
    if (p.kind === 'Audio') roles.add(p.role)
  }
  if (sound.size === 0) facts.between = 'picture'
  else if (picture.size === 0) facts.between = 'sound'
  if (sound.size === 1 && picture.size === 1) {
    facts.lag = [...sound][0]! - [...picture][0]!
    if (roles.size === 1) facts.role = [...roles][0]!
  }
  // Members of one link (as linked on either side) play apart, or dialogue
  // plays apart from picture: sync the edit was bound to keep.
  const dialogueApart = dialogue.size > 0 && picture.size > 0 && (dialogue.size > 1 || picture.size > 1 || !picture.has([...dialogue][0]!))
  if (dialogueApart || [...byLink.values()].some(ds => ds.size > 1)) facts.bound = true
  return facts
}

/** Whether content gone from the baseline lies at the onset of a range
 *  starting at `beforeStart`, within its offset — the hole the rest closed up
 *  over, which the range's start already marks. Gone content further in is a
 *  removal of its own, so the range is more than out of sync. */
export const goneAtOnset = (f: SyncFacts, beforeStart: number) => f.goneUntil <= beforeStart + (f.offset ?? 0)
