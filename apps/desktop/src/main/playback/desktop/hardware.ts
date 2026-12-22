import { coalesceHwLaneResolution, resolveHwLane, type DecodeCapabilityStore } from '../../decode-capability'
import { createDecodeProbeProcess } from '../../decodeProbeProcess'
import type { hardwareEnvironment } from '../../desktopEnvironment'
import type { DocumentHost } from '../document'
import { inspection } from './policy'

type Probe = Parameters<typeof createDecodeProbeProcess>[0] & {
  failure?(reason: string): void
}
type Resolver = ReturnType<typeof coalesceHwLaneResolution>

export interface Hardware {
  environment: ReturnType<typeof hardwareEnvironment>
  store: DecodeCapabilityStore
  macResolver?: (store: DecodeCapabilityStore) => Resolver
}

export function inspectionResolver(inputs: Hardware, deps: Probe): DocumentHost['resolve'] {
  const store: DecodeCapabilityStore = {
    get: (...args) => inputs.store.get(...args),
    getDiagnostic: (...args) => inputs.store.getDiagnostic?.(...args),
    put() {},
  }
  if (inputs.macResolver) return inputs.macResolver(store)

  // A revision shares one queue and one in-flight answer per format.
  // A killed child can still own its reservation while a new revision starts.
  const revisions = new WeakMap<AbortSignal, Resolver>()
  function revision(signal: AbortSignal) {
    const probe = createDecodeProbeProcess({ ...deps, ...inspection.probe })
    signal.addEventListener('abort', () => probe.stop(), { once: true })
    return coalesceHwLaneResolution(({ classKey, path }) => resolveHwLane({
      ...inputs.environment, store, classKey,
      unavailableReason: () => probe.unavailableReason,
      probe: async (lane, device) => {
        if (lane === 'sw' || lane === 'videotoolbox') return { ok: false, reason: 'probe unavailable', cacheable: false }
        const answer = await probe.probe({ path, lane, device, timeoutMs: inspection.probe.timeoutMs })
        if (!signal.aborted && answer.cacheable === false) deps.failure?.(`${lane} probe failed (${answer.reason})`)
        return answer
      },
    }))
  }
  return (request, signal) => {
    signal.throwIfAborted()
    const resolve = revisions.get(signal) ?? revision(signal)
    revisions.set(signal, resolve)
    return resolve(request)
  }
}
