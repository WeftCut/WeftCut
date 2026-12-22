import { HW_BUDGET_EXCEEDED, type PreviewGpuBudgetSnapshot } from '../shared/ipc'
import { MIB, PERFORMANCE_FIELDS, performanceSettings, previewGpuReferenceFps, type PerformanceSettings } from '../shared/performance-settings'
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

export interface PreviewGpuLimit {
  reason: 'sessions' | 'area' | 'bytes'
  asked: number | `${number}x${number}`
  held: number
  limit: number
}

export interface PreviewGpuBudgetController {
  reserveDetailed(sessionId: string, codedSize: PreviewGpuCodedSize, poolSize: number): PreviewGpuBudgetLease | PreviewGpuLimit
  onRelease(notify: (lease: PreviewGpuBudgetLease) => void): () => void
  reserve(sessionId: string, codedSize: PreviewGpuCodedSize, poolSize?: number): PreviewGpuBudgetLease | null
  release(lease: PreviewGpuBudgetLease | null | undefined, retainBuffer?: boolean): void
  /// Active decoder count and picture area. previewGpu.ts adds open-pool
  /// footprint; the shared byte allocator also accounts for retired imports.
  snapshot(): Omit<PreviewGpuBudgetSnapshot, 'slotVram'>
}

export function createPreviewGpuBudget(getSettings: () => PerformanceSettings = performanceSettings,
  buffers: GpuBufferBudget = createGpuBufferBudget(() => getSettings().gpu_buffer_mib * MIB)): PreviewGpuBudgetController {
  const leases = new Map<string, PreviewGpuBudgetLease>()
  const listeners = new Set<(lease: PreviewGpuBudgetLease) => void>()
  let usedCodedPixelArea = 0

  const controller: PreviewGpuBudgetController = {
    reserve(sessionId, codedSize, poolSize = getSettings().preview_gpu_pool_slots) {
      const result = controller.reserveDetailed(sessionId, codedSize, poolSize)
      return 'reason' in result ? null : result
    },

    reserveDetailed(sessionId, codedSize, poolSize) {
      const limits = getSettings()
      if (leases.has(sessionId) || leases.size >= limits.preview_gpu_sessions) {
        return { reason: 'sessions', asked: 1, held: leases.size, limit: limits.preview_gpu_sessions }
      }
      if (
        !Number.isSafeInteger(codedSize.width)
        || !Number.isSafeInteger(codedSize.height)
        || codedSize.width <= 0
        || codedSize.height <= 0
      ) {
        return { reason: 'area', asked: `${codedSize.width}x${codedSize.height}`,
          held: usedCodedPixelArea, limit: limits.preview_gpu_pixel_area }
      }
      const codedPixelArea = codedSize.width * codedSize.height
      if (!Number.isSafeInteger(codedPixelArea) || usedCodedPixelArea + codedPixelArea > limits.preview_gpu_pixel_area) {
        return { reason: 'area', asked: codedPixelArea, held: usedCodedPixelArea, limit: limits.preview_gpu_pixel_area }
      }
      const { min, max } = PERFORMANCE_FIELDS.preview_gpu_pool_slots
      const bytes = codedPixelArea * 4 * poolSize
      if (!Number.isInteger(poolSize) || poolSize < min || poolSize > max) {
        return { reason: 'bytes', asked: bytes, held: 0, limit: codedPixelArea * 4 * max }
      }
      const bufferLease = buffers.reserve('preview', bytes)
      if (!bufferLease) {
        const { used_bytes, limit_bytes } = buffers.snapshot()
        return { reason: 'bytes', asked: bytes, held: used_bytes, limit: limit_bytes }
      }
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
      for (const notify of listeners) {
        try { notify(lease) }
        catch (error) { console.warn('Preview GPU release listener failed', error) }
      }
    },

    onRelease(notify) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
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
  return controller
}

/// One admission authority for every open and close. It greedily reserves
/// coded pixel AREA (not pixel rate), a hard session slot and shared-buffer
/// bytes before native allocation. The budget owns validation and idempotent
/// lease release; callers never recompute policy.
export const previewGpuBudget = createPreviewGpuBudget(performanceSettings, gpuBufferBudget)

export function previewDecoderMiB(codedPixelArea: number, storage: 'shared' | 'copy') {
  // Copy-back keeps decoded frames in host memory. Match decode_memory_mib's
  // sixteen RGBA-equivalent surfaces, including codec-private storage.
  const bytesPerPixel = storage === 'copy' ? 64 : 24
  return 64 + codedPixelArea * bytesPerPixel / MIB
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
      finally { releaseDecoder() }
    }
  }
  try { releaseDecoder = reserveResources(0, previewDecoderMiB(codedWidth * codedHeight, storage)) }
  catch (error) { release(); throw error }
  return { lifetime, release }
}
