import { dirname } from 'node:path'
import type { MotifBakeSnapshot, MotifPlaybackRequest } from '../../../shared/motifs/baking'
import { hashCacheKey } from '../../../shared/motifs/cacheKey'
import { fitsMotifFrame } from '../../../shared/motifs/limits'
import type { MotifInput, PictureAnswer, PictureCommand } from '../../../shared/nativeViewer'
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
  subscribe(request: MotifPlaybackRequest, listener: (snapshot: MotifBakeSnapshot) => void): () => void
} | undefined

type Source = { cacheKey: string, hash: string, frames: number }

export type BakeFailure = (absence: Parameters<SequencePlan['miss']>[0], error: string) => void

export function createSequences(nextKey: () => bigint, changed: () => void,
  send: (command: PictureCommand) => void, failed: BakeFailure, store?: MotifStore) {
  const keys = new Map<string, Pick<StoredSequence, 'key' | 'width' | 'height'>>()
  let stop: (() => void) | undefined

  function cancel() {
    stop?.()
    stop = undefined
  }

  function plan(layers: MotifInput[], answer: PictureAnswer): SequencePlan {
    const bake = store?.()
    if (!bake) refuse(layers[0].layerId, 'store unavailable')
    if (answer.kind !== 'sequences') refuse(layers[0].layerId, 'unavailable')
    const { id, decisions } = answer
    const bindings: Record<string, StoredSequence> = Object.create(null)
    const sources = new Map<bigint, Source>()
    for (const [i, { layerId, grid }] of layers.entries()) {
      const d = decisions?.[i]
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
      miss(absence) {
        const { key, ranges } = absence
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
        let reported = false
        function failure(reason: string) {
          if (reported) return
          reported = true
          failed(absence, reason)
        }
        const request = { kind: 'bake' as const, id, cacheKey, ranges }
        stop = bake.subscribe(request, snapshot => {
          if (covers(snapshot)) {
            cancel()
            changed()
            return
          }
          const status = snapshot.statuses[cacheKey]
          if (status?.phase === 'error' || status?.reason === 'disk') failure(status.error!)
        })
        try { send(request) }
        catch (error) { failure(String(error)) }
      },
    }
  }

  return { plan, cancel, get waiting() { return !!stop }, clear: () => keys.clear() }
}
