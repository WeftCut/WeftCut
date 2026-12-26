import { expect, test, vi } from 'vitest'
import { MIB, PERFORMANCE_FIELDS } from '../../../shared/performance-settings'
import { retainGpuBufferLease } from '../../gpuBufferBudget'
import { previewDecoderMiB } from '../../previewGpuBudget'
import { capacity, plan } from '../worker/testing/scripted'
import { createDesktopGovernor, denialAmounts, type OutputProvider } from '.'
import { accepted, setup } from './testing/budgets'

const fixed = Number(plan.sceneBytes + plan.targetBytes)
const output = Number(plan.outputBytes)
const slot = { ...capacity.slots[0], width: 512, height: 512, codedPixels: BigInt(MIB / 4), inputBytes: BigInt(MIB + 1) }
const deliveries = ['bytes', 'shared-d3d11'] as const
const one = { ...capacity, slots: [slot] }
const texture = { ...slot, sourceKind: 'd3d11' as const }
const hardware = { ...capacity, slots: [texture] }

test('a quote for a different delivery is refused before admission', () => {
  const { governor, snapshot } = setup({ delivery: 'shared-d3d11' })
  const before = snapshot()
  expect(governor.plan(plan, new Map())).toMatchObject({ reason: 'refused' })
  expect(snapshot()).toEqual(before)
})

