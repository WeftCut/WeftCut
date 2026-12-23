import { expect, test, vi } from 'vitest'
import type { Holdings } from '../governor'
import { accepted, setup } from '../governor/testing/budgets'
import { capacity, plan } from '../worker/testing/scripted'
import { admission } from './admission'
import { createHandover } from './handover'
import { viewer } from './policy'

const credit = (shared = false): Holdings => ({
  decoder: { storage: shared ? 'shared' : 'copy', area: 1, session: shared ? {} : undefined },
  buffer: { kind: 'preview', bytes: 4 }, mib: 2,
})
const scope = { view: '1', revision: '2' }
const denial = { kind: 'clear', reason: 'denied', makeRoom: { ...scope, firstMs: viewer.page.limits.firstMs } } as const

test('a picture cannot cancel a clear waiting for credits', async () => {
  const send = vi.fn()
  const handover = createHandover(send)
  const worker = handover.worker(1n)
  const release = worker.acquired(credit())
  handover.clear(denial)
  handover.picture()
  expect(send).not.toHaveBeenCalled()
  release()
  expect(send).not.toHaveBeenCalled()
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
  const releases = workers.map((worker, i) => worker.acquired(credit(i === 1)))
  handover.clear(denial)
  workers[first].settled()
  expect(send).not.toHaveBeenCalled()
  const other = 1 - first
  releases[other]()
  await Promise.resolve()
  expect(send).toHaveBeenCalledWith(denial)
  workers[other].settled()
  expect(send).toHaveBeenCalledOnce()
})

test('shared admission excludes only actual engine holdings across deliveries and retired output sets', async () => {
  const { options, preview, buffers, snapshot } = setup()
  const before = snapshot()
  const send = vi.fn()
  const gate = createHandover(send)
  const retiring = gate.worker(1n)
  const planes = admission(options, 'bytes', vi.fn(), undefined, undefined, retiring)
  const grant = accepted(planes.plan(plan, new Map()))
  const [copy] = accepted(planes.capacity({ ...capacity, slots: [capacity.slots[0]] }))
  const shared = admission(options, 'shared-d3d11', vi.fn(), undefined, undefined, gate.worker(2n))
  const [texture] = accepted(shared.capacity({ ...capacity, slots: [{ ...capacity.slots[0], sourceKind: 'd3d11' }] }))
  const pixi = preview.reserve('pixi', { width: 2, height: 3 }, 1)!
  const skipped = vi.fn()
  function check() {
    for (const [reason, editor] of [['sessions', 1], ['area', pixi.codedPixelArea], ['bytes', pixi.bufferLease.bytes]] as const) {
      const amounts = { asked: editor + 1, held: editor, limit: editor }
      gate.offer(scope, reason, amounts, { budgets: options, offerSkipped: skipped })
      expect(skipped).toHaveBeenLastCalledWith(scope, reason, amounts, editor, false)
    }
  }
  check()
  gate.clear(denial)
  copy.release()
  grant.fixed.release()
  retiring.settled()
  check()
  expect(send).not.toHaveBeenCalled()
  texture.release()
  await Promise.resolve()
  expect(send).toHaveBeenCalledExactlyOnceWith(denial)
  expect(buffers.snapshot().preview_bytes).toBe(pixi.bufferLease.bytes + Number(plan.outputBytes))
  grant.outputs.lease.release()
  check()
  planes.unsubscribe()
  shared.unsubscribe()
  preview.release(pixi)
  expect(snapshot()).toEqual(before)
})

test('a shared retry keeps the healthy credit and yield waits for both input kinds', async () => {
  const { options, snapshot } = setup()
  const before = snapshot()
  const send = vi.fn()
  const gate = createHandover(send)
  const delivery = 'shared-d3d11'
  const worker = admission(options, delivery, vi.fn(), undefined, undefined, gate.worker(1n))
  const slots = capacity.slots.slice(0, 2).map(s => ({ ...s, sourceKind: 'd3d11' as const }))
  const [failed, healthy] = accepted(worker.capacity({ ...capacity, slots }))
  const retained = slots.map(({ slot }) => ({ slot, owner: BigInt(slot + 1), credit: BigInt(slot + 1) }))
  const planes = capacity.slots[0]
  const grant = accepted(worker.plan({ ...plan, delivery, retained, slots: [planes, slots[1]] },
    new Map([[1n, failed], [2n, healthy]])))
  expect(grant.retainedCredits).toEqual([2n])
  failed.release()
  const [replacement] = accepted(worker.capacity({ ...capacity, slots: [planes] }))
  expect(snapshot().preview.sessions.used).toBe(1)
  const skipped = vi.fn()
  for (const reason of ['sessions', 'area', 'bytes', 'resource'] as const) {
    const amounts = { asked: 1, held: 1, limit: 1 }
    gate.offer(scope, reason, amounts, { budgets: options, offerSkipped: skipped })
    expect(skipped).toHaveBeenLastCalledWith(scope, reason, amounts, 0, false)
  }
  gate.clear(denial)
  healthy.release()
  await Promise.resolve()
  expect(send).not.toHaveBeenCalled()
  replacement.release()
  await Promise.resolve()
  expect(send).toHaveBeenCalledExactlyOnceWith(denial)
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.unsubscribe()
  expect(snapshot()).toEqual(before)
})
