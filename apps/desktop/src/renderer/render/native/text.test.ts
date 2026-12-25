// @vitest-environment jsdom
import { CanvasTextGenerator, CanvasTextMetrics } from 'pixi.js'
import { beforeEach, expect, test, vi } from 'vitest'
import type { FontIndex } from '../../../shared/fonts/types'
import type { RasterText } from '../../../shared/rasterText'
import type { PictureAnswer } from '../../../shared/nativeViewer'
import * as registry from '../fonts/registry'
import { whenFontIndex } from '../fonts/fontIndexStore'
import { installCjkLineBreaking } from '../fonts/lineBreak'
import { loadFontsIntoFaceSet, syncFaces } from '../fonts/loadFontsIntoFaceSet'
import { TextSprite } from '../sprite/TextSprite'
import { describeText, rasterText, servePictures } from './text'

const index: FontIndex = { revision: 0, complete: true, faces: [] }
const text: RasterText = {
  content: 'Silver foam\nMoon rising', font_family: 'Liberation Sans', font_size_px: 29,
  color: { r: 40, g: 70, b: 80, a: 170 }, weight: 400, italic: false, align: 'Left', valign: 'Top',
  outline: null, shadow: null, box_w: null, box_h: null, letter_spacing: 0, line_height: 0,
}
const ink = { r: 70, g: 10, b: 90, a: 220 }
const outline = { color: ink, width: 2.25 }
const shadow = { color: ink, offset_x: 1, offset_y: 2, blur: 1.5 }
const paint: unknown[][] = []
const read = vi.fn((x: number, y: number, w: number, h: number) => {
  const data = new Uint8ClampedArray(w * h * 4 + 2).subarray(1, -1)
  data.set([x, y, 215, 64])
  return { data }
})

beforeEach(() => {
  installCjkLineBreaking()
  paint.length = 0
  read.mockClear()
  vi.stubGlobal('CanvasRenderingContext2D', class {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    font: '', resetTransform() {}, scale(...args: number[]) { paint.push(args) }, clearRect() {},
    measureText(this: { font: string }, value: string) {
      const size = Number(/([\d.]+)px/.exec(this.font)?.[1])
      return { width: value.length * size * 0.53, actualBoundingBoxAscent: 0.8 * size, actualBoundingBoxDescent: 0.25 * size }
    },
    fillText(this: CanvasRenderingContext2D, ...args: unknown[]) {
      paint.push(['fill', this.font, this.fillStyle, this.shadowColor, this.shadowBlur, ...args])
    },
    strokeText(this: CanvasRenderingContext2D, ...args: unknown[]) {
      paint.push(['stroke', this.lineWidth, this.strokeStyle, ...args])
    },
    getImageData: read,
  } as never))
})

const boxes = [{}, { box_w: 155.25 }, { box_w: 130, box_h: 51.75 }]
function sprite(view: RasterText, anchor_x = 0.3, anchor_y = 0.8) {
  const sprite = new TextSprite({ layerId: 'cue', fontIndex: () => index })
  sprite.update({ ...view, x: 1, y: 2, scale_x: 1, scale_y: 1, opacity: 1, anchor_x, anchor_y, rotation_deg: 0 })
  return sprite
}

test.each([...boxes, { outline }, { shadow }, { box_w: 71, content: '月光照在海面上' },
  { outline, shadow, box_w: 80, box_h: 60, letter_spacing: 2, line_height: 36 }])(
  'the Pixi canvas receives the same draw calls and only the valid frame is read %j', patch => {
    const view = { ...text, ...patch }
    const s = sprite(view)
    const { canvasAndContext, frame } = CanvasTextGenerator.getCanvasAndContext({
      text: s.text.text, style: s.text.style, resolution: s.text.resolution,
    })
    const extent = [frame.width, frame.height]
    CanvasTextGenerator.returnCanvasAndContext(canvasAndContext)
    const expected = paint.splice(0)
    expect(expected.some(row => row[0] === 'fill')).toBe(true)
    const layout = describeText(view, index)!
    expect(read).not.toHaveBeenCalled()
    expect(paint).toEqual([])
    expect([layout.picture.width, layout.picture.height]).toEqual(extent)
    const release = vi.spyOn(CanvasTextGenerator, 'returnCanvasAndContext')
    const result = rasterText(layout)
    expect(paint).toEqual(expected)
    expect(read).toHaveBeenCalledExactlyOnceWith(0, 0, ...extent)
    expect(result).toEqual(new Uint8Array(read.mock.results[0]!.value.data))
    expect(release).toHaveBeenCalledOnce()
    s.dispose()
  })

test('empty lines draw nothing and readback failure returns the canvas', () => {
  const get = vi.spyOn(CanvasTextGenerator, 'getCanvasAndContext')
  for (const content of ['', '\r\n']) expect(describeText({ ...text, content, outline }, index)).toBeNull()
  expect(get).not.toHaveBeenCalled()
  const release = vi.spyOn(CanvasTextGenerator, 'returnCanvasAndContext')
  const layout = describeText(text, index)!
  read.mockImplementationOnce(() => { throw Error('readback') })
  expect(() => rasterText(layout)).toThrow('readback')
  expect(release).toHaveBeenCalledOnce()
  layout.picture.width++
  expect(() => rasterText(layout)).toThrow('extent')
  layout.picture.width--
  layout.picture.height++
  expect(() => rasterText(layout)).toThrow('extent')
  expect(release).toHaveBeenCalledTimes(3)
})

