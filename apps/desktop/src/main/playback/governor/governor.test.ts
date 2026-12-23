import { expect, test, vi } from 'vitest'
import { MIB, PERFORMANCE_FIELDS } from '../../../shared/performance-settings'
import { retainGpuBufferLease } from '../../gpuBufferBudget'
import { previewDecoderMiB } from '../../previewGpuBudget'
import { capacity, plan } from '../worker/testing/scripted'
import { createDesktopGovernor, type OutputProvider } from '.'
import { accepted, setup } from './testing/budgets'

const fixed = Number(plan.sceneBytes + plan.targetBytes)
const output = Number(plan.outputBytes)
const slot = { ...capacity.slots[0], width: 512, height: 512, codedPixels: BigInt(MIB / 4), inputBytes: BigInt(MIB + 1) }
const copyMiB = Math.ceil(previewDecoderMiB(Number(slot.codedPixels), 'copy'))
const one = { ...capacity, slots: [slot] }

test('a quote for a different transport is refused before admission', () => {
  const { governor, snapshot } = setup({ transport: 'shared-d3d11' })
  const before = snapshot()
  expect(governor.plan(plan, new Map())).toMatchObject({ reason: 'refused' })
  expect(snapshot()).toEqual(before)
})

test('inspection splits fixed and publication charges and reads thread policy at each plan', () => {
  const { governor, policy, snapshot } = setup()
  const before = snapshot()
  const grant = accepted(governor.plan(plan, new Map()))
  expect(grant).toMatchObject({ decoderThreads: plan.slots.length, maxActiveDecoders: plan.slots.length,
    allowSpare: true, outputs: { kind: 'inspection' } })
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: fixed + output }, preview: before.preview, held: 3 })
  grant.fixed.release()
  grant.fixed.release()
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: output }, held: 1 })
  grant.outputs.lease.release()
  grant.outputs.lease.release()
  expect(snapshot()).toEqual(before)

  const noSpare = accepted(governor.plan({ ...plan, preparationPossible: false }, new Map()))
  expect(noSpare.allowSpare).toBe(false)
  noSpare.fixed.release()
  noSpare.outputs.lease.release()
  policy.maxActiveDecoders = policy.decoderThreads = 1
  policy.allowSpare = false
  const second = accepted(governor.plan(plan, new Map()))
  expect(second).toMatchObject({ maxActiveDecoders: 1, decoderThreads: 1, allowSpare: false })
  second.outputs.lease.release()
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: fixed }, held: 2 })
  second.fixed.release()
  policy.allowSpare = true
  const empty = accepted(governor.plan({ ...plan, preparationPossible: false, slots: [] }, new Map()))
  expect(empty).toMatchObject({ decoderThreads: 0, maxActiveDecoders: 0, allowSpare: false })
  empty.fixed.release()
  empty.outputs.lease.release()
  expect(snapshot()).toEqual(before)
})

test('provider receives the quote after storage admission and owns both byte copies until final release', () => {
  const release = vi.fn()
  const acquire = vi.fn((p: typeof plan, count: number) => ({
    kind: 'bytes' as const, views: Array.from({ length: count }, () => new Uint8Array(Number(p.outputBytes))), lease: { release },
  }))
  const { governor, policy, limits, snapshot } = setup({ outputs: { kind: 'bytes', acquire } })
  policy.outputCount = 2
  const before = snapshot()
  const p = { ...plan, outputBytes: BigInt(MIB), width: 512, height: 512 }
  limits.memory = 2 + policy.outputCount
  expect(governor.plan(p, new Map())).toMatchObject({ reason: 'resource' })
  expect(acquire).not.toHaveBeenCalled()
  expect(snapshot()).toEqual(before)
  limits.memory += 2 * policy.outputCount
  const grant = accepted(governor.plan(p, new Map()))
  expect(acquire).toHaveBeenCalledExactlyOnceWith(p, policy.outputCount)
  grant.fixed.release()
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: policy.outputCount * MIB }, held: 3 * policy.outputCount })
  expect(release).not.toHaveBeenCalled()
  grant.outputs.lease.release()
  grant.outputs.lease.release()
  expect(release).toHaveBeenCalledTimes(1)
  expect(snapshot()).toEqual(before)
})

