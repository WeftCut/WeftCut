import { beforeEach, expect, test, vi } from 'vitest'
import type { Control, Open, Opening } from '../../../shared/nativeViewer'
import { rig, sample } from '../worker/testing/scripted'
import { pageClock } from './playhead'
import { inspection, viewer } from './policy'

beforeEach(() => vi.useFakeTimers())

function fixture() {
  const control = vi.fn<(message: Control) => void>()
  const observe = vi.fn(() => true)
  const delivery = { observe: vi.fn(), summary: vi.fn() }
  const clock = pageClock(control, observe, delivery, 1n << 63n)
  function serve(view = 1n, revision = 1n) {
    clock.serve(view, revision, 'root')
    const open = control.mock.calls.at(-1)![0] as Open
    const { root, firstEpoch } = open
    const scope: Opening = { view: String(view), revision: String(revision), root, firstEpoch }
    return { scope, open, position: { ...scope, kind: 'position', epoch: firstEpoch, sequence: '1',
      playing: true, audibleUs: '120', pageObservedUs: '15' } }
  }
  return { clock, delivery, observe, serve, ...serve() }
}

test('only ordered observations from this opening reach the worker with lossless sender stamps', () => {
  const { clock, open, position, observe, serve } = fixture()
  expect(open).toMatchObject({ cadenceMs: inspection.cadenceMs, viewer: viewer.page })
  const high = BigInt(position.epoch)
  for (const patch of [
    { view: 1 }, { revision: '0' }, { root: 'another' }, { firstEpoch: '2' }, { kind: 'other' }, { extra: '' },
    { epoch: String(high - 1n) }, { epoch: String(1n << 64n) }, { sequence: '0' }, { sequence: '02' },
    { sequence: 2 }, { playing: 1 }, { audibleUs: '-1' }, { audibleUs: String(1n << 63n) },
    { pageObservedUs: 0 }, { pageObservedUs: '1e5' }, { pageObservedUs: String(1n << 64n) },
  ]) clock.receive({ ...position, ...patch })
  expect(observe).not.toHaveBeenCalled()
  clock.receive(position)
  clock.receive(position)
  clock.receive({ ...position, sequence: '2', playing: false })
  clock.receive({ ...position, sequence: '2', pageObservedUs: '14' })
  vi.advanceTimersByTime(inspection.cadenceMs)
  expect(observe.mock.calls).toEqual([[{ epoch: high, sequence: 1n, playing: true, audibleUs: 120n,
    mainSendUs: 0n, pageObservedUs: 15n }]])
  const second = serve(1n, 2n)
  clock.receive(position)
  clock.receive(second.position)
  const third = serve(2n)
  clock.receive(third.position)
  expect(BigInt(second.position.epoch)).toBeGreaterThan(high)
  expect(BigInt(third.position.epoch)).toBeGreaterThan(BigInt(second.position.epoch))
  expect(observe).toHaveBeenCalledTimes(3)
})

test('corrections coalesce until the deadline, a break preempts it and starts a fresh interval', () => {
  const { clock, observe, position, open } = fixture()
  clock.receive(position)
  clock.receive({ ...position, sequence: '2' })
  vi.advanceTimersByTime(open.cadenceMs - 1)
  expect(observe).toHaveBeenCalledOnce()
  const seek = { ...position, epoch: String(BigInt(position.epoch) + 1n) }
  clock.receive(seek)
  expect(observe).toHaveBeenCalledTimes(2)
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: BigInt(seek.epoch) }))
  clock.receive({ ...seek, sequence: '2' })
  clock.receive({ ...seek, sequence: '3' })
  vi.advanceTimersByTime(open.cadenceMs - 1)
  expect(observe).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1)
  expect(observe).toHaveBeenCalledTimes(3)
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: BigInt(seek.epoch), sequence: 3n }))
})

