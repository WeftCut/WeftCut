import { expect, test, vi } from 'vitest'
import type { MotifInput, PictureAnswer, PictureCommand } from '../../../shared/nativeViewer'
import { MOTIF_LIMITS } from '../../../shared/motifs/limits'
import { hashCacheKey } from '../../../shared/motifs/cacheKey'
import { createSequences } from './motif'
import { createPictures } from './text'
import { viewer } from './policy'
import { bakeStore } from './testing/motif'

const grid = { num: 30000, den: 1001 }
const layer: MotifInput = { layerId: 'day', grid, listed: true, durationUs: 1_000_000,
  view: { motif_id: 'sun', props: {}, src_in_us: 0 } }
const second = { ...layer, layerId: 'night' }
const decision = { cacheKey: 'sun', width: 4, height: 8, frames: 2,
  grid, startUs: { num: 0, den: 1 }, rate: { num: 1, den: 1 } }
const answer = { kind: 'sequences', id: '1', decisions: [decision] } as const
function provider(bake = bakeStore()) {
  let key = 0n
  return createSequences(() => ++key, vi.fn(), vi.fn(), vi.fn(), bake.motifStore)
}

test.each([
  { width: MOTIF_LIMITS.maxDimension + 1 }, { height: 0 }, { frames: 0 }, { frames: -1 }, { frames: 1.5 },
  { frames: 2 ** 32 }, { cacheKey: '' }, { cacheKey: 2 }, { grid: null },
  { grid: { ...grid, num: 30 } }, { grid: { ...grid, den: 1 } },
  { rate: { num: 0, den: 1 } }, { rate: { num: 1, den: 0 } }, { rate: { num: -1, den: 1 } },
  { rate: { num: 1, den: -1 } }, { startUs: { num: 0, den: 0 } },
  { rate: { num: 1, den: 2 ** 53 } }, { startUs: { num: 2 ** 53, den: 1 } },
])('invalid Motif facts stop at the named layer %j', patch => {
  const decisions = [decision, { ...decision, cacheKey: 'sea', ...patch }]
  expect(() => provider().plan([layer, second], { ...answer, decisions } as PictureAnswer)).toThrow('layer night invalid')
})

test('each decision is required and the same directory promises one extent even across replacements', () => {
  const motifs = provider()
  const decisions = [decision]
  const plan = (patch = {}) => motifs.plan([layer], { ...answer, decisions: [{ ...decision, ...patch }] })
  expect(() => motifs.plan([layer, second], { ...answer, decisions })).toThrow('layer night unavailable')
  expect(() => motifs.plan([layer], { kind: 'sequences', id: '1' } as PictureAnswer)).toThrow('layer day unavailable')
  expect(() => motifs.plan([layer], { ...answer, decisions: [null] } as unknown as PictureAnswer)).toThrow('layer day unavailable')
  expect(() => motifs.plan([layer], { ...answer, kind: 'unavailable' })).toThrow('layer day unavailable')
  expect(() => motifs.plan([layer], { ...answer, decisions: ['x'] } as unknown as PictureAnswer)).toThrow('layer day unavailable')
  expect(() => motifs.plan([layer, second], { ...answer, decisions: [decision, { ...decision, frames: 3 }] }))
    .toThrow('layer night conflicting count')
  expect(() => plan({ height: 4 })).toThrow('layer day conflicting size')
  expect(() => plan({ width: 8 })).toThrow('layer day conflicting size')
  expect(plan({ frames: 0xffffffff }).bindings.day!.frames).toBe(0xffffffff)
  motifs.clear()
  expect(plan({ width: 8 }).bindings.day!.width).toBe(8)
  expect(() => createSequences(() => 1n, vi.fn(), vi.fn(), vi.fn()).plan([layer], { ...answer, decisions }))
    .toThrow('layer day store unavailable')
})

test('a closed workspace cannot lend playback its previous directory', () => {
  const bake = bakeStore()
  const motifs = provider(bake)
  const plan = () => motifs.plan([layer], { ...answer, decisions: [decision] })
  expect(plan().bindings.day!.directory).toContain(bake.root)
  bake.session.mockReturnValue(null)
  expect(plan).toThrow('layer day store unavailable')
})

test('the store belongs to the injected workspace and only named, inventoried misses are reported', async () => {
  const bake = bakeStore('sun')
  const other = bakeStore('sun')
  for (const b of [bake, other]) {
    await b.write('sun', 1)
    await b.discover()
  }
  const miss = vi.spyOn(bake.store, 'reportMiss')
  const changed = vi.fn()
  const motifs = createSequences(() => 1n, changed, vi.fn(), vi.fn(), bake.motifStore)
  const plan = motifs.plan([layer], { ...answer, decisions: [decision] })
  const absent = { key: 1n, layer: 'day', ranges: [{ start: 0, end: 2 }] }
  plan.miss({ ...absent, key: 2n })
  plan.miss({ ...absent, ranges: [] })
  await bake.discover()
  expect(miss).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  plan.miss(absent)
  expect(miss).toHaveBeenCalledExactlyOnceWith(hashCacheKey('sun'), 1)
  expect(other.workspace.snapshot().coverage.sun).toEqual([1])
  await other.write('sun', 0)
  await other.discover()
  await bake.write('sun', 0)
  await bake.discover()
  expect(changed).not.toHaveBeenCalled()
  await bake.write('sun', 1)
  await bake.discover()
  await bake.discover()
  expect(changed).toHaveBeenCalledTimes(1)
})

