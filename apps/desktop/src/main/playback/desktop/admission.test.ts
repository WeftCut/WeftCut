import { expect, test, vi } from 'vitest'
import { MIB } from '../../../shared/performance-settings'
import {
  DEFAULT_RESOURCE_POLICY, hydrateResourceAllocation, resolveResourcePolicy, resourceAllocation, resourceManagementEnabled,
} from '../../../shared/resource-policy'
import { accepted, setup } from '../governor/testing/budgets'
import { capacity, next, plan, scope } from '../worker/testing/scripted'
import { admission } from './admission'
import { outputProvider } from './outputs'
import { viewer } from './policy'

function fixture() {
  const { options, buffers, limits } = setup()
  const notify = vi.fn()
  const host = admission(options, plan.delivery, notify)
  function deny(session: bigint) {
    const quote = { ...plan, scope: { ...next, session } }
    const limit = limits.bytes
    limits.bytes = 0
    expect(host.plan(quote, new Map())).toMatchObject({ reason: 'bytes' })
    limits.bytes = limit
  }
  function release() {
    const held = buffers.reserve('motif', 1)
    expect(held).toBeTruthy()
    buffers.release(held)
  }
  return { host, notify, limits, buffers, deny, release }
}

test('each plan follows processing effort with a two-owner floor and unchanged decoder limits and charges', ({ onTestFinished }) => {
  const initial = resourceAllocation()
  const managed = resourceManagementEnabled()
  onTestFinished(() => {
    hydrateResourceAllocation(initial)
    if (!managed) hydrateResourceAllocation()
  })
  const { options, snapshot } = setup()
  const host = admission(options, plan.delivery, vi.fn())
  const slots = Array.from({ length: 5 }, (_, slot) => ({ ...plan.slots[0], slot }))
  // Whole MiB keep a per-owner charge visible after ledger rounding.
  const quote = { ...plan, slots, readbackBytes: BigInt(MIB) }
  const before = snapshot()
  let charges: ReturnType<typeof snapshot> | undefined
  for (const processing of ['low', 'high', 'balanced'] as const) {
    const allocation = resolveResourcePolicy({ ...DEFAULT_RESOURCE_POLICY, processing }, undefined, 8)
    hydrateResourceAllocation(allocation)
    const grant = accepted(host.plan(quote, new Map()))
    expect(grant).toMatchObject({
      decoderThreads: Math.max(2, allocation.task_threads), softwareThreads: 1, maxActiveDecoders: slots.length, allowSpare: false,
    })
    charges ??= snapshot()
    expect(snapshot()).toEqual(charges)
    grant.fixed.release()
    grant.outputs.lease.release()
    expect(snapshot()).toEqual(before)
  }
  host.unsubscribe()
})

test('an early release wakes the denied plan once and cannot wake its denied retry', async () => {
  const { host, notify, deny, release } = fixture()
  deny(next.session)
  release()
  await Promise.resolve()
  expect(notify).not.toHaveBeenCalled()
  host.finished(next.session)
  expect(notify).toHaveBeenCalledOnce()
  notify.mockClear()
  const retry = next.session + 1n
  deny(retry)
  host.finished(retry)
  expect(notify).not.toHaveBeenCalled()
})

test('a retiring decoder denial cannot hold back a release after the replacement was refused', async () => {
  const { host, notify, limits, buffers, deny, release } = fixture()
  accepted(host.plan(plan, new Map()))
  deny(next.session)
  host.finished(next.session)
  limits.bytes = 0
  expect(host.capacity(capacity)).toMatchObject({ reason: 'bytes' })
  limits.bytes = 1 + buffers.snapshot().used_bytes
  host.finished(scope.session)
  release()
  await Promise.resolve()
  expect(notify).toHaveBeenCalledOnce()
})