test('plan names policy, representability and budget failures and unwinds each partial reservation', () => {
  const { governor, policy, limits, buffers, snapshot } = setup()
  buffers.reserve('motif', 7)
  function denied(reason: string, asked: number | bigint, held: number, limit: number, p = plan) {
    const before = snapshot()
    expect(governor.plan(p, new Map())).toMatchObject({ reason,
      detail: expect.stringContaining(`asked=${asked} held=${held} limit=${limit}`) })
    expect(snapshot()).toEqual(before)
  }
  policy.decoderThreads = 0
  denied('threads', 1, 0, 0)
  policy.decoderThreads = 1
  policy.maxActiveDecoders = 0
  denied('threads', 1, 0, 0)
  policy.maxActiveDecoders = 1
  policy.outputCount = 2
  denied('refused', policy.outputCount, 0, 1)
  policy.outputCount = 1
  const huge = 2n ** 63n
  denied('resource', huge / BigInt(MIB) + 1n, 2, limits.memory, { ...plan, readbackBytes: huge + 1n })
  denied('bytes', huge + plan.targetBytes, 7, limits.bytes, { ...plan, sceneBytes: huge })
  limits.bytes = fixed + 7
  denied('bytes', output, limits.bytes, limits.bytes)
  limits.bytes += output
  for (const memory of [1, 2, 3]) {
    limits.memory = memory
    denied('resource', 1, memory, memory)
  }
})

test('provider refusal, throw and wrong count leave no storage or budget behind', () => {
  const refusal = { reason: 'refused', detail: 'outputs asked=1 held=2 limit=2' } as const
  const release = vi.fn()
  const provider: OutputProvider = { kind: 'bytes', acquire: () => refusal }
  const { governor, snapshot } = setup({ outputs: provider })
  const before = snapshot()
  expect(governor.plan(plan, new Map())).toEqual(refusal)
  expect(snapshot()).toEqual(before)
  provider.acquire = () => { throw Error('allocation') }
  expect(governor.plan(plan, new Map())).toMatchObject({ reason: 'refused', detail: expect.stringContaining('allocation') })
  expect(snapshot()).toEqual(before)
  provider.acquire = () => ({ kind: 'bytes', views: [], lease: { release } })
  expect(governor.plan(plan, new Map())).toMatchObject({ reason: 'refused' })
  expect(release).toHaveBeenCalledTimes(1)
  expect(snapshot()).toEqual(before)
})

test('Pixi and overlapping workers obey the same live limits in both directions', () => {
  const { governor, preview, options, settings, limits, buffers } = setup()
  settings.preview_gpu_sessions = 1
  const pixi = preview.reserve('pixi', slot, 1)!
  const ask = () => governor.capacity(one)
  expect(ask()).toMatchObject({ reason: 'sessions', detail: expect.stringContaining('asked=1 held=1 limit=1') })
  settings.preview_gpu_sessions = 2
  settings.preview_gpu_pixel_area = MIB / 4
  expect(ask()).toMatchObject({ reason: 'area', detail: expect.stringContaining(`asked=${slot.codedPixels} held=${slot.codedPixels} limit=${slot.codedPixels}`) })
  settings.preview_gpu_pixel_area *= 2
  limits.bytes = MIB * 3 - 1
  expect(ask()).toMatchObject({ reason: 'bytes', detail: expect.stringContaining(`asked=${2 * MIB} held=${MIB} limit=${limits.bytes}`) })
  preview.release(pixi)
  const [lease] = accepted(ask())
  expect(preview.reserve('pixi', slot, 1)).toBeNull()
  expect(buffers.reserve('motif', MIB)).toBeNull()
  limits.bytes = 4 * MIB
  const [other] = accepted(createDesktopGovernor(options).capacity(one))
  expect(preview.reserve('pixi', slot, 1)).toBeNull()
  other.release()
  lease.release()
  expect(preview.reserve('pixi', slot, 1)).not.toBeNull()
})

