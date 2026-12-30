// apps/desktop/src/main/mcp/compositionShots.ts
//
// `analyze_composition_shots`: what a composition shows, shot by shot, in
// timeline time. Pure: the project and each source's shot list in, the
// composition's shots out; the host (`server.ts`) reads the source shot lists,
// cached descriptions and the sheet. See docs/mcp.md § Analysis tools.

import type { Layer, Project } from '../state/model'
import { contentAtUs, localAtContent } from '../../renderer/layerTiming'
import { approximateTime, exactTime } from '../../renderer/timeMapping'

/** One source shot, source µs, as `analyze_clips` answers it. */
export interface SourceShotSpan { src_start_us: number; src_end_us: number }

/** What the picture is during a composition shot: a video's shot, a still, a
 *  Group (one shot, not looked into), or nothing (`gap`, black). */
export type CompositionShotKind = 'video' | 'image' | 'group' | 'gap'

export interface CompositionShot {
  index: number
  t_start_us: number
  t_end_us: number
  duration_us: number
  kind: CompositionShotKind
  layer_id?: string
  media_id?: string
  /** The source window shown, source µs (video only). */
  src_start_us?: number
  src_end_us?: number
  /** The `index` of the source shot in `analyze_clips { clips: [{ media_id }] }` (video only;
   *  absent when the source has no shot list). */
  source_shot?: number
}

/** Twin of the Rust `ShotDurations` (`native/src/mcp/tools.rs`): the same
 *  fields and the same nearest-rank percentiles, so both tools read alike. */
export interface ShotDurations { count: number; total_us: number; min_us: number; median_us: number; mean_us: number; p90_us: number; max_us: number }

export function shotDurations(values: readonly number[]): ShotDurations | null {
  if (!values.length) return null
  const d = [...values].sort((a, b) => a - b), n = d.length
  const total = d.reduce((a, b) => a + b, 0)
  return {
    count: n, total_us: total, min_us: d[0]!,
    median_us: Math.trunc((d[Math.trunc((n - 1) / 2)]! + d[Math.trunc(n / 2)]!) / 2),
    mean_us: Math.trunc(total / n),
    p90_us: d[Math.max(1, Math.ceil((n * 90) / 100)) - 1]!,
    max_us: d[n - 1]!,
  }
}

/** A picture layer: footage, an untagged still, or a Group. Text, Motifs,
 *  colour mattes and tagged graphics (a logo, a lower third) sit over the
 *  picture and are not shots. A picture-in-picture clip above the base still
 *  counts as what is shown: placement is not read. */
function pictureKind(layer: Layer): CompositionShotKind | null {
  const p = layer.params
  if (p.kind === 'VideoClip') return 'video'
  if (p.kind === 'ImageOverlay') return p.graphic_role === null ? 'image' : null
  if (p.kind === 'CompositionRef') return 'group'
  return null
}

/** A cut between two pieces of one source that plays on (a split with nothing
 *  removed) is not a picture change. */
const CONTINUOUS_US = 1000

/** The composition's shots in time order. A cut is a change of the topmost
 *  picture layer (tracks are bottom-first; at a cut the incoming layer owns the
 *  frame) or a source shot boundary inside the clip on top. `shotsOf` answers a
 *  media's source shots, or null when it has none. */
export function compositionShots(project: Project, compositionId: string, shotsOf: (mediaId: string) => readonly SourceShotSpan[] | null): CompositionShot[] {
  const comp = project.compositions[compositionId]
  if (!comp) throw new Error(`no composition ${compositionId}`)
  const end = comp.duration_us
  const stack: Array<{ layer: Layer; kind: CompositionShotKind; z: number }> = []
  comp.tracks.forEach((track, z) => {
    if (!track.enabled) return
    for (const layer of track.layers) {
      const kind = layer.enabled ? pictureKind(layer) : null
      if (kind && layer.t_end_us > 0 && layer.t_start_us < end) stack.push({ layer, kind, z })
    }
  })
  const edges = new Set<number>([0, end])
  for (const { layer } of stack) edges.add(Math.max(0, layer.t_start_us)).add(Math.min(end, layer.t_end_us))
  // Source shot boundaries projected onto every clip; only the top clip's
  // count, which the per-interval pick below decides.
  for (const { layer } of stack) {
    if (layer.params.kind !== 'VideoClip') continue
    for (const s of shotsOf(layer.params.media) ?? []) {
      const t = layer.t_start_us + approximateTime(localAtContent(layer.params, exactTime(s.src_start_us)))
      if (t > layer.t_start_us && t < layer.t_end_us && t > 0 && t < end) edges.add(Math.round(t))
    }
  }
  const times = [...edges].sort((a, b) => a - b)
  const out: CompositionShot[] = []
  for (let i = 0; i + 1 < times.length; i++) {
    const a = times[i]!, b = times[i + 1]!
    let top: (typeof stack)[number] | null = null
    for (const c of stack) if (c.layer.t_start_us <= a && b <= c.layer.t_end_us && (!top || c.z > top.z)) top = c
    const piece = describe(top, a, b, shotsOf)
    const prev = out[out.length - 1]
    if (prev && samePicture(prev, piece)) {
      prev.t_end_us = b; prev.duration_us = b - prev.t_start_us
      if (piece.src_end_us !== undefined) prev.src_end_us = piece.src_end_us
    } else out.push({ ...piece, index: out.length })
  }
  return out
}