test('inspection splits fixed and publication charges and reads thread policy at each plan', () => {
  const { governor, policy, snapshot } = setup()
  const before = snapshot()
  const grant = accepted(governor.plan(plan, new Map()))
  expect(grant).toMatchObject({ decoderThreads: plan.slots.length, softwareThreads: policy.softwareThreads, maxActiveDecoders: plan.slots.length,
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
  policy.softwareThreads = 2
  policy.maxActiveDecoders = policy.decoderThreads = 1
  policy.allowSpare = false
  const second = accepted(governor.plan(plan, new Map()))
  expect(second).toMatchObject({ maxActiveDecoders: 1, decoderThreads: 1, softwareThreads: 2, allowSpare: false })
  second.outputs.lease.release()
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: fixed }, held: 2 })
  second.fixed.release()
  policy.allowSpare = true
  const empty = accepted(governor.plan({ ...plan, preparationPossible: false, slots: [] }, new Map()))
  expect(empty).toMatchObject({ decoderThreads: 0, softwareThreads: 2, maxActiveDecoders: 0, allowSpare: false })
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

test('mixed slots add their own pool and decoder charges to shared outputs and roll back either shortfall', () => {
  const delivery = 'shared-d3d11'
  const { governor, snapshot, settings, limits } = setup({ delivery, outputs: {
    kind: delivery, acquire: () => ({
      kind: delivery, ownerPid: 1, adapterLuid: plan.adapterLuid!, handles: [1n], lease: { release() {} },
    }),
  } })
  const slots = [texture, { ...slot, slot: 1 }]
  settings.preview_gpu_sessions = 1
  limits.bytes = fixed + output + 4 * MIB
  const before = snapshot()
  const grant = accepted(governor.plan({ ...plan, delivery, slots, readbackBytes: 0n }, new Map()))
  const fixedCharge = snapshot()
  expect(fixedCharge).toMatchObject({ held: Math.ceil(fixed / MIB) + Math.ceil(output / MIB),
    buffers: { preview_bytes: fixed + output } })
  limits.bytes = fixed + output + 2 * MIB
  const ask = () => governor.capacity({ ...capacity, slots })
  expect(ask()).toMatchObject({ reason: 'bytes', detail: expect.stringContaining('slot 1') })
  limits.bytes += 2 * MIB
  expect(snapshot()).toEqual(fixedCharge)
  settings.preview_gpu_sessions = 0
  expect(ask()).toMatchObject({ reason: 'sessions', detail: expect.stringContaining('slot 0') })
  settings.preview_gpu_sessions = 1
  expect(snapshot()).toEqual(fixedCharge)
  const loans = accepted(ask())
  const area = Number(slot.codedPixels)
  expect(snapshot()).toMatchObject({
    preview: { sessions: { used: 1 }, codedPixelArea: { used: area } },
    buffers: { preview_bytes: fixed + output + 4 * MIB },
    held: fixedCharge.held + 4 + Math.ceil(previewDecoderMiB(area, 'copy')) + Math.ceil(previewDecoderMiB(area, 'shared')),
  })
  for (const loan of loans) loan.release()
  grant.fixed.release()
  grant.outputs.lease.release()
  expect(snapshot()).toEqual(before)
})

test('shared Pixi and overlapping workers obey the same live limits in both directions', () => {
  const { governor, preview, options, settings, limits, buffers } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 1
  const pixi = preview.reserve('pixi', slot, 1)!
  const ask = () => governor.capacity(hardware)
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
  const [other] = accepted(createDesktopGovernor(options).capacity(hardware))
  expect(preview.reserve('pixi', slot, 1)).toBeNull()
  other.release()
  lease.release()
  expect(preview.reserve('pixi', slot, 1)).not.toBeNull()
})

test.each(deliveries)('%s ordered loans return exactly the rounded pool and decoder memory once', delivery => {
  const { governor, snapshot, settings, buffers } = setup({ delivery })
  const shared = delivery === 'shared-d3d11'
  if (!shared) settings.preview_gpu_sessions = settings.preview_gpu_pixel_area = 0
  const before = snapshot()
  const sourceKind = shared ? 'd3d11' as const : 'planes' as const
  const small = { ...capacity.slots[1], sourceKind }
  const memory = (area: bigint) => Math.ceil(previewDecoderMiB(Number(area), shared ? 'shared' : 'copy'))
  const release = vi.spyOn(buffers, 'release')
  const [first, second] = accepted(governor.capacity({ ...capacity, slots: [{ ...slot, sourceKind }, small] }))
  expect(snapshot()).toMatchObject({
    preview: shared ? { sessions: { used: 2 }, codedPixelArea: { used: Number(slot.codedPixels + small.codedPixels) } } : before.preview,
    buffers: { preview_bytes: 2 * MIB + 4 * Number(small.codedPixels) },
    held: 2 + memory(slot.codedPixels) + 1 + memory(small.codedPixels),
  })
  second.release()
  second.release()
  expect(snapshot()).toMatchObject({ held: 2 + memory(slot.codedPixels), buffers: { preview_bytes: 2 * MIB },
    preview: shared ? { sessions: { used: 1 }, codedPixelArea: { used: Number(slot.codedPixels) } } : before.preview })
  settings.preview_gpu_sessions = shared ? 0 : 1
  first.release()
  first.release()
  expect(release).toHaveBeenCalledTimes(2)
  settings.preview_gpu_sessions = before.preview.sessions.max
  expect(snapshot()).toEqual(before)
})

test.each(deliveries)('%s reports decoder return only after both charges are gone', delivery => {
  const returned = vi.fn(() => snapshot())
  const { governor, snapshot } = setup({ delivery, track: () => returned })
  const before = snapshot()
  const [loan] = accepted(governor.capacity(one))
  expect(returned).not.toHaveBeenCalled()
  loan.release()
  loan.release()
  expect(returned).toHaveBeenCalledOnce()
  expect(returned).toHaveReturnedWith(before)
})

test('planes refuse malformed slots and only the byte budget limits a valid pool', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  for (const bad of [{ codedPixels: 1n }, { inputBytes: 0n }]) {
    const detail = 'codedPixels' in bad ? `slot 0 Invalid ${slot.width}x${slot.height} area` : 'slot 0 Empty input pool'
    expect(governor.capacity({ ...one, slots: [{ ...slot, ...bad }] })).toMatchObject({ reason: 'refused', detail })
    expect(snapshot()).toEqual(before)
  }
  const inputBytes = BigInt((PERFORMANCE_FIELDS.preview_gpu_pool_slots.max + 1) * MIB)
  const [loan] = accepted(governor.capacity({ ...one, slots: [{ ...slot, inputBytes }] }))
  expect(snapshot().buffers.preview_bytes).toBe(Number(inputBytes))
  loan.release()
  expect(snapshot()).toEqual(before)
})

