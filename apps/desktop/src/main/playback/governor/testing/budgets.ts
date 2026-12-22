import { expect, vi } from 'vitest'
import { MIB, PERFORMANCE_DEFAULTS } from '../../../../shared/performance-settings'
import { createGpuBufferBudget } from '../../../gpuBufferBudget'
import { createPreviewGpuBudget } from '../../../previewGpuBudget'
import * as resources from '../../../resources'
import type { Denial, Grant, Lease } from '../../worker'
import { createDesktopGovernor, inspectionOutputs, type GovernorOptions } from '..'

export function setup(overrides: Partial<GovernorOptions> = {}) {
  const settings = { ...PERFORMANCE_DEFAULTS }
  const limits = { bytes: settings.gpu_buffer_mib * MIB, memory: 2048 }
  const policy: ReturnType<GovernorOptions['policy']> = {
    decoderThreads: 3, maxActiveDecoders: 4, allowSpare: true, outputCount: 1,
    storage: { planes: 'copy', 'shared-d3d11': 'shared' },
  }
  const buffers = createGpuBufferBudget(() => limits.bytes)
  const preview = createPreviewGpuBudget(() => ({ ...settings }), buffers)
  let held = 0
  vi.spyOn(resources, 'reserveResources').mockImplementation((threads, amount) => {
    const mib = Math.ceil(amount)
    if (threads || held + mib > limits.memory) throw Error('ledger full')
    held += mib
    return () => { held -= mib }
  })
  const snapshot = () => ({ preview: preview.snapshot(), buffers: buffers.snapshot(), held })
  const options: GovernorOptions = {
    buffers, preview, policy: () => ({ ...policy }), transport: 'planes', outputs: inspectionOutputs,
    resources: { reserve: resources.reserveResources, snapshot: () => ({ reserved_mib: held }), limitMiB: () => limits.memory },
    ...overrides,
  }
  return { governor: createDesktopGovernor(options), options, settings, limits, policy, buffers, preview, snapshot }
}

export function accepted<T extends Grant | Lease[]>(decision: T | Denial): T {
  expect(decision).not.toHaveProperty('reason')
  if ('reason' in decision) throw Error(decision.detail)
  return decision
}
