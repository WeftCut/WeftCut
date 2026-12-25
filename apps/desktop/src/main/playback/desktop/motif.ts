import { dirname } from 'node:path'
import type { MotifBakeSnapshot } from '../../../shared/motifs/baking'
import { hashCacheKey } from '../../../shared/motifs/cacheKey'
import { fitsMotifFrame } from '../../../shared/motifs/limits'
import type { MotifInput, PictureAnswer } from '../../../shared/nativeViewer'
import type { ExactTime } from '../../../shared/timeMapping'
import { motifFrameStem } from '../../motif/frameAddress'
import { PictureRefusal, type SequencePlan } from '../document'
import type { StoredSequence } from '../worker'

function refuse(layer: string, reason: string): never {
  throw new PictureRefusal(`Motif layer ${layer} ${reason}`)
}

function ratio({ num, den }: ExactTime, positive = false) {
  if (!Number.isSafeInteger(num) || (positive && num <= 0) || !Number.isSafeInteger(den) || den <= 0) throw Error()
  return { num: BigInt(num), den: BigInt(den) }
}

export type MotifStore = () => {
  root: string
  snapshot(): MotifBakeSnapshot
  reportMiss(hash: string, frame: number): void
  subscribe(listener: (snapshot: MotifBakeSnapshot) => void): () => void
} | undefined

type Source = { cacheKey: string, hash: string, frames: number }

export function createSequences(nextKey: () => bigint, changed: () => void, store?: MotifStore) {
  const keys = new Map<string, Pick<StoredSequence, 'key' | 'width' | 'height'>>()
  let stop: (() => void) | undefined

  function cancel() {
    stop?.()
    stop = undefined
  }

  function plan(layers: MotifInput[], answer: PictureAnswer): SequencePlan {
    const bake = store?.()
    if (!bake) refuse(layers[0].layerId, 'store unavailable')
    const bindings: Record<string, StoredSequence> = Object.create(null)
    const sources = new Map<bigint, Source>()
    for (const [i, { layerId, grid }] of layers.entries()) {
      const d = answer.kind === 'sequences' && answer.decisions?.[i]
      if (!d || typeof d !== 'object') refuse(layerId, 'unavailable')
      if ('reason' in d) refuse(layerId, d.reason)
      const { cacheKey, frames, width, height } = d
      if (!fitsMotifFrame(width, height) || !Number.isInteger(frames) || frames <= 0 || frames > 0xffffffff
        || typeof cacheKey !== 'string' || !cacheKey || d.grid?.num !== grid.num || d.grid.den !== grid.den)
        refuse(layerId, 'invalid description')
      const hash = hashCacheKey(cacheKey)
      const directory = dirname(motifFrameStem(bake.root, hash, 0))
      const identity = keys.get(directory) ?? { key: nextKey(), width, height }
      const { key } = identity
      if (identity.width !== width || identity.height !== height) refuse(layerId, 'conflicting size')
      keys.set(directory, identity)
      try {
        bindings[layerId] = { key, directory, width, height, frames, grid, startUs: ratio(d.startUs), rate: ratio(d.rate, true) }
      } catch { refuse(layerId, 'invalid clock') }
      const first = sources.get(key)
      if (first && first.frames !== frames) refuse(layerId, 'conflicting count')
      sources.set(key, { cacheKey, hash, frames })
    }

    return {
      bindings,
      miss({ key, ranges }) {
        const source = sources.get(key)
        if (!source || !ranges.length) return
        const { cacheKey, hash } = source

        // Both sides are sorted and unique. Walk their intersection without
        // materializing the missing frames of an unbaked sequence.
        function covers({ coverage }: MotifBakeSnapshot, report?: (frame: number) => void) {
          const present = Object.hasOwn(coverage, cacheKey) ? coverage[cacheKey] : []
          let i = 0
          let complete = true
          for (const { start, end } of ranges) {
            while (present[i] < start) i++
            const first = i
            while (present[i] < end) {
              report?.(present[i])
              i++
            }
            if (i - first !== end - start) complete = false
          }
          return complete
        }
        covers(bake.snapshot(), frame => bake.reportMiss(hash, frame))
        stop = bake.subscribe(snapshot => {
          if (!covers(snapshot)) return
          cancel()
          changed()
        })
      },
    }
  }

  return { plan, cancel, clear: () => keys.clear() }
}