test('an arbitrary anchor lands on the same texture point for fractional metrics and every alignment', () => {
  const anchors = [[0, 1], [0.125, 0.8], [1, 0]]
  for (const box of boxes) for (const align of ['Left', 'Right', 'Center'] as const) {
    for (const valign of ['Top', 'Middle', 'Bottom'] as const) {
      const view = { ...text, ...box, align, valign, outline, shadow }
      const { picture: { width, height, frame }, style } = describeText(view, index)!
      const block = CanvasTextMetrics.measureText(view.content, style)
      expect(block.width).not.toBe(width)
      expect(block.height).not.toBe(height)
      for (const [x, y] of anchors) {
        const s = sprite(view, x, y)
        expect(frame.x + frame.width * x!).toBeCloseTo(width * s.text.anchor.x, 9)
        expect(frame.y + frame.height * y!).toBeCloseTo(height * s.text.anchor.y, 9)
        s.dispose()
      }
    }
  }
})

test('equal extents distinguish content, style and resolved stack while sharing vertical placement changes', () => {
  const sample = sprite(text)
  const measured = CanvasTextMetrics.measureText(text.content, sample.text.style)
  sample.dispose()
  vi.spyOn(CanvasTextMetrics, 'measureText').mockReturnValue(measured)
  const key = (patch: Partial<RasterText>, fonts = index) => describeText({ ...text, ...patch }, fonts)!.picture.key
  const original = key({})
  for (const patch of [{ content: 'Foam' }, { font_size_px: 30 }, { font_family: 'Noto Sans SC' },
    { weight: 700 }, { italic: true }, { color: ink }, { align: 'Right' }, { box_w: 400 },
    { line_height: 40 }, { letter_spacing: 1 }, { outline }, { shadow }] as const) {
    expect(key(patch), JSON.stringify(patch)).not.toBe(original)
  }
  expect(key({ box_w: 400, box_h: 100 })).not.toBe(key({ box_w: 400 }))
  expect(key({ valign: 'Bottom' }, { ...index, revision: 7 })).toBe(original)
  for (const channel of ['r', 'g', 'b', 'a']) {
    const color = { ...ink, [channel]: 5 }
    expect(key({ color })).not.toBe(key({ color: ink }))
    expect(key({ outline: { ...outline, color } })).not.toBe(key({ outline }))
    expect(key({ shadow: { ...shadow, color } })).not.toBe(key({ shadow }))
  }
  for (const field of ['offset_x', 'offset_y', 'blur']) {
    expect(key({ shadow: { ...shadow, [field]: 3 } })).not.toBe(key({ shadow }))
  }
  expect(key({ outline: { ...outline, width: 3 } })).not.toBe(key({ outline }))
})

