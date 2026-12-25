import type { RasterText } from '../../../shared/rasterText'
import type { TextAnswer, TextCommand, TextDescription } from '../../../shared/nativeViewer'
import type { TextParams } from '../../state/model'
import { PictureRefusal } from '../document'
import type { Projection } from '../document/project'
import { maxSupplyBytes } from '../wire/codec'
import type { Host, SuppliedPicture } from '../worker'
import { viewer } from './policy'

type Entry = { id: string, picture: TextDescription | null }
type Identity = Pick<SuppliedPicture, 'key' | 'width' | 'height'>
type Request = Exclude<TextCommand, { kind: 'forget' }>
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

export function createTextPictures(send: (command: TextCommand) => void, changed: () => void,
  refused: (reason: string) => void) {
  let serial = 0n
  let nextKey = 0n
  let keys = new Map<string, Identity>()
  const cache = new Map<string, Entry>()
  const sources = new Map<bigint, string>()
  const pending = new Map<string, (answer: TextAnswer | Error) => void>()

  function forget(ids: string[]) {
    if (!ids.length) return
    try { send({ kind: 'forget', ids }) } catch { /* page gone */ }
  }

  function ask(command: Request, signal: AbortSignal) {
    return new Promise<TextAnswer>((resolve, reject) => {
      const { id } = command
      function finish(answer: TextAnswer | Error) {
        pending.delete(id)
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (answer instanceof Error) reject(answer)
        else resolve(answer)
      }
      const abort = () => finish(signal.reason)
      const timer = setTimeout(() => finish(new PictureRefusal('TextTimeout')), viewer.textDeadlineMs)
      pending.set(id, finish)
      signal.addEventListener('abort', abort, { once: true })
      try { send(command) } catch { finish(new PictureRefusal('TextUnavailable')) }
    })
  }

  async function prepare(compositions: Projection['compositions'], signal: AbortSignal) {
    const wanted = new Map<string, { text: RasterText, layers: string[] }>()
    for (const c of Object.values(compositions)) for (const track of c.tracks) for (const { params, id } of track.layers) {
      if (params.kind !== 'Text') continue
      const text = rasterInput(params)
      const signature = JSON.stringify(text)
      const item = wanted.get(signature)
      if (item) item.layers.push(id)
      else wanted.set(signature, { text, layers: [id] })
    }
    const unused = []
    for (const [signature, entry] of cache) if (!wanted.has(signature)) {
      cache.delete(signature)
      unused.push(entry.id)
    }
    forget(unused)

    const pictures: Record<string, SuppliedPicture | null> = Object.create(null)
    const active = new Map<string, Identity>()
    let total = 0n
    sources.clear()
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
        const previous = active.get(picture.key) ?? keys.get(picture.key)
        const key = previous?.key ?? ++nextKey
        const { width, height, frame } = picture
        if (previous && (previous.width !== width || previous.height !== height)) throw new PictureRefusal('TextConflict')
        if (!active.has(picture.key)) {
          total += BigInt(width * height * 4)
          if (total > viewer.storeBytes) throw new PictureRefusal('TextStore')
          active.set(picture.key, { key, width, height })
          sources.set(key, id)
        }
        binding = { key, width, height, frame }
      }
      for (const layer of layers) pictures[layer] = binding
    }
    keys = active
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
      if (!signal.aborted && error instanceof PictureRefusal) refused(error.message)
      return null
    }
  }

  return {
    prepare, pullPicture,
    receive(value: unknown) {
      if (!value || typeof value !== 'object') return
      const answer = value as TextAnswer
      if (answer.kind === 'fonts') {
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
    gone() { if (pending.size) refused('TextPageGone') },
    clear() {
      forget([...cache.values()].map(e => e.id))
      cache.clear()
      sources.clear()
      keys.clear()
    },
  }
}
