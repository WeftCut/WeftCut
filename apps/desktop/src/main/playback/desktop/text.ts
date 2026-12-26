import type { RasterText } from '../../../shared/rasterText'
import type { PictureAnswer, PictureCommand, TextDescription } from '../../../shared/nativeViewer'
import type { TextParams } from '../../state/model'
import { PictureRefusal } from '../document'
import type { Projection } from '../document/project'
import { maxSupplyBytes } from '../wire/codec'
import type { Host, Spec, SuppliedPicture } from '../worker'
import { createSequences, type BakeFailure, type MotifStore } from './motif'
import { viewer } from './policy'

type Entry = { id: string, picture: TextDescription | null, identity?: Identity }
type Identity = Pick<SuppliedPicture, 'key' | 'width' | 'height'>
type Request = Exclude<PictureCommand, { kind: 'forget' | 'bake' }>
export const maxPictureSide = 8192

function rasterInput(p: Omit<TextParams, 'graphic_role'>): RasterText {
  const { content, font, align, valign, box_w, box_h, line_height, letter_spacing, outline, shadow } = p
  // The adapter refuses changing colours before it looks up pixels.
  const color = p.color.mode === 'Static' ? p.color.value : p.color.value[0]?.value
  if (!color) throw new PictureRefusal('TextColor')
  return { content, font_family: font.family, font_size_px: font.size_px, weight: font.weight, italic: font.italic,
    color, align, valign, box_w, box_h, line_height, letter_spacing, outline, shadow }
}

function description(value: unknown): TextDescription | null {
  if (value === null) return null
  const { key, width, height, frame } = (value ?? {}) as TextDescription
  if (typeof key !== 'string' || !key) throw new PictureRefusal('TextKey')
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= maxPictureSide)
    || BigInt(width * height * 4) > maxSupplyBytes) throw new PictureRefusal('TextExtent')
  if (!frame || ![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite)
    || frame.width <= 0 || frame.height <= 0) throw new PictureRefusal('TextFrame')
  return { key, width, height, frame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height } }
}