test('spares use the slot charge and cannot bypass a changed policy', () => {
  const { governor, policy, snapshot } = setup({ delivery: 'shared-d3d11' })
  const question = { ...hardware, spare: true }
  const before = snapshot()
  const [lease] = accepted(governor.capacity(question))
  expect(snapshot().held).toBe(2 + Math.ceil(previewDecoderMiB(Number(slot.codedPixels), 'shared')))
  lease.release()
  policy.allowSpare = false
  expect(governor.capacity(question)).toMatchObject({ reason: 'refused' })
  expect(snapshot()).toEqual(before)
})

test('unrepresentable shared pools and inconsistent area fail closed, even late in a batch', () => {
  const { governor, snapshot } = setup({ delivery: 'shared-d3d11' })
  const before = snapshot()
  const max = BigInt(PERFORMANCE_FIELDS.preview_gpu_pool_slots.max * MIB)
  for (const inputBytes of [0n, max + 1n, (1n << 64n) - 1n]) {
    const slots = [capacity.slots[0], { ...texture, slot: 1, inputBytes }]
    const rounded = (inputBytes + BigInt(MIB) - 1n) / BigInt(MIB) * BigInt(MIB)
    expect(governor.capacity({ ...capacity, slots })).toEqual({
      reason: 'bytes', detail: `slot 1 inputBytes=${inputBytes} bytes asked=${rounded} held=0 limit=${max}`,
    })
    expect(snapshot()).toEqual(before)
  }
  const area = before.preview.codedPixelArea
  expect(governor.capacity({ ...one, slots: [{ ...texture, codedPixels: 1n }] })).toEqual({
    reason: 'area', detail: `slot 0 Invalid ${slot.width}x${slot.height} area asked=1 held=${area.used} limit=${area.max}`,
  })
  const [full] = accepted(governor.capacity({ ...one, slots: [{ ...texture, inputBytes: max }] }))
  expect(snapshot().buffers.preview_bytes).toBe(Number(max))
  full.release()
  expect(snapshot()).toEqual(before)
})

test.each(deliveries)('%s late pool and ledger denials explain the shortfall and roll back without waking', async delivery => {
  const track = vi.fn()
  const { governor, limits, snapshot, buffers } = setup({ delivery, track })
  const firstSlot = delivery === 'bytes' ? slot : texture
  const slots = [firstSlot, { ...firstSlot, slot: 1 }]
  const decoder = Math.ceil(previewDecoderMiB(Number(slot.codedPixels), delivery === 'bytes' ? 'copy' : 'shared'))
  const motif = buffers.reserve('motif', 1)
  const wake = vi.fn()
  const watch = governor.onRelease(wake)
  function denied(reason: string, asked: number, held: number, limit: number) {
    const before = snapshot()
    const answer = governor.capacity({ ...capacity, slots })
    expect(answer).toMatchObject({ reason, detail: expect.stringContaining(`asked=${asked} held=${held} limit=${limit}`) })
    if (!Array.isArray(answer)) expect(denialAmounts(answer)).toEqual({ asked, held, limit })
    expect(snapshot()).toEqual(before)
  }
  limits.bytes = 4 * MIB
  denied('bytes', 2 * MIB, 2 * MIB + 1, limits.bytes)
  limits.bytes++
  const first = 1 + 2 + decoder
  for (const [asked, held] of [[2, first], [decoder, first + 2]]) {
    limits.memory = held
    denied('resource', asked, held, limits.memory)
  }
  await Promise.resolve()
  expect(wake).not.toHaveBeenCalled()
  expect(track).not.toHaveBeenCalled()
  watch.stop()
  buffers.release(motif)
})

