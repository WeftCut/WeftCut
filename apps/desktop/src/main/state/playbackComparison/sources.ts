import { entityKey, rangeCauses, type ChangedRange, type EntityKey } from '../../../shared/review'
import type { Composition, Layer, Project } from '../model'
import { firstEndingAfter, instantAt, MAX_NESTING, timelineOf } from './signature'

type Span = [number, number]

/** Where the film's changed ranges actually play each Group, in that Group's
 *  clock. Multiple placements can cover a range together. */
class FilmWindows {
  private readonly spans = new Map<string, Span[]>()

  add(id: string, start: number, end: number): void {
    const list = this.spans.get(id)
    if (list) list.push([start, end])
    else this.spans.set(id, [[start, end]])
  }

  merge(): void {
    for (const list of this.spans.values()) {
      list.sort((a, b) => a[0] - b[0])
      let used = 0
      for (const span of list) {
        const last = list[used - 1]
        if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
        else list[used++] = span
      }
      list.length = used
    }
  }

  covers(id: string, start: number, end: number): boolean {
    if (start === end) return true
    const list = this.spans.get(id)
    if (!list) return false
    let lo = 0, hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (list[mid]![1] <= start) lo = mid + 1
      else hi = mid
    }
    const hit = list[lo]
    return !!hit && hit[0] <= start && hit[1] >= end
  }
}

/** One side's playback contributors. An inversion of the other side's
 *  picture order counts only where the reordered tracks play together. */
export class Sources {
  readonly windows = new FilmWindows()
  readonly layers = new Map<string, Layer>()
  private readonly transitionInputs = new Map<EntityKey, string>()
  private readonly otherOrder = new Map<string, number>()

  constructor(private readonly p: Project, other: Project, changed: ReadonlySet<EntityKey>) {
    for (const c of Object.values(p.compositions)) {
      for (const t of c.tracks) for (const l of t.layers) this.layers.set(l.id, l)
      for (const tr of c.transitions) this.transitionInputs.set(entityKey('Transition', tr.id), tr.from_layer)
      if (!changed.has(entityKey('Composition', c.id))) continue
      const tracks = other.compositions[c.id]?.tracks
      if (!tracks) continue
      const order = new Map(tracks.map((t, i) => [t.id, i]))
      for (const track of c.tracks) {
        const rank = order.get(track.id)
        if (rank !== undefined) for (const l of track.layers) this.otherOrder.set(l.id, rank)
      }
    }
  }

  input(key: EntityKey): Layer | undefined {
    const id = key.startsWith('Layer:') ? key.slice('Layer:'.length) : this.transitionInputs.get(key)
    return id === undefined ? undefined : this.layers.get(id)
  }

  collect(c: Composition, start: number, end: number, out: Set<EntityKey>, film = false, depth = 0): void {
    if (end <= start) return
    if (film && depth > 0) this.windows.add(c.id, start, end)
    const tl = timelineOf(this.p, c)
    for (let i = firstEndingAfter(tl, start); i < tl.slices.length && tl.slices[i]!.start < end; i++) {
      const s = tl.slices[i]!
      let previous = -1
      for (const { tr } of s.transitions) out.add(entityKey('Transition', tr.id))
      for (const { layer } of s.items) {
        out.add(entityKey('Layer', layer.id))
        const params = layer.params
        if (params.kind === 'Audio') {
          out.add(entityKey('AudioRole', params.role))
          continue
        }
        const rank = this.otherOrder.get(layer.id)
        if (rank !== undefined) {
          if (rank < previous) out.add(entityKey('Composition', c.id))
          previous = rank
        }
        if (params.kind === 'Motif') out.add(entityKey('Motif', params.motif_id))
        if (params.kind !== 'CompositionRef' || depth >= MAX_NESTING) continue
        const inner = this.p.compositions[params.composition]
        if (!inner) continue
        const a = instantAt(layer, Math.max(start, s.start)).src_us
        const b = instantAt(layer, Math.min(end, s.end)).src_us
        this.collect(inner, a, b, out, film, depth + 1)
      }
    }
  }
}

/** A common cause alone (e.g. a role gain) says nothing about whether a
 *  trimmed placement showed this stretch. A cut has only a baseline span. */
export function flagFilmCoverage(ranges: ChangedRange[], root: string, before: Sources, now: Sources): void {
  if (!ranges.some(r => r.composition_id !== root)) return
  const causes = new Set<EntityKey>()
  for (const r of ranges) if (r.composition_id === root) for (const id of rangeCauses(r)) causes.add(id)
  before.windows.merge()
  now.windows.merge()
  for (const r of ranges) {
    const id = r.composition_id
    if (id === root || !r.change_ids.length) continue
    if (before.windows.covers(id, r.before_start_us, r.before_end_us)
      && now.windows.covers(id, r.t_start_us, r.t_end_us)
      && rangeCauses(r).every(key => causes.has(key))) r.covered_by_film = true
  }
}
