import { classKeyOf, parseClassKey } from '../../decode-capability'
import type { MediaVideoMetadata } from '../../state/model'
import type { Body } from '../wire'
import type { Spec } from '../worker'
import type { DocumentHost, FileFacts } from './contract'
import { metadata, version, type Projection } from './project'

type Clip = Body<'Planned'>['clips'][number]
type DecodePath = Clip['decodePath']
type Source = Pick<Clip, 'path' | 'version' | 'decodePath'>
const software = { lane: 'sw' } as const

function key({ path, version, decodePath }: Source) {
  return JSON.stringify([path, version, decodePath.lane, decodePath.lane === 'vaapi' ? decodePath.device : null])
}

/** Disconnect the wait even if a collaborator cannot interrupt its underlying operation. */
function wait<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    start().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class Preparation {
  private readonly proxies = new Map<string, FileFacts>()

  constructor(private readonly host: DocumentHost, private readonly failed: Set<string>) {}

  private async proxy(path: string, signal: AbortSignal) {
    const cached = this.proxies.get(path)
    if (cached) {
      const stat = await this.host.stat(path, signal)
      signal.throwIfAborted()
      if (stat && cached.file_size === stat.size && cached.file_mtime === stat.mtimeSecs) return cached
    }
    const facts = await this.host.probe(path, signal)
    signal.throwIfAborted()
    this.proxies.set(path, facts)
    return facts
  }

  private async decode(path: string, video: MediaVideoMetadata | null | undefined, signal: AbortSignal): Promise<DecodePath> {
    if (!video?.codec) return software
    const classKey = classKeyOf(video.codec, video.pix_fmt ?? null, video.width ?? 0, video.height ?? 0)
    if (!parseClassKey(classKey)) return software
    const { ok, lane, device } = await this.host.resolve({ path, classKey }, signal)
    if (!ok || !lane) return software
    if (lane === 'vaapi') return device ? { lane, device } : software
    return { lane }
  }

  async prepare({ sources, renderDivisor, ...document }: Projection, signal: AbortSignal) {
    const probes = new Map<string, Promise<FileFacts>>()
    const selected = new Map<string, Promise<DecodePath>>()
    const entries = await wait(signal, () => Promise.all(Object.entries(sources).map(async ([id, source]) => {
      signal.throwIfAborted()
      const { kind, path } = source
      let facts
      if (source.proxy) {
        const pending = probes.get(path) ?? this.proxy(path, signal)
        probes.set(path, pending)
        const file = await pending
        signal.throwIfAborted()
        facts = { version: version(file), metadata: metadata(file.metadata),
          ...(source.extent && { preview_extent: source.extent }) }
      } else facts = source.facts
      const item = { kind, ...facts }
      if (kind !== 'Video') return { id, path, item }
      const identity = JSON.stringify([path, facts.version])
      const pending = selected.get(identity) ?? this.decode(path, facts.metadata.video, signal)
      selected.set(identity, pending)
      const video = { path, version: facts.version, decodePath: await pending }
      return { id, path, item, video }
    })))
    signal.throwIfAborted()
    const assemble = (): Prepared => {
      const paths: Record<string, string> = {}
      const pool: Record<string, object> = {}
      const hardware = new Set<string>()
      for (const { id, path, item, video } of entries) {
        paths[id] = path
        if (!video) {
          pool[id] = item
          continue
        }
        const unsupported = video.decodePath.lane === 'd3d11va' && this.host.delivery !== 'shared-d3d11'
        const decodePath = unsupported || this.failed.has(key(video)) ? software : video.decodePath
        if (decodePath.lane !== 'sw') hardware.add(key(video))
        pool[id] = { ...item, decode_path: decodePath }
      }
      return {
        renderDivisor, project: { ...document, media_pool: pool } as unknown as Spec['project'], paths,
        retry: (source: Source) => {
          const id = key(source)
          if (!hardware.has(id)) return
          this.failed.add(id)
          return assemble()
        },
      }
    }
    return assemble()
  }
}

export type Prepared = {
  renderDivisor: number
  project: Spec['project']
  paths: Record<string, string>
  retry(source: Source): Prepared | undefined
}
