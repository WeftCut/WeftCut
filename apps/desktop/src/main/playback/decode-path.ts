import { classKeyOf, parseClassKey, type HwLaneResolution } from '../decode-capability'
import type { MediaVideoMetadata } from '../state/model'
import type { NativeDecodePath } from '../../shared/nativeViewer'

export type EngineDecodePath = NativeDecodePath

export type EngineTransport = 'shared-texture' | 'planes'
export type ResolveHardware = (request: { path: string; classKey: string }) => Promise<HwLaneResolution>

function waitForResolution(pending: Promise<HwLaneResolution>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<HwLaneResolution>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason ?? new Error('stage aborted'))
    }
    signal.addEventListener('abort', abort, { once: true })
    pending.then(
      result => { signal.removeEventListener('abort', abort); resolve(result) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}

export async function decodePathForSource(
  path: string,
  metadata: MediaVideoMetadata | null,
  transport: EngineTransport,
  resolveHardware: ResolveHardware,
  signal: AbortSignal,
): Promise<EngineDecodePath> {
  signal.throwIfAborted()
  if (!metadata?.codec) return { lane: 'sw' }
  const classKey = classKeyOf(metadata.codec, metadata.pix_fmt ?? null, metadata.width ?? 0, metadata.height ?? 0)
  if (!parseClassKey(classKey)) return { lane: 'sw' }
  const resolution = await waitForResolution(resolveHardware({ path, classKey }), signal)
  signal.throwIfAborted()
  if (!resolution.ok || !resolution.lane) return { lane: 'sw' }
  if (transport === 'shared-texture' && resolution.lane !== 'd3d11va') return { lane: 'sw' }
  if (transport === 'planes' && resolution.lane === 'd3d11va') return { lane: 'sw' }
  if (resolution.lane === 'vaapi') {
    return resolution.device ? { lane: 'vaapi', device: resolution.device } : { lane: 'sw' }
  }
  return { lane: resolution.lane }
}