test('returning a decoder granted to the predecessor after a replacement plan wakes the replacement', async () => {
  const { host, notify, deny } = fixture()
  accepted(host.plan(plan, new Map()))
  deny(next.session)
  const slot = { ...capacity.slots[0], inputBytes: capacity.slots[0].codedPixels * 8n }
  const [decoder] = accepted(host.capacity({ ...capacity, slots: [slot] }))
  host.finished(next.session)
  expect(notify).not.toHaveBeenCalled()
  decoder.release()
  await Promise.resolve()
  expect(notify).toHaveBeenCalledOnce()
})

test('detaching discards an early release even if the denial reply arrives later', async () => {
  const { host, notify, deny, release } = fixture()
  deny(next.session)
  release()
  await Promise.resolve()
  expect(notify).not.toHaveBeenCalled()
  host.unsubscribe()
  host.finished(next.session)
  expect(notify).not.toHaveBeenCalled()
})

test('a viewer denied at the set limit can retry when a predecessor returns its set', async () => {
  const { options, snapshot } = setup()
  const before = snapshot()
  const notify = vi.fn()
  const { provider } = outputProvider('bytes', { gpu: null, luid: null }, new Set())
  const host = admission(options, 'bytes', notify, provider)
  let session = 0n
  const request = () => host.plan({ ...plan, scope: { ...scope, session: ++session } }, new Map())
  const held = Array.from({ length: viewer.sets }, () => {
    const grant = accepted(request())
    grant.fixed.release()
    return grant.outputs.lease
  })
  expect(request()).toMatchObject({ reason: 'resource', detail: expect.stringContaining('Viewer sets') })
  host.finished(session)
  await Promise.resolve()
  expect(notify).not.toHaveBeenCalled()
  held.pop()!.release()
  await Promise.resolve()
  expect(notify).toHaveBeenCalledOnce()
  const retry = accepted(request())
  host.unsubscribe()
  retry.fixed.release()
  retry.outputs.lease.release()
  for (const lease of held) lease.release()
  expect(snapshot()).toEqual(before)
})

test.each(['bytes', 'shared-d3d11'] as const)('%s ignores its own late decoder but wakes on a retiring worker with the same session', async delivery => {
  const { options, limits, buffers, snapshot } = setup()
  const before = snapshot()
  const notify = vi.fn()
  function open(wake: typeof notify) {
    const host = admission(options, delivery, wake)
    const grant = accepted(host.plan({ ...plan, delivery }, new Map()))
    const [loan] = accepted(host.capacity({ ...capacity, slots: [{ ...capacity.slots[0], sourceKind: delivery === 'bytes' ? 'planes' : 'd3d11' }] }))
    grant.fixed.release()
    grant.outputs.lease.release()
    return { host, loan }
  }
  const retiring = open(vi.fn())
  retiring.host.unsubscribe()
  const { host, loan } = open(notify)
  limits.memory = snapshot().held
  expect(host.capacity(capacity)).toMatchObject({ reason: 'resource' })
  host.denied('resource')
  host.finished(scope.session)
  loan.release()
  await Promise.resolve()
  expect(notify).not.toHaveBeenCalled()
  retiring.loan.release()
  await Promise.resolve()
  expect(notify.mock.calls).toEqual([[delivery === 'bytes' ? 'buffers' : 'preview']])
  expect(buffers.snapshot()).toEqual(before.buffers)
  host.unsubscribe()
})

test('a retiring worker wakes a replacement using the same session number', async () => {
  const { options, limits } = setup()
  const previous = admission(options, plan.delivery, vi.fn())
  const held = accepted(previous.plan(plan, new Map()))
  previous.unsubscribe()
  const notify = vi.fn()
  const replacement = admission(options, plan.delivery, notify)
  limits.bytes = 0
  expect(replacement.plan(plan, new Map())).toMatchObject({ reason: 'bytes' })
  replacement.finished(plan.scope.session)
  expect(notify).not.toHaveBeenCalled()
  held.fixed.release()
  held.outputs.lease.release()
  await Promise.resolve()
  expect(notify).toHaveBeenCalledOnce()
  replacement.unsubscribe()
})