export function createPictures(send: (command: PictureCommand) => void, changed: () => void,
  refused: (reason: string) => void, failed: BakeFailure, store?: MotifStore) {
  let serial = 0n
  let nextKey = 0n
  const motifs = createSequences(() => ++nextKey, () => {
    forgetMotifs()
    changed()
  }, send, failed, store)
  let motifRequest: { id: string, layer: string } | undefined
  const keys = new Map<string, Identity>()
  const groups = new WeakMap<NonNullable<Spec['pictures']>, Entry[]>()
  const held = new Set<Entry[]>()
  const known = new Set<Entry>()
  const cache = new Map<string, Entry>()
  const sources = new Map<bigint, string>()
  const pending = new Map<string, (answer: PictureAnswer | Error) => void>()

  function forget(ids: string[]) {
    if (!ids.length) return
    try { send({ kind: 'forget', ids }) } catch { /* page gone */ }
  }

  function collect() {
    const live = new Set(cache.values())
    for (const group of held) for (const entry of group) live.add(entry)
    const unused = []
    sources.clear()
    keys.clear()
    for (const entry of known) {
      if (!live.has(entry)) {
        known.delete(entry)
        unused.push(entry.id)
      } else if (entry.picture && entry.identity) {
        keys.set(entry.picture.key, entry.identity)
        sources.set(entry.identity.key, entry.id)
      }
    }
    forget(unused)
  }

  function hold(pictures: NonNullable<Spec['pictures']>) {
    const group = groups.get(pictures)!.slice()
    held.add(group)
    return () => {
      held.delete(group)
      collect()
    }
  }

  function ask(command: Request, signal: AbortSignal) {
    return new Promise<PictureAnswer>((resolve, reject) => {
      const { id } = command
      function finish(answer: PictureAnswer | Error) {
        pending.delete(id)
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (answer instanceof Error) reject(answer)
        else resolve(answer)
      }
      const abort = () => finish(signal.reason)
      const failure = (cause: string) => new PictureRefusal(command.kind === 'motifs'
        ? `Motif layer ${command.layers[0].layerId} ${cause}` : 'Text' + cause)
      const timer = setTimeout(() => finish(failure('Timeout')), viewer.textDeadlineMs)
      pending.set(id, finish)
      signal.addEventListener('abort', abort, { once: true })
      try { send(command) } catch { finish(failure('Unavailable')) }
    })
  }

  function forgetMotifs() {
    motifs.cancel()
    if (motifRequest) forget([motifRequest.id])
    motifRequest = undefined
  }

  async function sequences(layers: Projection['motifs'], signal: AbortSignal) {
    const id = String(++serial)
    motifRequest = { id, layer: layers[0].layerId }
    const answer = await ask({ kind: 'motifs', id, layers }, signal)
    return motifs.plan(layers, answer)
  }

  async function prepare(compositions: Projection['compositions'], signal: AbortSignal) {
    forgetMotifs()
    const wanted = new Map<string, { text: RasterText, layers: string[] }>()
    for (const c of Object.values(compositions)) for (const track of c.tracks) for (const { params, id } of track.layers) {
      if (params.kind !== 'Text') continue
      const text = rasterInput(params)
      const signature = JSON.stringify(text)
      const item = wanted.get(signature)
      if (item) item.layers.push(id)
      else wanted.set(signature, { text, layers: [id] })
    }
    for (const signature of cache.keys()) if (!wanted.has(signature)) cache.delete(signature)
    collect()

    const pictures: Record<string, SuppliedPicture | null> = Object.create(null)
    for (const [signature, { text, layers }] of wanted) {
      let entry = cache.get(signature)
      if (!entry) {
        const id = String(++serial)
        try {
          const answer = await ask({ kind: 'describe', id, text }, signal)
          signal.throwIfAborted()
          if (answer.kind === 'faceUnavailable') throw new PictureRefusal('TextFaceUnavailable')
          if (answer.kind !== 'description') throw new PictureRefusal('TextUnavailable')
          entry = { id, picture: description(answer.picture) }
          cache.set(signature, entry)
          known.add(entry)
        } catch (error) {
          forget([id])
          throw error
        }
      }
      const { picture, id } = entry
      let binding: SuppliedPicture | null = null
      if (picture) {
        // Intern the complete page key without truncating a digest. A retired
        // number is never reassigned on a still-live worker.
        const previous = keys.get(picture.key)
        const key = previous?.key ?? ++nextKey
        const { width, height, frame } = picture
        if (previous && (previous.width !== width || previous.height !== height)) throw new PictureRefusal('TextConflict')
        entry.identity = { key, width, height }
        keys.set(picture.key, entry.identity)
        sources.set(key, id)
        binding = { key, width, height, frame }
      }
      for (const layer of layers) pictures[layer] = binding
    }
    groups.set(pictures, [...cache.values()])
    return pictures
  }

  const pullPicture: NonNullable<Host['pullPicture']> = async ({ key, width, height }, signal) => {
    const description = sources.get(key)
    if (!description) return null
    try {
      const answer = await ask({ kind: 'raster', id: String(++serial), description }, signal)
      if (answer.kind !== 'pixels' || !(answer.bytes instanceof Uint8Array)
        || answer.bytes.byteLength !== width * height * 4) throw new PictureRefusal('TextPixels')
      return answer.bytes
    } catch (error) {
      if (!signal.aborted) throw error
      return null
    }
  }

  return {
    prepare, sequences, pullPicture, hold,
    cancelBake() {
      if (motifs.waiting) forgetMotifs()
    },
    receive(value: unknown) {
      if (!value || typeof value !== 'object') return
      const answer = value as PictureAnswer
      if (answer.kind === 'motifsChanged') {
        if (motifRequest && answer.id === motifRequest.id) changed()
      } else if (answer.kind === 'fonts') {
        if (!Array.isArray(answer.ids)) return
        const ids = new Set(answer.ids)
        let dirty = false
        for (const [signature, entry] of cache) if (ids.has(entry.id)) {
          cache.delete(signature)
          dirty = true
        }
        if (dirty) changed()
      } else pending.get(answer.id)?.(answer)
    },
    gone() {
      if (motifRequest && pending.has(motifRequest.id)) refused(`Motif layer ${motifRequest.layer} PageGone`)
      else if (pending.size) refused('TextPageGone')
    },
    clear() {
      forgetMotifs()
      motifs.clear()
      cache.clear()
      held.clear()
      collect()
    },
  }
}