function describe(top: { layer: Layer; kind: CompositionShotKind } | null, a: number, b: number, shotsOf: (mediaId: string) => readonly SourceShotSpan[] | null): Omit<CompositionShot, 'index'> {
  const base = { t_start_us: a, t_end_us: b, duration_us: b - a }
  if (!top) return { ...base, kind: 'gap' }
  const { layer, kind } = top
  const p = layer.params
  if (p.kind === 'VideoClip') {
    const src0 = Math.round(contentAtUs(p, a - layer.t_start_us)), src1 = Math.round(contentAtUs(p, b - layer.t_start_us))
    const mid = (src0 + src1) / 2
    const shots = shotsOf(p.media)
    const n = shots ? shots.findIndex((s) => s.src_start_us <= mid && mid < s.src_end_us) : -1
    return { ...base, kind, layer_id: layer.id, media_id: p.media, src_start_us: src0, src_end_us: src1, ...(n >= 0 ? { source_shot: n } : {}) }
  }
  if (p.kind === 'ImageOverlay') return { ...base, kind, layer_id: layer.id, media_id: p.media }
  return { ...base, kind, layer_id: layer.id }
}

function samePicture(prev: CompositionShot, next: Omit<CompositionShot, 'index'>): boolean {
  if (prev.kind !== next.kind) return false
  if (prev.kind === 'gap') return true
  if (prev.kind !== 'video') return prev.layer_id === next.layer_id
  if (prev.media_id !== next.media_id || prev.source_shot !== next.source_shot) return false
  return Math.abs((next.src_start_us ?? 0) - (prev.src_end_us ?? 0)) <= CONTINUOUS_US
}

/** The description text that best covers a shot's source window: the segment
 *  overlapping it most, or null. */
export function bestSegmentText(segments: ReadonlyArray<{ src_start_us: number; src_end_us: number; text: string }>, src0: number, src1: number): string | null {
  let best: string | null = null, bestOverlap = 0
  for (const s of segments) {
    const overlap = Math.min(src1, s.src_end_us) - Math.max(src0, s.src_start_us)
    if (overlap > bestOverlap && s.text.trim()) { best = s.text.trim(); bestOverlap = overlap }
  }
  return best
}

/** Twins of `frame_sheet::{CELL_SPAN_US, MAX_CELLS_PER_SHOT, SHEET_MAX_CELLS}`
 *  (`native/src/jobs/frame_sheet.rs`): a cell per started 4 s of a shot, at
 *  most six, 24 to a sheet, so both sheets read alike. */
export const CELL_SPAN_US = 4_000_000
export const MAX_CELLS_PER_SHOT = 6
export const SHEET_MAX_CELLS = 24

export interface SheetCell { media_id: string; src_us: number; label: string }

/** The cells a shot draws: for video, the middles of equal parts of the source
 *  window it plays, one per started 4 s, the first labelled `#index start
 *  +duration` and the rest `#index time`, timeline seconds (the labels
 *  `analyze_clips` writes in source seconds); a still's only frame; none for a
 *  Group or a gap. */
export function sheetCells(shot: CompositionShot): SheetCell[] {
  const first = `#${shot.index} ${(shot.t_start_us / 1e6).toFixed(2)}s +${(shot.duration_us / 1e6).toFixed(2)}s`
  if (shot.kind === 'image') return [{ media_id: shot.media_id!, src_us: 0, label: first }]
  if (shot.kind !== 'video') return []
  const n = Math.min(MAX_CELLS_PER_SHOT, Math.max(1, Math.ceil(shot.duration_us / CELL_SPAN_US)))
  return Array.from({ length: n }, (_, i) => {
    const part = (2 * i + 1) / (2 * n)
    const src = Math.round(shot.src_start_us! + (shot.src_end_us! - shot.src_start_us!) * part)
    const t = shot.t_start_us + shot.duration_us * part
    return { media_id: shot.media_id!, src_us: src, label: i === 0 ? first : `#${shot.index} ${(t / 1e6).toFixed(2)}s` }
  })
}