test('a suspended page waits for registration, watches only its faces, and forgets cancelled work', async () => {
  const faces = new Set<FontFace>() as unknown as FontFaceSet
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces })
  vi.stubGlobal('FontFace', class { async load() { return this } })
  const face = { sha256: 'a'.repeat(64), families: ['Fog'], weight: 400, italic: false,
    size: 1, source: 'project' as const, ttcIndex: null }
  let publish!: (next: FontIndex) => void
  let first!: (value: FontIndex) => void
  const initial = new Promise<FontIndex>(resolve => { first = resolve })
  const font = { index: () => initial, onIndex(cb: typeof publish) { publish = cb } }
  Object.defineProperty(window, 'api', { configurable: true, value: { font } })
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  const request = { kind: 'describe', id: '1', text: { ...text, font_family: 'Fog' } } as const
  const settle = () => new Promise<void>(resolve => queueMicrotask(resolve))
  receive({ ...request, text, id: 'bundled' })
  await settle()
  expect(answers).toEqual([])
  const bytes = async () => new ArrayBuffer(2)
  await loadFontsIntoFaceSet(faces, { 'Liberation Sans': await bytes() })
  await settle()
  expect(answers).toEqual([])
  await loadFontsIntoFaceSet(faces, { 'Noto Sans SC': await bytes() })
  await settle()
  expect(answers).toEqual([])
  first({ ...index, faces: [face] })
  await whenFontIndex()
  await settle()
  expect(answers.shift()).toMatchObject({ kind: 'description', id: 'bundled' })
  receive(request)
  await settle()
  expect(answers).toEqual([])
  await syncFaces(faces, [{ ref: face, bytes: async () => null }])
  await settle()
  expect(answers.splice(0)).toEqual([{ kind: 'faceUnavailable', id: '1' }])
  // The refused request is settled: a later registration notice repeats nothing.
  await loadFontsIntoFaceSet(faces, { 'Liberation Sans': await bytes() })
  await new Promise<void>(resolve => setTimeout(resolve))
  expect(answers).toEqual([])
  receive({ ...request, id: 'later' })
  await settle()
  expect(answers.splice(0)).toEqual([{ kind: 'faceUnavailable', id: 'later' }])
  expect(read).not.toHaveBeenCalled()
  receive({ ...request, id: 'other', text })
  await settle()
  expect(answers.shift()).toMatchObject({ kind: 'description', id: 'other' })
  await loadFontsIntoFaceSet(faces, { 'Liberation Sans': await bytes() })
  await settle()
  expect(answers).toEqual([])
  const retry = syncFaces(faces, [{ ref: face, bytes }])
  receive({ ...request, id: 'ready' })
  await retry
  await settle()
  const ready = answers.shift()
  if (ready?.kind !== 'description' || !ready.picture) throw Error('no layout after registration')
  receive({ kind: 'raster', description: 'ready', id: '2' })
  expect(answers.shift()).toMatchObject({ kind: 'pixels', id: '2', bytes: expect.any(Uint8Array) })
  publish({ ...index, revision: 1, faces: [face] })
  await settle()
  expect(answers).toEqual([])
  const removing = syncFaces(faces, [])
  receive({ kind: 'raster', description: 'ready', id: 'removing' })
  expect(answers.shift()).toEqual({ kind: 'unavailable', id: 'removing' })
  await removing
  expect(answers.shift()).toEqual({ kind: 'fonts', ids: ['ready'] })
  receive({ kind: 'raster', id: '3', description: 'ready' })
  expect(answers.shift()).toEqual({ kind: 'unavailable', id: '3' })
  receive({ ...request, id: '4' })
  receive({ kind: 'forget', ids: ['4'] })
  await syncFaces(faces, [{ ref: face, bytes }])
  await settle()
  expect(answers).toEqual([])
  receive({ ...request, id: '5' })
  await settle()
  expect(answers.shift()).toMatchObject({ kind: 'description', picture: { key: ready.picture.key } })
  publish({ ...index, revision: 2 })
  expect(answers.shift()).toEqual({ kind: 'fonts', ids: ['5'] })
  receive({ ...request, id: '6' })
  await settle()
  expect(answers.shift()).toMatchObject({ kind: 'description', picture: { key: expect.not.stringMatching(/^$/) } })
  const fallback = describeText(request.text, index)!
  expect(fallback.picture.key).not.toBe(ready.picture.key)
  read.mockImplementationOnce(() => { throw Error('canvas unavailable') })
  receive({ kind: 'raster', description: '6', id: 'failed' })
  expect(answers.shift()).toEqual({ kind: 'unavailable', id: 'failed' })
  receive({ ...request, id: 'cancelled' })
  receive({ kind: 'forget', ids: ['cancelled'] })
  receive({ ...request, id: 'empty', text: { ...text, content: '' } })
  await settle()
  expect(answers.splice(0)).toEqual([{ kind: 'description', id: 'empty', picture: null }])
  receive({ kind: 'forget', ids: ['6'] })
  receive({ kind: 'raster', description: '6', id: '7' })
  expect(answers).toEqual([{ kind: 'unavailable', id: '7' }])
})

test('a description waiting only for the bundled faces is released by the last of them', async () => {
  const faces = new Set<FontFace>() as unknown as FontFaceSet
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces })
  vi.stubGlobal('FontFace', class { async load() { return this } })
  Object.defineProperty(window, 'api', { configurable: true, value: { font: { index: async () => index, onIndex() {} } } })
  await whenFontIndex()
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  const flush = () => new Promise<void>(resolve => setTimeout(resolve))
  receive({ kind: 'describe', id: '1', text })
  await flush()
  expect(answers).toEqual([])
  // No index event follows: the registration notice is the only wake-up.
  await loadFontsIntoFaceSet(faces, { 'Liberation Sans': new ArrayBuffer(2) })
  await flush()
  expect(answers).toEqual([])
  await loadFontsIntoFaceSet(faces, { 'Noto Sans SC': new ArrayBuffer(2) })
  await flush()
  expect(answers).toMatchObject([{ kind: 'description', id: '1' }])
})

test('only a pending description reports a bundled registration failure', async () => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: new Set<FontFace>() })
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  const request = { kind: 'describe', text } as const
  const settle = () => new Promise<void>(resolve => queueMicrotask(resolve))
  const registration = vi.spyOn(registry, 'bundledFaces')
  registration.mockRejectedValueOnce(Error('missing'))
  receive({ ...request, id: 'abandoned' })
  receive({ kind: 'forget', ids: ['abandoned'] })
  await settle()
  expect(answers).toEqual([])
  registration.mockRejectedValueOnce(Error('missing'))
  receive({ ...request, id: 'rejected' })
  await settle()
  expect(answers.splice(0)).toEqual([{ kind: 'unavailable', id: 'rejected' }])
  registration.mockReturnValueOnce(undefined)
  receive({ ...request, id: 'waiting' })
  await settle()
  expect(answers).toEqual([])
  receive({ kind: 'forget', ids: ['waiting'] })
})