test('even a flood of breaks retries only the newest refused paused seek, without another tick', () => {
  const { clock, observe, open, delivery, position } = fixture()
  observe.mockReturnValue(false)
  let epoch = BigInt(position.epoch)
  for (let i = 0; i < viewer.queue.records * 2; i++) {
    clock.receive({ ...position, epoch: String(++epoch), playing: false, audibleUs: String(i) })
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ epoch, playing: false, audibleUs: BigInt(i) }))
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
  }
  expect(delivery.observe).not.toHaveBeenCalled()
  observe.mockReturnValue(true)
  vi.advanceTimersByTime(open.cadenceMs)
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({
    epoch, playing: false, audibleUs: BigInt(viewer.queue.records * 2 - 1), mainSendUs: BigInt(open.cadenceMs * 1000),
  }))
  expect(delivery.observe.mock.calls).toEqual([[epoch]])
  expect(vi.getTimerCount()).toBe(0)
})

test('the next opening starts above every epoch reached by the page', () => {
  const { clock, position, serve } = fixture()
  const high = BigInt(position.epoch) + 8n
  clock.receive({ ...position, epoch: String(high) })
  expect(BigInt(serve(1n, 2n).open.firstEpoch)).toBeGreaterThan(high)
})

test('stopping invalidates the opening even for a fresh observation', () => {
  const { clock, observe, position } = fixture()
  clock.stop({ kind: 'preparing' })
  clock.receive(position)
  expect(observe).not.toHaveBeenCalled()
})

test('serving a new opening cancels the previous retry before the first new tick', () => {
  const { clock, observe, position, serve, open } = fixture()
  observe.mockReturnValueOnce(false)
  clock.receive({ ...position, playing: false })
  serve(2n)
  vi.advanceTimersByTime(open.cadenceMs)
  expect(observe).toHaveBeenCalledOnce()
})

test('inspection opens the clock without a viewer policy', () => {
  const control = vi.fn()
  pageClock(control, () => true).serve(1n, 1n, 'root')
  expect(control).toHaveBeenCalledWith(expect.objectContaining({ kind: 'open', cadenceMs: inspection.cadenceMs }))
  expect(control.mock.calls[0][0]).not.toHaveProperty('viewer')
})

test('expiry, nested preview and detach each cancel a pending playing observation', () => {
  const { clock, observe, position, scope } = fixture()
  observe.mockReturnValue(false)
  clock.receive(position)
  vi.advanceTimersByTime(Number(inspection.policy.observationExpiryUs / 1000n) + inspection.cadenceMs)
  expect(vi.getTimerCount()).toBe(0)
  clock.receive({ ...position, sequence: '2' })
  const epoch = BigInt(position.epoch)
  clock.receive({ ...scope, kind: 'nested', epoch: String(epoch + 1n), sequence: '1', pageObservedUs: '20' })
  expect(vi.getTimerCount()).toBe(0)
  clock.receive({ ...position, epoch: String(epoch + 2n), pageObservedUs: '21' })
  expect(vi.getTimerCount()).toBe(1)
  clock.stop({ kind: 'clear' })
  expect(vi.getTimerCount()).toBe(0)
})

test('backpressure declines observations before wire acceptance without blocking controls', () => {
  const r = rig({ sampleOnBackpressure: true })
  r.serve()
  const drain = vi.spyOn(r.child.stdin, 'writableNeedDrain', 'get').mockReturnValue(true)
  expect(r.app.observe(sample)).toBe(false)
  drain.mockReturnValue(false)
  expect(r.app.observe({ ...sample, sequence: 2n })).toBe(true)
  expect(r.child.of('Observe').map(o => o.body.sequence)).toEqual([2n])
  drain.mockReturnValue(true)
  expect(r.app.park()).toBe(true)
  expect(r.child.of('Park')).toHaveLength(1)
  expect(r.failures()).toEqual([])
})

test('only a complete numerical summary of this opening reaches the bounded log', () => {
  const { clock, delivery, scope } = fixture()
  const summary = { exact: 1, late: 2, hold: 3, none: 4, stale: 1, older: 2, space: 3, medianFrames: 1.5, maxFrames: 2 }
  clock.summary(scope, { ...summary, path: 'secret' })
  clock.summary(scope, { ...summary, late: -1 })
  clock.summary(scope, { ...summary, hold: Infinity })
  clock.summary({ ...scope, revision: '2' }, summary)
  clock.summary(scope, summary)
  expect(delivery.summary.mock.calls).toEqual([[summary]])
})
