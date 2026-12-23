import { MIB } from '../../../shared/performance-settings'
import type { GpuBufferLease } from '../../gpuBufferBudget'
import type { Denial, Grant, Lease } from '../worker'
import type { GovernorOptions } from '.'

type Amount = number | bigint

export type Amounts = { asked: number, held: number, limit: number }
export type Wake = 'preview' | 'buffers' | 'ledger'

// CapacityAnswer serializes the denial itself. Keep diagnostics off the wire.
const amounts = new WeakMap<Denial, Amounts>()

export function denialAmounts(denial: Denial) {
  return amounts.get(denial)
}

export function limit(reason: Denial['reason'], name: string, asked: Amount | string, held: number, max: number): Denial {
  const denial = { reason, detail: `${name} asked=${asked} held=${held} limit=${max}` }
  if (typeof asked !== 'string') amounts.set(denial, { asked: Number(asked), held, limit: max })
  return denial
}

// A synchronous rollback cannot make capacity available to another caller.
// Waking on it would turn a failed multi-slot retry into a busy loop.
const cancelled = new WeakSet<object>()

export function subscribe({ preview, buffers, resources, wakes }: GovernorOptions, notify: (cause: Wake) => void) {
  let active = true
  let queued: Wake | undefined
  let stopLedger: (() => void) | undefined
  function released(cause: Wake, lease?: object, buffer?: object) {
    if (lease && (cancelled.has(lease) || wakes?.(lease, buffer) === false)) return
    // A ledger drop also restores offers. A session can return its buffer first.
    if (queued) {
      if (cause === 'ledger' || queued === 'buffers') queued = cause
      return
    }
    queued = cause
    // The worker forbids reentry during release. Coalesce a decoder and its buffer.
    queueMicrotask(() => {
      const cause = queued
      queued = undefined
      if (active && cause) notify(cause)
    })
  }
  const stopPreview = preview.onRelease(lease => released('preview', lease, lease.bufferLease))
  const stopBuffers = buffers.onRelease(lease => released('buffers', lease))
  function ledger(enabled: boolean) {
    stopLedger?.()
    stopLedger = enabled ? resources.onRelease(() => released('ledger')) : undefined
    if (!enabled && queued === 'ledger') queued = undefined
  }
  return {
    ledger,
    rebaseLedger() { if (stopLedger) ledger(true) },
    stop() { active = false; stopPreview(); stopBuffers(); ledger(false) },
  }
}

export interface Holdings {
  buffer?: GpuBufferLease
  decoder?: { area: number, storage: 'shared' | 'copy', session?: object }
  mib: number
}

export class Reservation implements Lease {
  readonly held: Holdings = { mib: 0 }
  private readonly releases: (() => void)[] = []

  hold(release: () => void, mib = 0) {
    this.releases.push(release)
    this.held.mib += Math.ceil(mib)
  }

  pool(buffer: GpuBufferLease, release: () => void) {
    this.held.buffer = buffer
    this.hold(release, buffer.bytes / MIB)
  }

  commit(track: GovernorOptions['track']) {
    const returned = track?.(this.held)
    if (returned) this.releases.unshift(returned)
  }

  cancel() {
    const { buffer, decoder } = this.held
    if (buffer) cancelled.add(buffer)
    if (decoder?.session) cancelled.add(decoder.session)
    this.release()
  }

  release() {
    for (const release of this.releases.splice(0).reverse()) {
      try { release() }
      catch (error) { console.warn('Playback reservation release failed', error) }
    }
  }
}

export function transaction<T extends Lease[] | Grant>(
  { track }: GovernorOptions, acquire: (open: () => Reservation) => T | Denial,
): T | Denial {
  const loans: Reservation[] = []
  let committed = false
  try {
    const result = acquire(() => {
      const loan = new Reservation()
      loans.push(loan)
      return loan
    })
    if ('reason' in result) return result
    for (const loan of loans) loan.commit(track)
    committed = true
    return result
  } catch (error) {
    return { reason: 'resource', detail: String(error) }
  } finally {
    if (!committed) for (const loan of loans.reverse()) loan.cancel()
  }
}

export function resourceFailure({ resources }: GovernorOptions, mib: number, error: unknown): Denial {
  const denial = limit('resource', 'MiB', Math.ceil(mib), resources.snapshot().reserved_mib, resources.limitMiB())
  denial.detail += ` (${String(error)})`
  return denial
}

export function memoryBytes(options: GovernorOptions, loan: Reservation, bytes: bigint) {
  const unit = BigInt(MIB)
  return memory(options, loan, Number((bytes + unit - 1n) / unit))
}

export function memory(options: GovernorOptions, loan: Reservation, mib: number) {
  if (!mib) return
  try { loan.hold(options.resources.reserve(0, mib), mib) }
  catch (error) { return resourceFailure(options, mib, error) }
}

export function gpu(options: GovernorOptions, loan: Reservation, bytes: bigint) {
  if (!bytes) return
  const { buffers } = options
  try {
    const lease = Number.isSafeInteger(Number(bytes)) && buffers.reserve('preview', Number(bytes))
    if (lease) {
      loan.pool(lease, () => buffers.release(lease))
      return
    }
    const { used_bytes, limit_bytes } = buffers.snapshot()
    return limit('bytes', 'GPU bytes', bytes, used_bytes, limit_bytes)
  } catch (error) {
    return resourceFailure(options, Number(bytes) / MIB, error)
  }
}
