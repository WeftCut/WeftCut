import { CanvasTextGenerator, CanvasTextMetrics } from 'pixi.js'
import type { FontIndex } from '../../../shared/fonts/types'
import type { RasterText } from '../../../shared/rasterText'
import type { PictureAnswer, PictureCommand, TextDescription } from '../../../shared/nativeViewer'
import { subscribeMotifCatalog } from '../motifs/catalog'
import { setPlaybackBake } from './bake'
import { describeMotif } from './motif'
import { getFontIndex, subscribeFontIndex } from '../fonts/fontIndexStore'
import { hasFaces, hasFailedFace, observeRegistrations } from '../fonts/loadFontsIntoFaceSet'
import { bundledFaces } from '../fonts/registry'
import { renderFamilyStack, resolvedFaces } from '../fonts/textFaces'
import { blockAnchorInBox, textLayout, textLayoutInput } from '../sprite/TextSprite'

const rasterVersion = 1

export function describeText(text: RasterText, fonts: FontIndex) {
  if (!/[^\r\n]/.test(text.content)) return null
  const input = textLayoutInput(text)
  const { style, fontFamily } = textLayout(input, fonts)
  const { width: blockW, height: blockH } = CanvasTextMetrics.measureText(text.content, style)
  // CanvasTextGenerator at resolution one with no trim or padding. Describing
  // an oversized title must never allocate its canvas.
  const width = Math.ceil(Math.max(1, blockW))
  const height = Math.ceil(Math.max(1, blockH))
  // updateTextBounds places the rounded texture with the measured block's
  // anchor. Its values at zero and one determine the entire affine map.
  const at = (a: number) => blockAnchorInBox({ ...input, blockW, blockH, anchorX: a, anchorY: a })
  const start = at(0), end = at(1)
  const frame = {
    x: start.anchorX * width, y: start.anchorY * height,
    width: (end.anchorX - start.anchorX) * width, height: (end.anchorY - start.anchorY) * height,
  }
  const { content, font_size_px, weight, italic, color, outline, shadow } = text
  const { align, boxW, boxH, lineHeight, letterSpacing } = input
  const ink = (c: RasterText['color']) => [c.r, c.g, c.b, c.a]
  const key = JSON.stringify([rasterVersion, content, fontFamily, font_size_px, weight, italic, ink(color),
    align, boxW, boxH, lineHeight, letterSpacing, outline && [outline.width, ink(outline.color)],
    shadow && [shadow.offset_x, shadow.offset_y, shadow.blur, ink(shadow.color)], width, height])
  const picture: TextDescription = { key, width, height, frame }
  return { picture, text, style, fontFamily }
}

type Layout = NonNullable<ReturnType<typeof describeText>>

export function rasterText({ text, style, picture }: Layout) {
  const { canvasAndContext, frame } = CanvasTextGenerator.getCanvasAndContext({ text: text.content, style, resolution: 1 })
  try {
    if (frame.width !== picture.width || frame.height !== picture.height) throw Error('Text extent changed')
    const { data } = canvasAndContext.context.getImageData(frame.x, frame.y, frame.width, frame.height)
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  } finally {
    CanvasTextGenerator.returnCanvasAndContext(canvasAndContext)
  }
}

export function servePictures(send: (answer: PictureAnswer) => void) {
  const layouts = new Map<string, Layout>()
  type Request = Extract<PictureCommand, { kind: 'describe' }>
  let pending: Request | undefined
  const registered = (text: RasterText, fonts: FontIndex) =>
    hasFaces(document.fonts, resolvedFaces(text, fonts))

  async function describe(request: Request) {
    try {
      const bundled = bundledFaces(document.fonts)
      if (!bundled) return
      await bundled
      const fonts = getFontIndex()
      if (fonts.revision < 0) return
      if (request !== pending) return
      const refs = resolvedFaces(request.text, fonts)
      if (hasFailedFace(document.fonts, refs)) {
        pending = undefined
        send({ kind: 'faceUnavailable', id: request.id })
        return
      }
      if (!hasFaces(document.fonts, refs)) return
      const layout = describeText(request.text, fonts)
      if (layout) layouts.set(request.id, layout)
      pending = undefined
      send({ kind: 'description', id: request.id, picture: layout?.picture ?? null })
    } catch {
      if (request === pending) {
        pending = undefined
        send({ kind: 'unavailable', id: request.id })
      }
    }
  }
  function refresh() {
    const fonts = getFontIndex()
    const ids = []
    for (const [id, { text, fontFamily }] of layouts) {
      if (fontFamily !== renderFamilyStack(text, fonts) || !registered(text, fonts)) {
        layouts.delete(id)
        ids.push(id)
      }
    }
    if (ids.length) send({ kind: 'fonts', ids })
    if (pending) void describe(pending)
  }
  let motifs: { request: Extract<PictureCommand, { kind: 'motifs' }>, signature: string } | undefined
  function refreshMotifs() {
    if (!motifs) return
    const { request, signature } = motifs
    if (JSON.stringify(request.layers.map(describeMotif)) === signature) return
    motifs = undefined
    setPlaybackBake()
    send({ kind: 'motifsChanged', id: request.id })
  }
  subscribeMotifCatalog(refreshMotifs)
  subscribeFontIndex(refreshMotifs)
  subscribeFontIndex(refresh)
  observeRegistrations(document.fonts, refresh)
  return (command: PictureCommand) => {
    if (command.kind === 'motifs') {
      const decisions = command.layers.map(describeMotif)
      motifs = { request: command, signature: JSON.stringify(decisions) }
      send({ kind: 'sequences', id: command.id, decisions })
    } else if (command.kind === 'bake') {
      if (motifs?.request.id === command.id) setPlaybackBake(command)
    } else if (command.kind === 'forget') {
      for (const id of command.ids) {
        layouts.delete(id)
        if (motifs?.request.id === id) {
          motifs = undefined
          setPlaybackBake()
        }
        if (pending?.id === id) pending = undefined
      }
    } else if (command.kind === 'describe') {
      pending = command
      void describe(pending)
    } else {
      const layout = layouts.get(command.description)
      try {
        if (layout && registered(layout.text, getFontIndex())) {
          send({ kind: 'pixels', id: command.id, bytes: rasterText(layout) })
          return
        }
      } catch { /* Canvas readback failed. */ }
      send({ kind: 'unavailable', id: command.id })
    }
  }
}