test.each(deliveries)('%s only live offered loans covering the whole destination transfer, including rounding headroom', delivery => {
  const { governor, snapshot } = setup({ delivery })
  const before = snapshot()
  const loans = accepted(governor.capacity({ ...capacity, slots: [slot, { ...slot, slot: 1 }, { ...slot, slot: 2 }] }))
  const existing = new Map(loans.map((lease, i) => [BigInt(i + 1), lease]))
  const slots = [{ ...slot, inputBytes: BigInt(2 * MIB) }, { ...slot, slot: 1, inputBytes: BigInt(2 * MIB + 1) },
    { ...slot, slot: 2, width: 513, codedPixels: 513n * 512n }]
  const retained = slots.map(({ slot }) => ({ slot, owner: 1n, credit: BigInt(slot + 1) }))
  function check(ids: bigint[]) {
    const grant = accepted(governor.plan({ ...plan, delivery, slots, retained }, existing))
    expect(grant.retainedCredits).toEqual(ids)
    grant.outputs.lease.release()
    grant.fixed.release()
  }
  check([1n])
  slots[0].slot = 1
  check([])
  slots[0].slot = 0
  slots[0].codedPixels--
  check([])
  slots[0].codedPixels++
  loans[0].release()
  check([])
  loans[1].release()
  loans[2].release()
  expect(snapshot()).toEqual(before)
})