test('range recovery reports only stale intersections and waits for every interior frame', async () => {
  const bake = bakeStore('sun')
  for (const n of [0, 1, 3, 4, 6, 8, 9]) await bake.write('sun', n)
  await bake.discover()
  const report = vi.spyOn(bake.store, 'reportMiss')
  const changed = vi.fn()
  const motifs = createSequences(() => 1n, changed, vi.fn(), vi.fn(), bake.motifStore)
  const plan = motifs.plan([layer], { ...answer, decisions: [{ ...decision, frames: 10 }] })
  plan.miss({ key: 1n, layer: 'day', ranges: [{ start: 1, end: 4 }, { start: 6, end: 9 }] })
  expect(report.mock.calls).toEqual([1, 3, 6, 8].map(n => [hashCacheKey('sun'), n]))
  for (const n of [1, 3, 6, 7, 8]) await bake.write('sun', n)
  await bake.discover()
  expect(changed).not.toHaveBeenCalled()
  await bake.write('sun', 2)
  await bake.discover()
  expect(changed).toHaveBeenCalledTimes(1)
})

test('a key absent from inventory cannot inherit coverage', async () => {
  const bake = bakeStore()
  const changed = vi.fn()
  const motifs = createSequences(() => 1n, changed, vi.fn(), vi.fn(), bake.motifStore)
  const plan = motifs.plan([layer], { ...answer, decisions: [decision] })
  const report = vi.spyOn(bake.store, 'reportMiss')
  const original = bake.workspace.jobs.snapshot.bind(bake.workspace.jobs)
  vi.spyOn(bake.workspace.jobs, 'snapshot').mockImplementation(() => ({
    ...original(), coverage: Object.create({ sun: [0] }),
  }))
  plan.miss({ key: 1n, layer: 'day', ranges: [{ start: 0, end: 1 }] })
  await bake.discover()
  expect(report).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

test.each(['silent', 'disconnected'])('a %s page names the unanswered Motif and receives cancellation', async state => {
  vi.useFakeTimers()
  const changed = vi.fn()
  const send = vi.fn(() => { if (state === 'disconnected') throw Error('gone') })
  const pictures = createPictures(send, changed, vi.fn(), vi.fn())
  pictures.receive({ kind: 'motifsChanged' })
  expect(changed).not.toHaveBeenCalled()
  const request = pictures.sequences([layer], new AbortController().signal)
  const check = expect(request).rejects.toThrow('Motif layer day ' + (state === 'silent' ? 'Timeout' : 'Unavailable'))
  await vi.advanceTimersByTimeAsync(viewer.textDeadlineMs)
  await check
  pictures.clear()
  expect(send).toHaveBeenLastCalledWith({ kind: 'forget', ids: ['1'] })
})

test('page loss names the outstanding Motif only while waiting for its description', async () => {
  const refused = vi.fn()
  const pictures = createPictures(vi.fn(), vi.fn(), refused, vi.fn())
  const controller = new AbortController()
  const request = pictures.sequences([second], controller.signal)
  pictures.gone()
  expect(refused).toHaveBeenCalledWith('Motif layer night PageGone')
  controller.abort()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  pictures.gone()
  expect(refused).toHaveBeenCalledTimes(1)
})

test('a preparation reusing bindings keeps its batch, and loss while requesting a bake reports the refusal', async () => {
  const bake = bakeStore('sun')
  const changed = vi.fn()
  const failed = vi.fn()
  const send = vi.fn((command: PictureCommand) => {
    if (command.kind === 'bake') throw Error('page lost')
  })
  const pictures = createPictures(send, changed, vi.fn(), failed, bake.motifStore)
  const prepared = pictures.sequences([layer], new AbortController().signal)
  pictures.receive(answer)
  const plan = await prepared
  pictures.cancelBake()
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'motifs', id: answer.id, layers: [layer] })
  const absent = { key: plan.bindings.day!.key, layer: 'day', ranges: [{ start: 0, end: 1 }] }
  plan.miss(absent)
  expect(failed).toHaveBeenCalledExactlyOnceWith(absent, 'Error: page lost')
  expect(changed).not.toHaveBeenCalled()
  pictures.clear()
})

test('coverage releases the bake before the next preparation can block on file work', async () => {
  vi.useFakeTimers()
  const bake = bakeStore('sun')
  await bake.discover()
  const events: (PictureCommand | string)[] = []
  const pictures = createPictures(command => events.push(command), () => events.push('prepare'), vi.fn(), vi.fn(), bake.motifStore)
  const pending = pictures.sequences([layer], new AbortController().signal)
  pictures.receive(answer)
  const plan = await pending
  plan.miss({ key: plan.bindings.day!.key, layer: 'day', ranges: [{ start: 0, end: 1 }] })
  await bake.write('sun', 0)
  await bake.discover()
  expect(events.slice(-2)).toEqual([{ kind: 'forget', ids: [answer.id] }, 'prepare'])
  pictures.clear()
})