test('ordered loans round up input bytes and return the original charges despite settings changes', () => {
  const { governor, snapshot, settings } = setup()
  const before = snapshot()
  const small = capacity.slots[1]
  const [first, second] = accepted(governor.capacity({ ...capacity, slots: [slot, small] }))
  expect(snapshot()).toMatchObject({ preview: { sessions: { used: 2 } }, buffers: { preview_bytes: 2 * MIB + 4 * Number(small.codedPixels) } })
  second.release()
  second.release()
  expect(snapshot()).toMatchObject({ held: 2 + copyMiB, buffers: { preview_bytes: 2 * MIB },
    preview: { sessions: { used: 1 }, codedPixelArea: { used: Number(slot.codedPixels) } } })
  settings.preview_gpu_sessions = 0
  first.release()
  first.release()
  settings.preview_gpu_sessions = before.preview.sessions.max
  expect(snapshot()).toEqual(before)
})

test('spares use the configured transport charge and cannot bypass a changed policy', () => {
  const { governor, policy, snapshot } = setup({ transport: 'shared-d3d11' })
  const question = { ...one, spare: true }
  const before = snapshot()
  const [lease] = accepted(governor.capacity(question))
  expect(snapshot().held).toBe(2 + Math.ceil(previewDecoderMiB(Number(slot.codedPixels), 'shared')))
  lease.release()
  policy.allowSpare = false
  expect(governor.capacity(question)).toMatchObject({ reason: 'refused' })
  expect(snapshot()).toEqual(before)
})

test('unrepresentable pools and inconsistent area fail closed, even late in a batch', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  const max = BigInt(PERFORMANCE_FIELDS.preview_gpu_pool_slots.max * MIB)
  for (const inputBytes of [0n, max + 1n, (1n << 64n) - 1n]) {
    const slots = [capacity.slots[0], { ...slot, slot: 1, inputBytes }]
    expect(governor.capacity({ ...capacity, slots })).toMatchObject({ reason: 'bytes', detail: expect.stringContaining(String(inputBytes)) })
    expect(snapshot()).toEqual(before)
  }
  expect(governor.capacity({ ...one, slots: [{ ...slot, codedPixels: 1n }] })).toMatchObject({ reason: 'area' })
  const [full] = accepted(governor.capacity({ ...one, slots: [{ ...slot, inputBytes: max }] }))
  expect(snapshot().buffers.preview_bytes).toBe(Number(max))
  full.release()
  expect(snapshot()).toEqual(before)
})

test('a later session refusal or either ledger throw returns the entire decoder batch', () => {
  const { governor, settings, limits, snapshot } = setup()
  const slots = [slot, { ...slot, slot: 1 }]
  settings.preview_gpu_sessions = 1
  const before = snapshot()
  expect(governor.capacity({ ...capacity, slots })).toMatchObject({ reason: 'sessions' })
  expect(snapshot()).toEqual(before)
  settings.preview_gpu_sessions++
  const first = 2 + copyMiB
  for (const [asked, held] of [[2, first], [copyMiB, first + 2]]) {
    limits.memory = held
    const start = snapshot()
    expect(governor.capacity({ ...capacity, slots })).toMatchObject({ reason: 'resource',
      detail: expect.stringContaining(`asked=${asked} held=${held} limit=${limits.memory}`) })
    expect(snapshot()).toEqual(start)
  }
})

test('only live offered loans covering the whole destination transfer, including rounding headroom', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  const loans = accepted(governor.capacity({ ...capacity, slots: [slot, { ...slot, slot: 1 }, { ...slot, slot: 2 }] }))
  const existing = new Map(loans.map((lease, i) => [BigInt(i + 1), lease]))
  const slots = [{ ...slot, inputBytes: BigInt(2 * MIB) }, { ...slot, slot: 1, inputBytes: BigInt(2 * MIB + 1) },
    { ...slot, slot: 2, width: 513, codedPixels: 513n * 512n }]
  const retained = slots.map(({ slot }) => ({ slot, owner: 1n, credit: BigInt(slot + 1) }))
  function check(ids: bigint[]) {
    const grant = accepted(governor.plan({ ...plan, slots, retained }, existing))
    expect(grant.retainedCredits).toEqual(ids)
    grant.outputs.lease.release()
    grant.fixed.release()
  }
  check([1n])
  loans[0].release()
  check([])
  loans[1].release()
  loans[2].release()
  expect(snapshot()).toEqual(before)
})