test.each(deliveries)('%s a live storage change prevents transfer of an otherwise eligible decoder', delivery => {
  const { governor, snapshot } = setup({ delivery })
  const before = snapshot()
  const [loan] = accepted(governor.capacity(one))
  const credit = 1n
  const quote: typeof plan = { ...plan, delivery, slots: one.slots, retained: [{ credit, slot: slot.slot, owner: 1n }] }
  function retained() {
    const grant = accepted(governor.plan(quote, new Map([[credit, loan]])))
    grant.fixed.release()
    grant.outputs.lease.release()
    return grant.retainedCredits
  }
  expect(retained()).toEqual([credit])
  quote.slots = [texture]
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
  const { governor, preview, buffers, settings, limits } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 2
  limits.bytes = 3 * MIB
  const pixi = preview.reserve('pixi', slot, 2)!
  const lifetime = retainGpuBufferLease(buffers, pixi.bufferLease)
  const done = lifetime.reference()
  const wake = vi.fn()
  const unsubscribe = governor.onRelease(wake)
  expect(governor.capacity({ ...capacity, slots: capacity.slots.map(s => ({ ...s, sourceKind: 'd3d11' })) })).toMatchObject({ reason: 'sessions' })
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

test('equal IOSurface and D3D11 sets take exactly the same charges without byte packets', () => {
  function charge(delivery: 'shared-iosurface' | 'shared-d3d11') {
    const { governor, policy, snapshot } = setup({ delivery, outputs: {
      kind: delivery,
      acquire(_, count) {
        const lease = { release: vi.fn() }
        return delivery === 'shared-iosurface' ? { kind: delivery, count, send: vi.fn(), lease }
          : { kind: delivery, ownerPid: 1, handles: Array.from({ length: count }, (_, i) => BigInt(i + 1)), adapterLuid: plan.adapterLuid!, lease }
      },
    } })
    const before = snapshot()
    policy.outputCount = 3
    const grant = accepted(governor.plan({ ...plan, delivery, requireHardware: true }, new Map()))
    grant.fixed.release()
    const charged = snapshot()
    const bytes = policy.outputCount * Number(plan.outputBytes)
    expect(charged).toMatchObject({ buffers: { preview_bytes: bytes }, held: Math.ceil(bytes / MIB) })
    grant.outputs.lease.release()
    expect(snapshot()).toEqual(before)
    return charged
  }
  expect(charge('shared-iosurface')).toEqual(charge('shared-d3d11'))
})

test('a smaller viewer quote fits after either target or output denial and returns both charges', () => {
  const { governor, policy, limits, snapshot } = setup({ outputs: {
    kind: 'bytes', acquire: (p, count) => ({ kind: 'bytes',
      views: Array.from({ length: count }, () => new Uint8Array(Number(p.outputBytes))), lease: { release() {} } }),
  } })
  policy.outputCount = 3
  const quote = (width: number, height: number) => {
    const outputBytes = BigInt(width * height * 4)
    return { ...plan, width, height, outputBytes, targetBytes: outputBytes * 3n, readbackBytes: outputBytes }
  }
  const full = quote(1024, 512)
  const targets = Number(full.sceneBytes + full.targetBytes)
  const outputs = Number(full.outputBytes) * policy.outputCount
  for (const [held, asked] of [[0, targets], [targets, outputs]]) {
    limits.bytes = held + asked - 1
    const before = snapshot()
    const refusal = governor.plan(full, new Map())
    if (!('reason' in refusal)) throw Error('expected GPU denial')
    expect(refusal.reason).toBe('bytes')
    expect(denialAmounts(refusal)).toEqual({ asked, held, limit: limits.bytes })
    expect(snapshot()).toEqual(before)
    for (const scaled of [quote(512, 256), quote(256, 128)]) {
      const grant = accepted(governor.plan(scaled, new Map()))
      const fixedBytes = Number(scaled.sceneBytes + scaled.targetBytes)
      const setBytes = Number(scaled.outputBytes) * policy.outputCount
      expect(snapshot().buffers.preview_bytes).toBe(fixedBytes + setBytes)
      expect(snapshot().held).toBe([fixedBytes, Number(scaled.readbackBytes), setBytes, setBytes * 2]
        .reduce((sum, n) => sum + Math.ceil(n / MIB), 0))
      grant.fixed.release()
      expect(snapshot().buffers.preview_bytes).toBe(setBytes)
      grant.outputs.lease.release()
      expect(snapshot()).toEqual(before)
    }
  }
})

function sharedPlan(...placements: [number, ...string[]][]) {
  const slots = placements.map(([width], slot) => ({
    ...texture, slot, width, height: 1, codedPixels: BigInt(width), inputBytes: BigInt(width * 8),
  }))
  const clips = placements.flatMap(([, ...ids], slot) => ids.map(layerId =>
    ({ ...plan.clips[0], layerId, slot, decodePath: { lane: 'd3d11va' as const } })))
  return { ...plan, delivery: 'shared-d3d11' as const, slots, clips }
}

test('the empty pool fits both exact maxima despite Pixi, retained credits, cuts and planes', () => {
  const { governor, preview, settings } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 2
  settings.preview_gpu_pixel_area = 30
  const p = sharedPlan([20, 'first', 'cut'], [10, 'second'], [50, 'software'])
  const pixi = preview.reserve('pixi', p.slots[1], 1)
  const [loan] = accepted(governor.capacity({ ...capacity, slots: [p.slots[0]] }))
  const quote = { ...p, slots: [p.slots[0], p.slots[1], { ...p.slots[2], sourceKind: 'planes' as const }],
    retained: [{ slot: 0, owner: 1n, credit: 1n }] }
  const existing = new Map([[1n, loan]])
  const grant = accepted(governor.plan(quote, existing))
  expect(grant.retainedCredits).toEqual([1n])
  grant.outputs.lease.release()
  grant.fixed.release()
  settings.preview_gpu_sessions--
  settings.preview_gpu_pixel_area--
  expect(governor.plan(quote, existing)).toMatchObject({ degrade: {
    bounds: ['sessions', 'area'], asked: { sessions: 2, area: 30 }, limits: { sessions: 1, area: 29 }, layerIds: ['second'],
  } })
  loan.release()
  preview.release(pixi)
})

test('old shared pools can transfer only their combined surplus within the new area headroom', () => {
  const { governor, settings } = setup({ delivery: 'shared-d3d11' })
  const old = sharedPlan([15, 'a'], [15, 'b'])
  const loans = accepted(governor.capacity({ ...capacity, slots: old.slots }))
  const existing = new Map(loans.map((loan, i) => [BigInt(i + 1), loan]))
  const p = sharedPlan([10, 'a'], [10, 'b'], [10, 'c'])
  const retained = old.slots.map(({ slot }) => ({ slot, owner: 1n, credit: BigInt(slot + 1) }))
  settings.preview_gpu_pixel_area = 35
  const grant = accepted(governor.plan({ ...p, retained }, existing))
  expect(grant.retainedCredits).toEqual([1n])
  grant.fixed.release()
  grant.outputs.lease.release()
  for (const loan of loans) loan.release()
})

test('largest slots win before repeated layers and equal slots follow layer IDs across renumberings', () => {
  const { governor, settings, snapshot, limits } = setup({ delivery: 'shared-d3d11' })
  limits.bytes = 0
  const placements: [number, ...string[]][] = [[10, 'b', 'b'], [10, 'a'], [6, 'z'], [6, 'z']]
  for (const order of [placements, [...placements].reverse()]) {
    const p = sharedPlan(...order)
    for (const [sessions, layerIds] of [[3, ['z']], [2, ['z']], [1, ['b', 'z']], [0, ['a', 'b', 'z']]] as const) {
      settings.preview_gpu_sessions = sessions
      const before = snapshot()
      expect(governor.plan(p, new Map())).toMatchObject({
        reason: 'sessions', detail: `Shared slots sessions asked=4 limit=${sessions}`,
        degrade: { bounds: ['sessions'], asked: { sessions: 4, area: 32 }, layerIds },
      })
      expect(snapshot()).toEqual(before)
    }
  }
})

test('a repeated layer takes all its slots or none and a cut shares the kept slot', () => {
  const { governor, settings } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 2
  settings.preview_gpu_pixel_area = 30
  const quote = sharedPlan([10, 'a', 'b'], [20, 'b'], [10, 'c'])
  expect(governor.plan(quote, new Map())).toMatchObject({ degrade: { layerIds: ['c'] } })
  settings.preview_gpu_pixel_area--
  expect(governor.plan(quote, new Map())).toMatchObject({ degrade: { layerIds: ['b'] } })
})

test('a repeated layer ranks by its largest slot whichever clip arrives first', () => {
  const { governor, settings } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 2
  const p = sharedPlan([10, 'z'], [20, 'z'], [15, 'a'])
  for (const clips of [p.clips, [...p.clips].reverse()]) {
    expect(governor.plan({ ...p, clips }, new Map())).toMatchObject({ degrade: { layerIds: ['a'] } })
  }
})

test.each([[1920, 1080, 3], [3840, 2160, 1]])('a repeated %i × %i file fills the available slots with %i excess layers',
  (width, height, extra) => {
    const { governor, preview } = setup({ delivery: 'shared-d3d11' })
    const { sessions, codedPixelArea } = preview.snapshot()
    const area = width * height
    const keep = Math.min(sessions.max, Math.floor(codedPixelArea.max / area))
    const count = keep + extra
    const ids = Array.from({ length: count }, (_, i) => String(i)).sort()
    const p = sharedPlan(...ids.map((id): [number, string] => [area, id]))
    const slots = p.slots.map(s => ({ ...s, width, height }))
    expect(governor.plan({ ...p, slots }, new Map())).toMatchObject({ degrade: {
      asked: { sessions: count, area: count * area }, layerIds: ids.slice(keep),
    } })
  })

test('coded area skips an oversized slot and packs smaller slots to the exact boundary', () => {
  const { governor, settings } = setup({ delivery: 'shared-d3d11' })
  settings.preview_gpu_sessions = 5
  settings.preview_gpu_pixel_area = 30
  const p = sharedPlan([31, 'large'], [20, 'middle'], [11, 'skip'], [10, 'small'])
  expect(governor.plan(p, new Map())).toMatchObject({
    reason: 'area', detail: 'Shared slots area asked=72 limit=30',
    degrade: { bounds: ['area'], asked: { sessions: 4, area: 72 }, limits: { sessions: 5, area: 30 }, layerIds: ['large', 'skip'] },
  })
})

test('a planes-only plan never consults the shared pool and can still retain larger copy storage', () => {
  const { governor, preview } = setup()
  const [loan] = accepted(governor.capacity(one))
  const snapshot = vi.spyOn(preview, 'snapshot')
  const smaller = { ...slot, width: 1, codedPixels: BigInt(slot.height), inputBytes: 4n * BigInt(slot.height) }
  const grant = accepted(governor.plan({ ...plan, slots: [smaller], retained: [{ slot: 0, owner: 1n, credit: 1n }] }, new Map([[1n, loan]])))
  expect(snapshot).not.toHaveBeenCalled()
  expect(grant.retainedCredits).toEqual([1n])
  grant.fixed.release()
  grant.outputs.lease.release()
  loan.release()
})
