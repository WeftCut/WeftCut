import { classKeyOf, parseClassKey, type HwLaneResolution } from '../decode-capability'
import type { MediaVideoMetadata } from '../state/model'
import type { NativeDecodePath } from '../../shared/nativeViewer'

export type EngineDecodePath = NativeDecodePath

export type EngineTransport = 'shared-texture' | 'planes'
export type ResolveHardware = (request: { path: string; classKey: string }) => Promise<HwLaneResolution>

export interface SourceFailure { path: string; version: string | null; decodePath: EngineDecodePath; message: string }

/** The decode path named for each staged file, by path and version. It lasts
 * for the app session and is written nowhere. A hardware answer stands until
 * the file changes, and one that failed in the engine becomes software. The
 * resolver's "no" is asked again at every stage: its store answers the lasting
 * ones without a probe, and a probe that could not run (busy) must not hold a
 * file on software. */
export class DecodePathMemory {
  private readonly paths = new Map<string, EngineDecodePath>()
  private readonly explained = new Set<string>()
  private key(path: string, version: string) { return JSON.stringify([path, version]) }

  async resolve(path: string, version: string, metadata: MediaVideoMetadata | null,
    transport: EngineTransport, resolveHardware: ResolveHardware, signal: AbortSignal): Promise<EngineDecodePath> {
    const key = this.key(path, version)
    const known = this.paths.get(key)
    if (known) return known
    const choice = await choose(path, metadata, transport, resolveHardware, signal)
    if ('software' in choice) {
      const said = JSON.stringify([key, choice.software])
      if (!this.explained.has(said)) {
        this.explained.add(said)
        console.warn(`[native-video] software decode named for ${path}: ${choice.software}`)
      }
      if (choice.lasting) this.paths.set(key, { lane: 'sw' })
      return { lane: 'sw' }
    }
    this.paths.set(key, choice.named)
    return choice.named
  }

  failed(failure: SourceFailure) {
    if (failure.version === null || failure.decodePath.lane === 'sw') return
    this.paths.set(this.key(failure.path, failure.version), { lane: 'sw' })
  }
}

type Choice = { named: EngineDecodePath } | { software: string; lasting: boolean }

async function choose(path: string, metadata: MediaVideoMetadata | null, transport: EngineTransport,
  resolveHardware: ResolveHardware, signal: AbortSignal): Promise<Choice> {
  signal.throwIfAborted()
  if (!metadata?.codec) return { software: 'the file has no codec metadata', lasting: true }
  const classKey = classKeyOf(metadata.codec, metadata.pix_fmt ?? null, metadata.width ?? 0, metadata.height ?? 0)
  // An unparsed class skips the eligibility list inside the resolver.
  if (!parseClassKey(classKey)) return { software: 'its format class does not parse', lasting: true }
  const resolution = await waitForResolution(resolveHardware({ path, classKey }), signal)
  signal.throwIfAborted()
  if (!resolution.ok || !resolution.lane) return { software: resolution.reason ?? 'no hardware lane passed', lasting: false }
  const carried = transport === 'shared-texture' ? resolution.lane === 'd3d11va' : resolution.lane !== 'd3d11va'
  if (!carried) return { software: `the ${transport} worker does not carry ${resolution.lane}`, lasting: true }
  if (resolution.lane === 'vaapi') {
    return resolution.device ? { named: { lane: 'vaapi', device: resolution.device } }
      : { software: 'vaapi answered without a device', lasting: true }
  }
  return { named: { lane: resolution.lane } }
}

function waitForResolution<T>(pending: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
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
