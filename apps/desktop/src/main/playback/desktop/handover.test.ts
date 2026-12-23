import { expect, test, vi } from 'vitest'
import { createHandover } from './handover'
import { viewer } from './policy'

const credit = () => ({ sessionId: 'slot', codedPixelArea: 1, bufferLease: { kind: 'preview' as const, bytes: 4 } })
const scope = { view: '1', revision: '2' }
const denial = { kind: 'clear', reason: 'denied', makeRoom: { ...scope, firstMs: viewer.page.limits.firstMs } } as const

test('a picture cannot cancel a clear waiting for credits', async () => {
  const send = vi.fn()
  const handover = createHandover(send)
  const worker = handover.worker(1n)
  const loan = credit()
  worker.acquired(loan)
  handover.clear(denial)
  handover.picture()
  expect(send).not.toHaveBeenCalled()
  worker.returned(loan)
  await Promise.resolve()
  expect(send).toHaveBeenCalledWith(denial)
})

test.each(['before', 'after'])('a picture ends yield attribution when the report arrives %s it', timing => {
  const send = vi.fn()
  const handover = createHandover(send)
  handover.clear(denial)
  if (timing === 'before') expect(handover.yielded(scope)).toBe(true)
  send.mockClear()
  handover.supersede(scope)
  handover.picture()
  if (timing === 'after') expect(handover.yielded(scope)).toBe(false)
  handover.clear(denial)
  expect(send).toHaveBeenLastCalledWith(denial)
})

test.each([0, 1])('settling worker %i leaves the other credits outstanding and clears only once', async first => {
  const send = vi.fn()
  const handover = createHandover(send)
  const workers = [handover.worker(1n), handover.worker(2n)]
  const loans = [credit(), credit()]
  workers.forEach((worker, i) => worker.acquired(loans[i]))
  handover.clear(denial)
  workers[first].settled()
  expect(send).not.toHaveBeenCalled()
  const other = 1 - first
  workers[other].returned(loans[other])
  await Promise.resolve()
  expect(send).toHaveBeenCalledWith(denial)
  workers[other].settled()
  expect(send).toHaveBeenCalledOnce()
})
