import { expect, test, vi } from 'vitest'
import { viewerIpc, type PictureIdentity } from '../../../shared/nativeViewer'
import { createViewer, receivePictures } from './viewer'

const scope = { view: '1', revision: '1', epoch: '1' }
function picture(position: number): PictureIdentity {
  return { ...scope, positionUs: String(position), id: String(position), transport: 'planes', width: 1, height: 1 }
}

test('the summary uses composition frame distances and counts only never-selected discards', () => {
  const report = vi.fn()
  const viewer = createViewer(report)
  const opening = { view: '1', revision: '1', root: 'root', firstEpoch: '1' }
  const open = { ...opening, kind: 'open' as const, cadenceMs: 10, viewer: { capacity: 2, summaryMs: 500, limits: { firstMs: 50, stallMs: 10, lagUs: 100, lagWindowMs: 20 } } }
  viewer.control(open, 0)
  viewer.begin(scope)
  const tick = (position: number, now = 0) => viewer.select(opening, '1', true, position, now, 25, 1)
  const arrive = (pos: number) => viewer.arrive(picture(pos), { close() {} } as ImageBitmap)
  tick(0)
  arrive(0)
  arrive(40_000)
  tick(40_000)
  tick(80_000)
  tick(200_000)
  arrive(240_000)
  arrive(280_000)
  viewer.begin()
  expect(report).not.toHaveBeenCalled()
  tick(0, open.viewer.summaryMs)
  expect(report.mock.calls).toEqual([[opening, {
    none: 1, exact: 1, late: 2, hold: 1, medianFrames: 2.5, maxFrames: 4, older: 1, space: 1, stale: 1,
  }]])
  viewer.control({ kind: 'clear' }, 0)
  expect(viewer.current()).toBeUndefined()
})

test('only the page port delivers and a stale completion is closed before the next transfer', () => {
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { addEventListener, removeEventListener: vi.fn() })
  const viewer = createViewer(vi.fn())
  const port = { postMessage: vi.fn(), onmessage: vi.fn() }
  const close = vi.fn()
  receivePictures(viewer.arrive)
  const message = addEventListener.mock.calls[0]![1]
  const original = port.onmessage
  message({ source: {}, data: viewerIpc.port, ports: [port] })
  expect(port.onmessage).toBe(original)
  message({ source: window, data: viewerIpc.port, ports: [port] })
  port.onmessage({ data: { picture: picture(1), bitmap: { close } } })
  expect(close).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledBefore(port.postMessage)
})

test.each(['clear', 'nested'])('preparing preserves only the hold and %s closes it', end => {
  const viewer = createViewer(vi.fn())
  const opening = { view: '1', revision: '1', root: 'root', firstEpoch: '1' }
  viewer.control({ ...opening, kind: 'open', cadenceMs: 10, viewer: { capacity: 2, summaryMs: 500, limits: { firstMs: 50, stallMs: 10, lagUs: 100, lagWindowMs: 20 } } }, 0)
  viewer.begin(scope)
  const held = { close: vi.fn() }
  const queued = { close: vi.fn() }
  viewer.arrive(picture(0), held as unknown as ImageBitmap)
  viewer.arrive(picture(1), queued as unknown as ImageBitmap)
  expect(viewer.select(opening, '1', false, 0, 0, 25, 1)?.outcome).toBe('exact')
  viewer.control({ kind: 'preparing' }, 0)
  expect(queued.close).toHaveBeenCalledOnce()
  expect(viewer.waiting(1)).toMatchObject({ outcome: 'hold', entry: { bitmap: held } })
  expect(held.close).not.toHaveBeenCalled()
  if (end === 'clear') viewer.control({ kind: 'clear' }, 0)
  else viewer.nested()
  expect(held.close).toHaveBeenCalledOnce()
  expect(viewer.current()).toBeUndefined()
})