test('a live storage change prevents transfer of an otherwise eligible decoder', () => {
  const transport = 'shared-d3d11'
  const { governor, policy, snapshot } = setup({ transport })
  const before = snapshot()
  const [loan] = accepted(governor.capacity(one))
  const credit = 1n
  const quote: typeof plan = { ...plan, transport, slots: one.slots, retained: [{ credit, slot: slot.slot, owner: 1n }] }
  function retained() {
    const grant = accepted(governor.plan(quote, new Map([[credit, loan]])))
    grant.fixed.release()
    grant.outputs.lease.release()
    return grant.retainedCredits
  }
  expect(retained()).toEqual([credit])
  policy.storage = { ...policy.storage, [transport]: 'copy' }
  expect(retained()).toEqual([])
  loan.release()
  expect(snapshot()).toEqual(before)
})

test('unsubscribe cancels an already queued release for that listener alone', async () => {
  const { governor, buffers } = setup()
  const cancelled = vi.fn()
  const active = vi.fn()
  const unsubscribe = governor.onRelease(cancelled)
  const live = governor.onRelease(active)
  buffers.release(buffers.reserve('motif', MIB))
  unsubscribe.stop()
  await Promise.resolve()
  expect(active).toHaveBeenCalledTimes(1)
  expect(cancelled).not.toHaveBeenCalled()
  live.stop()
})

test('subscribe before retry catches a concurrent retirement and the final import, without rollback or duplicate wakes', async () => {
  const { governor, preview, buffers, settings, limits } = setup()
  settings.preview_gpu_sessions = 2
  limits.bytes = 3 * MIB
  const pixi = preview.reserve('pixi', slot, 2)!
  const lifetime = retainGpuBufferLease(buffers, pixi.bufferLease)
  const done = lifetime.reference()
  const wake = vi.fn()
  const unsubscribe = governor.onRelease(wake)
  expect(governor.capacity(capacity)).toMatchObject({ reason: 'sessions' })
  await Promise.resolve()
  expect(wake).not.toHaveBeenCalled()
  preview.release(pixi, true)
  lifetime.retire()
  expect(governor.capacity(one)).toMatchObject({ reason: 'bytes' })
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(1)
  done()
  done()
  preview.release(pixi)
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(2)
  const [loan] = accepted(governor.capacity(one))
  loan.release()
  loan.release()
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(3)
  const motif = buffers.reserve('motif', MIB)
  buffers.release(motif)
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(4)
  unsubscribe.stop()
  buffers.release(buffers.reserve('motif', MIB))
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(4)
})

test('ledger, buffer and session returns share one cancellable wake per turn', async () => {
  const { governor, background, listeners, preview, buffers } = setup()
  const wake = vi.fn()
  const subscription = governor.onRelease(wake)
  expect(listeners.size).toBe(0)
  background(4)
  subscription.ledger(true)
  const schedule = vi.spyOn(globalThis, 'queueMicrotask')
  buffers.release(buffers.reserve('motif', 1))
  background(3)
  background(2)
  preview.release(preview.reserve('pixi', slot, 1))
  expect(schedule).toHaveBeenCalledOnce()
  expect(wake).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(wake.mock.calls).toEqual([['ledger']])
  background(1)
  subscription.ledger(false)
  await Promise.resolve()
  expect(wake).toHaveBeenCalledOnce()
  subscription.ledger(true)
  background(0)
  subscription.stop()
  await Promise.resolve()
  expect(listeners.size).toBe(0)
  expect(wake).toHaveBeenCalledOnce()
})
