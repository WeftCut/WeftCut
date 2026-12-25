import { fitsMotifFrame } from '../../../shared/motifs/limits'
import type { MotifDecision, MotifInput } from '../../../shared/nativeViewer'
import { TimeMappingError, type ExactTime } from '../../../shared/timeMapping'
import { getMotif, motifUnavailable } from '../motifs/catalog'
import { motifFrameDescriptor } from '../motifs/motifFrameDescriptor'

export function describeMotif({ view, grid, durationUs, listed }: MotifInput): MotifDecision {
  if (!listed) return { reason: 'missing from project' }
  const motif = getMotif(view.motif_id)
  if (!motif) return { reason: motifUnavailable(view.motif_id)?.status ?? 'missing' }
  try {
    let startUs!: ExactTime, rate!: ExactTime
    const d = motifFrameDescriptor(view, 0, durationUs, grid.num, grid.den, motif, undefined,
      (start, speed) => { startUs = start; rate = speed })
    if (!d) return { reason: 'invalid' }
    if (!fitsMotifFrame(d.renderW, d.renderH)) return { reason: 'size exceeds limits' }
    return { cacheKey: d.cacheKey, width: d.renderW, height: d.renderH, frames: d.contentDurationFrames,
      grid: { num: d.fpsNum, den: d.fpsDen }, startUs, rate }
  } catch (error) {
    if (error instanceof TimeMappingError) return { reason: 'invalid' }
    throw error
  }
}
