// The example projects (ADR 0204): fetch an example's pinned pack through the
// content queue, check it again before each use, unpack a copy under a free
// folder name, trust and record that copy, and open it; or open the copy
// recorded earlier. Owns the per-example status the renderer shows. Does not
// own the download (contentQueue.ts), the unpack (state/projectPack.ts), the
// trust record (motif/trust.ts) or the settings file (app-settings.ts): each
// is injected, so the rules here are unit-tested without Electron. The
// production binding is in src/main/index.ts.

import type { ContentItem, ContentPlatformKey, ContentQueueEntry, ContentQueueSnapshot } from '../shared/content-download'
import {
  EXAMPLE_IDS, isExampleId,
  type ExampleFailure, type ExampleId, type ExampleOpenResult, type ExamplePackState, type ExampleRecord, type ExampleStatus,
} from '../shared/exampleProjects'
import { parsePackRefusal, type PackOutcome } from '../shared/projectPack'
import type { UnpackOptions } from './state/projectPack'

/** Per example: the folder name a copy takes, and whether a copy unpacked
 *  from an earlier pack version still reopens. A materials copy is the
 *  user's work, so it does; a finished film is the release's, so a new
 *  version unpacks beside the old one. */
const EXAMPLES: Record<ExampleId, { folder: string; reopensOlderVersion: boolean }> = {
  'threads-finished': { folder: 'Threads', reopensOlderVersion: false },
  'threads-materials': { folder: 'Threads materials', reopensOlderVersion: true },
}

export interface ExampleProjectsDeps {
  /** The content catalog; it holds an `example-project` item per id. */
  catalog: readonly ContentItem[]
  platform: ContentPlatformKey | null
  queue: {
    ensure(ids: readonly string[], signal: AbortSignal): Promise<void>
    cancel(id: string): void
    entryOf(id: string): ContentQueueEntry | undefined
    isPending(id: string): boolean
  }
  /** The installed pack file of `item`; null when it is not installed. */
  cachedPack(item: ContentItem): string | null
  /** The file's SHA-256, lowercase hex. */
  hashFile(path: string): Promise<string>
  /** Deletes `item`'s install and any partial download of it. */
  removeDownload(item: ContentItem): void
  /** `ProjectPacker.unpack`: writes the folder, then opens it. */
  unpack(archive: string, parent: string, opts: UnpackOptions): Promise<PackOutcome<{ dir: string }>>
  /** `ProjectPacker.cancel`. */
  cancelUnpack(): void
  /** Opens a project folder as Open… does. */
  open(dir: string): Promise<void>
  /** `MotifTrust.trustFolder`. */
  trustFolder(dir: string): void
  records(): Partial<Record<ExampleId, ExampleRecord>>
  setRecord(id: ExampleId, record: ExampleRecord | null): void
  /** Whether `dir` holds a project file. */
  isProject(dir: string): boolean
  /** Whether something other than an empty folder is at `path`. */
  occupied(path: string): Promise<boolean>
  /** Where new projects go: the last parent chosen, else Documents. */
  defaultParent(): Promise<string>
  join(...parts: string[]): string
  changed(statuses: ExampleStatus[]): void
  warn(message: string, error: unknown): void
}

export interface ExampleProjects {
  status(): ExampleStatus[]
  open(id: unknown, fresh: boolean): Promise<ExampleOpenResult>
  cancel(id: unknown): void
  removeDownload(id: unknown): void
  walkthrough(id: unknown, step: unknown, closed: unknown): void
  /** Every content queue change; the status is pushed when it concerns an
   *  example. */
  queueChanged(snapshot: ContentQueueSnapshot): void
}

/** The cached pack failed its check twice: the bytes the server hands out
 *  are not the pinned ones. */
class VerifyFailure extends Error {}

type Phase = 'download' | 'verify' | 'unpack' | 'open'

