import { HW_BUDGET_EXCEEDED, type PreviewGpuBudgetSnapshot } from '../shared/ipc'
import { MIB, performanceSettings, previewGpuReferenceFps, type PerformanceSettings } from '../shared/performance-settings'
import { reserveResources } from './resources'
import { createGpuBufferBudget, gpuBufferBudget, retainGpuBufferLease, type GpuBufferBudget, type GpuBufferLease } from './gpuBufferBudget'

export interface PreviewGpuCodedSize {
  width: number
  height: number
}

export interface PreviewGpuBudgetLease {
  readonly sessionId: string
  readonly codedPixelArea: number
  readonly bufferLease: GpuBufferLease
}

export interface PreviewGpuBudgetController {
  reserve(sessionId: string, codedSize: PreviewGpuCodedSize, poolSize?: number): PreviewGpuBudgetLease | null
  release(lease: PreviewGpuBudgetLease | null | undefined, retainBuffer?: boolean): void
  /// Active decoder count and picture area. previewGpu.ts adds open-pool
  /// footprint; the shared byte allocator also accounts for retired imports.
  snapshot(): Omit<PreviewGpuBudgetSnapshot, 'slotVram'>
}

export function createPreviewGpuBudget(getSettings: () => PerformanceSettings = performanceSettings,
  buffers: GpuBufferBudget = createGpuBufferBudget(() => getSettings().gpu_buffer_mib * MIB)): PreviewGpuBudgetController {
  const leases = new Map<string, PreviewGpuBudgetLease>()
  let usedCodedPixelArea = 0

  return {
    reserve(sessionId, codedSize, poolSize = getSettings().preview_gpu_pool_slots) {
      const limits = getSettings()
      if (leases.has(sessionId)) return null
      if (leases.size >= limits.preview_gpu_sessions) return null
      if (
        !Number.isSafeInteger(codedSize.width)
        || !Number.isSafeInteger(codedSize.height)
        || codedSize.width <= 0
        || codedSize.height <= 0
      ) {
        return null
      }
      const codedPixelArea = codedSize.width * codedSize.height
      if (!Number.isSafeInteger(codedPixelArea)) return null
      if (usedCodedPixelArea + codedPixelArea > limits.preview_gpu_pixel_area) return null
      if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 16) return null
      const bufferLease = buffers.reserve('preview', codedPixelArea * 4 * poolSize)
      if (!bufferLease) return null
      const lease = Object.freeze({
        sessionId,
        codedPixelArea,
        bufferLease,
      })
      leases.set(sessionId, lease)
      usedCodedPixelArea += codedPixelArea
      return lease
    },

    release(lease, retainBuffer = false) {
      if (!lease || leases.get(lease.sessionId) !== lease) return
      leases.delete(lease.sessionId)
      usedCodedPixelArea -= lease.codedPixelArea
      if (!retainBuffer) buffers.release(lease.bufferLease)
    },

    snapshot() {
      const limits = getSettings()
      return {
        currency: 'coded-pixel-area',
        sessions: { used: leases.size, max: limits.preview_gpu_sessions },
        codedPixelArea: {
          used: usedCodedPixelArea,
          max: limits.preview_gpu_pixel_area,
          calibratedFps: previewGpuReferenceFps(),
        },
      }
    },
  }
}

/// One admission authority for every open and close. It greedily reserves
/// coded pixel AREA (not pixel rate), a hard session slot and shared-buffer
/// bytes before native allocation. The budget owns validation and idempotent
/// lease release; callers never recompute policy.
export const previewGpuBudget = createPreviewGpuBudget(performanceSettings, gpuBufferBudget)

const retired = new Set<() => void>()

export function onPreviewDecoderRetired(listener: () => void) {
  retired.add(listener)
  return () => { retired.delete(listener) }
}

export function reservePreviewDecoder(sessionId: string, codedWidth: number, codedHeight: number, poolSize: number,
  storage: 'shared' | 'copy' = 'shared') {
  const lease = previewGpuBudget.reserve(sessionId, { width: codedWidth, height: codedHeight }, poolSize)
  if (!lease) throw new Error(HW_BUDGET_EXCEEDED)
  const lifetime = retainGpuBufferLease(gpuBufferBudget, lease.bufferLease)
  let releaseDecoder = () => {}
  // A failed step of the release must not stop the next: a single leak
  // here holds capacity for the rest of the app session.
  const release = () => {
    try { previewGpuBudget.release(lease, true) }
    finally {
      try { lifetime.retire() }
      finally { releaseDecoder(); for (const notify of retired) notify() }
    }
  }
  // Copy-back keeps decoded frames in host memory. Match decode_memory_mib's
  // sixteen RGBA-equivalent surfaces, including codec-private storage.
  const bytesPerPixel = storage === 'copy' ? 64 : 24
  try { releaseDecoder = reserveResources(0, 64 + codedWidth * codedHeight * bytesPerPixel / MIB) }
  catch (error) { release(); throw error }
  return { lifetime, release }
}
