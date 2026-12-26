// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { MotifInput, PictureAnswer } from '../../../shared/nativeViewer'
import { MOTIF_LIMITS } from '../../../shared/motifs/limits'
import { holdBuiltinMotifs } from '../../testing/projectMotifs'
import { getMotif, setProjectMotifs } from '../motifs/catalog'
import * as descriptor from '../motifs/motifFrameDescriptor'
import { motifFrameDescriptor } from '../motifs/motifFrameDescriptor'
import { resetMotifPreview, setMotifPreviewProps } from '../motifs/previewOverlay'
import { servePictures } from './text'
import { playbackBake, setPlaybackBake, subscribePlaybackBake } from './bake'
import { describeMotif } from './motif'

const rate = { num: 7, den: 3 }
const input: MotifInput = {
  layerId: 'dial', listed: true, durationUs: 500_000, grid: { num: 30000, den: 1001 },
  view: { motif_id: 'countdown', props: { seconds: 3 }, src_in_us: 400_000, media_keys: { plate: 'picture' },
    content_window: { in_us: 400_000, out_us: 1_566_667 }, time_map: { kind: 'Affine', rate },
    source_phase: { in: { num: 1, den: 3 }, out: { num: 0, den: 1 } } },
}

beforeEach(() => {
  holdBuiltinMotifs()
  Object.defineProperty(document, 'fonts', { configurable: true, value: new Set() })
})
afterEach(() => { resetMotifPreview(); setProjectMotifs() })

test('one service describes committed clocks and keys ignoring the live prop patch', () => {
  const { view, grid, durationUs } = input
  setMotifPreviewProps(input.layerId, { seconds: 6 })
  const saved = motifFrameDescriptor(view, 0, durationUs, grid.num, grid.den, getMotif(view.motif_id)!)!
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  const { source_phase: _phase, content_window: _window, ...legacy } = view
  const command = { kind: 'motifs' as const, id: 'a', layers: [input,
    { ...input, view: { ...view, motif_id: 'text-fx' } },
    { ...input, view: { ...legacy } },
    { ...input, view: { ...legacy, motif_id: 'lower-third' } },
  ] }
  receive(command)
  expect(answers.shift()).toMatchObject({ kind: 'sequences', id: 'a', decisions: [
    { cacheKey: saved.cacheKey, width: 480, height: 480, frames: 90, grid, rate, startUs: { num: 1_200_001, den: 3 } },
    { width: 1080, height: 360, frames: 15, grid, rate: { num: 1, den: 1 }, startUs: { num: 0, den: 1 } },
    { rate, startUs: { num: 400_000, den: 1 } },
    { frames: 24, rate, startUs: { num: 0, den: 1 } },
  ] })
  receive({ ...command, id: 'b' })
  expect(answers.shift()).toMatchObject({ id: 'b' })
  receive({ kind: 'forget', ids: ['a'] })
  holdBuiltinMotifs()
  expect(answers).toEqual([])
  setProjectMotifs()
  expect(answers.splice(0)).toEqual([{ kind: 'motifsChanged', id: 'b' }])
  setProjectMotifs([], [{ motif_id: view.motif_id, status: 'untrusted', diagnostic: '' }])
  expect(answers).toEqual([])
  holdBuiltinMotifs()
  expect(answers).toEqual([])
  receive({ ...command, kind: 'motifs', id: 'c' })
  answers.length = 0
  receive({ kind: 'forget', ids: ['c'] })
  setProjectMotifs()
  expect(answers).toEqual([])
})

test.each(['missing', 'invalid', 'untrusted'] as const)('a project package marked %s never falls through to the library', status => {
  setProjectMotifs([], [{ motif_id: input.view.motif_id, status, diagnostic: '' }])
  expect(describeMotif(input)).toEqual({ reason: status })
})

test('table membership, a pending catalog, size and malformed timing each fail closed', () => {
  const manifest = getMotif(input.view.motif_id)!.manifest
  expect(describeMotif({ ...input, listed: false })).toEqual({ reason: 'missing from project' })
  expect(describeMotif({ ...input, view: { ...input.view, time_map: { kind: 'Affine', rate: { num: 1, den: 0 } } } }))
    .toEqual({ reason: 'invalid' })
  setProjectMotifs([{ ...manifest, size: [1, MOTIF_LIMITS.maxDimension + 1] }])
  expect(describeMotif(input)).toEqual({ reason: 'size exceeds limits' })
  setProjectMotifs()
  expect(describeMotif(input)).toEqual({ reason: 'missing' })
})

test('the page invalidates the sequence when its font prop resolves to a new face', async () => {
  const { whenFontIndex } = await import('../fonts/fontIndexStore')
  let publish!: (index: import('../../../shared/fonts/types').FontIndex) => void
  const font = {
    index: async () => ({ revision: 1, faces: [], complete: true }),
    onIndex(callback: typeof publish) { publish = callback },
  }
  Object.defineProperty(window, 'api', { configurable: true, value: { font } })
  await whenFontIndex()
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  receive({ kind: 'motifs', id: 'font', layers: [{ ...input,
    view: { ...input.view, motif_id: 'text-fx', props: { font_text: 'Cove' } } }] })
  expect(answers.shift()).toMatchObject({ kind: 'sequences' })
  publish({ revision: 2, complete: true, faces: [{ families: ['Cove'], sha256: 'a'.repeat(64),
    weight: 400, italic: false, size: 1, source: 'project', ttcIndex: null }] })
  expect(answers).toEqual([{ kind: 'motifsChanged', id: 'font' }])
})

test('a null descriptor refuses the Motif while an unexpected service failure surfaces', () => {
  const fault = new Error('service failed')
  const describe = vi.spyOn(descriptor, 'motifFrameDescriptor')
  try {
    describe.mockReturnValueOnce(null).mockImplementationOnce(() => { throw fault })
    expect(describeMotif(input)).toEqual({ reason: 'invalid' })
    expect(() => describeMotif(input)).toThrow(fault)
  } finally { describe.mockRestore() }
})

test('only the live Motif batch can request work, and forgetting or invalidating it releases that work', () => {
  const answers: PictureAnswer[] = []
  const receive = servePictures(answer => answers.push(answer))
  const command = { kind: 'motifs' as const, id: 'a', layers: [input] }
  const request = { kind: 'bake' as const, id: 'a', cacheKey: 'dial', ranges: [{ start: 4, end: 5 }] }
  const changed = vi.fn()
  const unsubscribe = subscribePlaybackBake(changed)
  try {
    receive({ ...command, id: 'complete' })
    receive({ kind: 'forget', ids: ['complete'] })
    expect(changed).not.toHaveBeenCalled()
    answers.length = 0
    receive(command)
    receive({ ...request, id: 'old' })
    receive({ kind: 'forget', ids: ['title'] })
    expect(changed).not.toHaveBeenCalled()
    receive(request)
    receive({ kind: 'forget', ids: ['title'] })
    expect(playbackBake()).toEqual(request)
    receive({ kind: 'forget', ids: ['a'] })
    expect(playbackBake()).toBeUndefined()
    receive(request)
    expect(playbackBake()).toBeUndefined()
    receive(command)
    receive(request)
    setProjectMotifs()
    expect(playbackBake()).toBeUndefined()
    expect(answers.map(a => a.kind)).toEqual(['sequences', 'sequences', 'motifsChanged'])
  } finally { unsubscribe(); setPlaybackBake() }
})