interface Flight {
  controller: AbortController
  phase: Phase
  result: Promise<ExampleOpenResult>
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const failed = (reason: ExampleFailure): ExampleOpenResult => ({ outcome: 'failed', reason })
const CANCELLED: ExampleOpenResult = { outcome: 'cancelled' }

export function createExampleProjects(deps: ExampleProjectsDeps): ExampleProjects {
  const flights = new Map<ExampleId, Flight>()
  /** The newest open; an older one still waiting opens nothing, so the last
   *  click is the project that ends up open. */
  let newest = 0
  let queueHadExample = false

  function checkedId(id: unknown): ExampleId {
    if (!isExampleId(id)) throw new Error(`Unknown example project: ${String(id)}`)
    return id
  }

  function itemOf(id: ExampleId): ContentItem {
    const item = deps.catalog.find((i) => i.id === id)
    if (!item) throw new Error(`The content catalog has no pack for ${id}`)
    return item
  }

  const artifactOf = (item: ContentItem) => deps.platform ? item.platforms[deps.platform] : undefined

  /** The recorded copy, while it holds a project this example may reopen. */
  function reopenable(id: ExampleId): ExampleRecord | null {
    const record = deps.records()[id]
    if (!record || !deps.isProject(record.folder)) return null
    if (!EXAMPLES[id].reopensOlderVersion && record.version !== itemOf(id).version) return null
    return record
  }

  function packState(item: ContentItem): ExamplePackState {
    const entry = deps.queue.entryOf(item.id)
    if (entry?.state === 'queued') return { state: 'queued' }
    if (entry?.state === 'error') return { state: 'error', message: entry.error ?? 'Download failed' }
    if (entry) return { state: 'downloading', received: entry.receivedBytes, total: entry.totalBytes }
    return deps.cachedPack(item) ? { state: 'cached' } : { state: 'absent' }
  }

  function status(): ExampleStatus[] {
    return EXAMPLE_IDS.map((id) => {
      const item = itemOf(id)
      const record = reopenable(id)
      return {
        id,
        bytes: artifactOf(item)?.bytes ?? 0,
        pack: packState(item),
        folder: record?.folder ?? null,
        walkthrough: record?.walkthrough ?? null,
      }
    })
  }

  const publish = () => deps.changed(status())

  /** The cached pack's path once its bytes match the pin again, downloading
   *  it first when it is not cached. A cached file that no longer matches is
   *  deleted and downloaded once more. */
  async function verifiedPack(item: ContentItem, flight: Flight): Promise<string> {
    const pinned = artifactOf(item)?.sha256
    if (!pinned) throw new Error('This example is not available on this platform')
    for (let attempt = 0; ; attempt++) {
      flight.phase = 'download'
      await deps.queue.ensure([item.id], flight.controller.signal)
      const archive = deps.cachedPack(item)
      if (!archive) throw new Error('The download did not install')
      flight.phase = 'verify'
      if (await deps.hashFile(archive) === pinned) return archive
      deps.removeDownload(item)
      publish()
      if (attempt > 0) throw new VerifyFailure()
    }
  }

  /** The first of `base`, `base 2`, `base 3`, … that nothing non-empty
   *  holds in `parent`. */
  async function freeFolder(parent: string, base: string): Promise<string> {
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} ${n}`
      if (!(await deps.occupied(deps.join(parent, name)))) return name
    }
  }

  /** The written copy, before it opens: recorded, so the walkthrough finds it, and
   *  trusted, so no trust question meets it. A failure of either leaves the
   *  copy to open as any project does. */
  function adopt(id: ExampleId, item: ContentItem, dir: string): void {
    try { deps.setRecord(id, { version: item.version, folder: dir }) } catch (error) { deps.warn('[examples] the record could not be written', error) }
    try { deps.trustFolder(dir) } catch (error) { deps.warn('[examples] the copy could not be trusted', error) }
    publish()
  }

  async function run(id: ExampleId, fresh: boolean, flight: Flight, ticket: number): Promise<ExampleOpenResult> {
    const signal = flight.controller.signal
    const recorded = fresh ? null : reopenable(id)
    if (recorded) {
      if (ticket !== newest) return CANCELLED
      flight.phase = 'open'
      try { await deps.open(recorded.folder) } catch (error) { return failed({ kind: 'failed', message: message(error) }) }
      return { outcome: 'opened', dir: recorded.folder }
    }
    const item = itemOf(id)
    let archive: string
    try { archive = await verifiedPack(item, flight) } catch (error) {
      if (signal.aborted) return CANCELLED
      if (error instanceof VerifyFailure) return failed({ kind: 'verify' })
      return failed({ kind: 'download', message: message(error) })
    }
    if (signal.aborted || ticket !== newest) return CANCELLED
    try {
      const parent = await deps.defaultParent()
      const folder = await freeFolder(parent, EXAMPLES[id].folder)
      if (signal.aborted || ticket !== newest) return CANCELLED
      // Set just before the call: the packer claims its one run synchronously,
      // so a cancel in this phase stops this unpack and no other.
      flight.phase = 'unpack'
      const done = await deps.unpack(archive, parent, { folder, beforeOpen: (dir) => adopt(id, item, dir) })
      return done.outcome === 'done' ? { outcome: 'opened', dir: done.dir } : CANCELLED
    } catch (error) {
      const refusal = parsePackRefusal(error)
      return failed(refusal ? { kind: 'unpack', refusal } : { kind: 'failed', message: message(error) })
    }
  }

  return {
    status,

    open(rawId, fresh) {
      const id = checkedId(rawId)
      const running = flights.get(id)
      if (running) return running.result
      const ticket = ++newest
      const flight = { controller: new AbortController(), phase: 'download' } as Flight
      flight.result = run(id, fresh, flight, ticket).finally(() => {
        flights.delete(id)
        publish()
      })
      flights.set(id, flight)
      return flight.result
    },

    cancel(rawId) {
      const id = checkedId(rawId)
      const flight = flights.get(id)
      flight?.controller.abort()
      // In flight: paused, its bytes kept. Queued: dropped. Failed: dismissed.
      deps.queue.cancel(id)
      if (flight?.phase === 'unpack') deps.cancelUnpack()
    },

    removeDownload(rawId) {
      const id = checkedId(rawId)
      if (deps.queue.isPending(id)) throw new Error('The download is still running. Cancel it first.')
      const phase = flights.get(id)?.phase
      if (phase === 'verify' || phase === 'unpack') throw new Error('The example is being opened. Try again once it opens.')
      // A failed entry would otherwise outlive the files it describes.
      deps.queue.cancel(id)
      deps.removeDownload(itemOf(id))
      publish()
    },

    walkthrough(rawId, step, closed) {
      const id = checkedId(rawId)
      if (!Number.isInteger(step) || (step as number) < 0 || typeof closed !== 'boolean') throw new Error('Invalid walkthrough state')
      const record = deps.records()[id]
      if (!record) return
      deps.setRecord(id, { ...record, walkthrough: { step: step as number, closed } })
      publish()
    },

    queueChanged(snapshot) {
      const hasExample = snapshot.entries.some((e) => isExampleId(e.itemId))
      // The change that drops the last example entry is the one that says it
      // finished, failed or was cancelled.
      if (hasExample || queueHadExample) publish()
      queueHadExample = hasExample
    },
  }
}
