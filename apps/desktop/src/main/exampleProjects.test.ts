// The example service over the real content queue, a scripted download, and
// an in-memory disk: what an open downloads, checks, writes, records
// and opens, in order.
import { describe, expect, it } from 'vitest'
import { ContentQueue } from './contentQueue'
import { createExampleProjects } from './exampleProjects'
import type { ContentItem } from '../shared/content-download'
import type { ExampleId, ExampleRecord, ExampleStatus } from '../shared/exampleProjects'
import { PackFailure } from '../shared/projectPack'

const PIN = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const DOCS = '/home/u/Documents'

const item = (id: ExampleId, file: string): ContentItem => ({
  id, kind: 'example-project', version: 'threads-v1', labelKey: id,
  license: { name: 'test', upstreamUrl: 'https://example.invalid' },
  platforms: { 'linux-x64': { url: `https://example.invalid/${file}`, sha256: PIN, bytes: 2, archive: 'none', entryPath: file, fields: {} } },
})
const CATALOG = [item('threads-finished', 'Threads.wcpk'), item('threads-materials', 'Threads-materials.wcpk')]
const packPath = (it: ContentItem) => `/data/downloads/${it.id}/${it.version}/${it.platforms['linux-x64']!.entryPath}`

function rig(opts: { records?: Partial<Record<ExampleId, ExampleRecord>>; files?: string[] } = {}) {
  const log: string[] = []
  /** Cached pack files by item id, with the digest their bytes have. */
  const cache = new Map<string, string>()
  /** Every file on disk by path; a folder exists while it holds one. */
  const files = new Set(opts.files ?? [])
  const records: Partial<Record<ExampleId, ExampleRecord>> = { ...opts.records }
  const pushes: ExampleStatus[][] = []
  const server = { digest: PIN, hold: false }
  const unpackGate = { hold: false, release: () => {} }
  let releaseDownload = () => {}
  let unpackCancel = () => {}

  const queue: ContentQueue = new ContentQueue({
    catalog: CATALOG,
    isInstalled: (it) => cache.has(it.id),
    totalBytesOf: () => 2,
    download: async (it, onProgress, signal) => {
      log.push(`download ${it.id}`)
      onProgress({ itemId: it.id, phase: 'download', receivedBytes: 1, totalBytes: 2 })
      if (server.hold) {
        await new Promise<void>((resolve) => {
          releaseDownload = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        if (signal.aborted) { log.push(`paused ${it.id}`); return { ok: false, cancelled: true } }
      }
      cache.set(it.id, server.digest)
      return { ok: true, entryPath: packPath(it) }
    },
    onChange: (snapshot) => examples.queueChanged(snapshot),
    onInstalled: () => {},
    onItemEvent: () => {},
    onPendingChanged: () => {},
    now: () => 0,
    tickMs: 0,
  })

  const occupied = (p: string) => [...files].some((f) => f === p || f.startsWith(`${p}/`))
  const examples = createExampleProjects({
    catalog: CATALOG,
    platform: 'linux-x64',
    queue,
    cachedPack: (it) => cache.has(it.id) ? packPath(it) : null,
    hashFile: async (p) => {
      log.push(`hash ${p}`)
      return cache.get(CATALOG.find((it) => packPath(it) === p)!.id)!
    },
    removeDownload: (it) => { log.push(`remove ${it.id}`); cache.delete(it.id) },
    unpack: async (archive, parent, { folder, beforeOpen }) => {
      const dir = `${parent}/${folder}`
      log.push(`unpack ${archive} → ${dir}`)
      if (occupied(dir)) throw new PackFailure({ refusal: 'FolderNotEmpty', folder: folder! })
      if (unpackGate.hold) {
        const cancelled = await new Promise<boolean>((resolve) => {
          unpackGate.release = () => resolve(false)
          unpackCancel = () => resolve(true)
        })
        if (cancelled) return { outcome: 'cancelled' }
      }
      files.add(`${dir}/project.wcpr`)
      files.add(`${dir}/Media/clip.mp4`)
      beforeOpen?.(dir)
      log.push(`open ${dir}`)
      return { outcome: 'done', dir }
    },
    cancelUnpack: () => { log.push('cancel unpack'); unpackCancel() },
    open: async (dir) => { log.push(`open ${dir}`) },
    records: () => records,
    setRecord: (id, record) => {
      log.push(`record ${id} ${record?.folder ?? null}`)
      if (record) records[id] = record
      else delete records[id]
    },
    isProject: (dir) => files.has(`${dir}/project.wcpr`),
    occupied: async (p) => occupied(p),
    defaultParent: async () => DOCS,
    join: (...parts) => parts.join('/'),
    changed: (statuses) => { pushes.push(statuses) },
    warn: () => {},
  })
  const statusOf = (id: ExampleId) => examples.status().find((s) => s.id === id)!
  return { examples, queue, log, cache, files, records, pushes, server, unpackGate, statusOf, release: () => releaseDownload() }
}

/** Resolves once `cond` holds; a liveness bound, never a measurement. */
async function until(cond: () => boolean): Promise<void> {
  for (let turn = 0; !cond(); turn++) {
    if (turn > 200) throw new Error('the condition never held')
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const downloads = (log: string[]) => log.filter((l) => l.startsWith('download'))

describe('the pack', () => {
  it('is downloaded once: a later open reuses the cached pack, checking it again first', async () => {
    const { examples, log } = rig()
    await expect(examples.open('threads-materials', true)).resolves.toEqual({ outcome: 'opened', dir: `${DOCS}/Threads materials` })
    await expect(examples.open('threads-materials', true)).resolves.toEqual({ outcome: 'opened', dir: `${DOCS}/Threads materials 2` })
    expect(downloads(log)).toEqual(['download threads-materials'])
    const pack = packPath(CATALOG[1]!)
    expect(log.filter((l) => l.startsWith('hash') || l.startsWith('unpack'))).toEqual([
      `hash ${pack}`, `unpack ${pack} → ${DOCS}/Threads materials`,
      `hash ${pack}`, `unpack ${pack} → ${DOCS}/Threads materials 2`,
    ])
  })

  it('that no longer matches its pin is discarded and downloaded again before anything is unpacked', async () => {
    const { examples, log, cache } = rig()
    await examples.open('threads-finished', true)
    cache.set('threads-finished', OTHER)
    log.length = 0
    await expect(examples.open('threads-finished', true)).resolves.toMatchObject({ outcome: 'opened' })
    const pack = packPath(CATALOG[0]!)
    expect(log.slice(0, 5)).toEqual([
      `hash ${pack}`, 'remove threads-finished', 'download threads-finished', `hash ${pack}`, `unpack ${pack} → ${DOCS}/Threads 2`,
    ])
  })

  it('that fails its check again after a fresh download unpacks and records nothing', async () => {
    const { examples, log, cache, server, records } = rig()
    await examples.open('threads-finished', true)
    log.length = 0
    cache.set('threads-finished', OTHER)
    server.digest = OTHER
    await expect(examples.open('threads-finished', true)).resolves.toEqual({ outcome: 'failed', reason: { kind: 'verify' } })
    expect(log.some((l) => /^(unpack|trust|record|open)/.test(l))).toBe(false)
    expect(cache.has('threads-finished'), 'the bad bytes are not kept as the cache').toBe(false)
    expect(records['threads-finished']?.folder).toBe(`${DOCS}/Threads`)
  })

  it('is removed on request, leaving every unpacked copy and its record alone', async () => {
    const { examples, files, statusOf } = rig()
    await examples.open('threads-finished', true)
    expect(statusOf('threads-finished').pack).toEqual({ state: 'cached' })
    const before = [...files]
    examples.removeDownload('threads-finished')
    expect(statusOf('threads-finished')).toMatchObject({ pack: { state: 'absent' }, folder: `${DOCS}/Threads` })
    expect([...files]).toEqual(before)
  })

  it('is not removed while it downloads', async () => {
    const { examples, server, queue } = rig()
    server.hold = true
    void examples.open('threads-finished', true)
    await until(() => queue.isPending('threads-finished'))
    expect(() => examples.removeDownload('threads-finished')).toThrow(/still running/)
    examples.cancel('threads-finished')
  })
})

describe('the folder', () => {
  it('is the first name nothing occupies: a folder holding anything, or a file, of any origin is taken', async () => {
    const { examples } = rig({ files: [`${DOCS}/Threads/notes.txt`, `${DOCS}/Threads 2`, `${DOCS}/Threads 4/project.wcpr`] })
    await expect(examples.open('threads-finished', false)).resolves.toEqual({ outcome: 'opened', dir: `${DOCS}/Threads 3` })
  })

  it('recorded for the finished film is opened again, with nothing downloaded or unpacked', async () => {
    const dir = `${DOCS}/Threads`
    const { examples, log } = rig({ records: { 'threads-finished': { version: 'threads-v1', folder: dir } }, files: [`${dir}/project.wcpr`] })
    await expect(examples.open('threads-finished', false)).resolves.toEqual({ outcome: 'opened', dir })
    expect(log).toEqual([`open ${dir}`])
  })

  it('recorded for the finished film of an older pack version is left, and the new version unpacks beside it', async () => {
    const dir = `${DOCS}/Threads`
    const { examples, statusOf } = rig({ records: { 'threads-finished': { version: 'threads-v0', folder: dir } }, files: [`${dir}/project.wcpr`] })
    expect(statusOf('threads-finished').folder).toBeNull()
    await expect(examples.open('threads-finished', false)).resolves.toEqual({ outcome: 'opened', dir: `${DOCS}/Threads 2` })
  })

  it('recorded for the materials is continued, whatever pack version made it', async () => {
    const dir = `${DOCS}/Threads materials`
    const record = { version: 'threads-v0', folder: dir, walkthrough: { step: 2, closed: false } }
    const { examples, log, statusOf } = rig({ records: { 'threads-materials': record }, files: [`${dir}/project.wcpr`] })
    expect(statusOf('threads-materials')).toMatchObject({ folder: dir, walkthrough: { step: 2, closed: false } })
    await expect(examples.open('threads-materials', false)).resolves.toEqual({ outcome: 'opened', dir })
    expect(log).toEqual([`open ${dir}`])
  })

  it('for fresh materials is a new copy: the old one is never written, and the walkthrough starts over', async () => {
    const old = `${DOCS}/Threads materials`
    const { examples, files, records, statusOf } = rig({
      records: { 'threads-materials': { version: 'threads-v1', folder: old, walkthrough: { step: 3, closed: false } } },
      files: [`${old}/project.wcpr`, `${old}/Media/edit.mp4`],
    })
    await expect(examples.open('threads-materials', true)).resolves.toEqual({ outcome: 'opened', dir: `${old} 2` })
    expect([...files].filter((f) => f.startsWith(`${old}/`))).toEqual([`${old}/project.wcpr`, `${old}/Media/edit.mp4`])
    expect(records['threads-materials']).toEqual({ version: 'threads-v1', folder: `${old} 2` })
    expect(statusOf('threads-materials').walkthrough).toBeNull()
  })

  it('recorded but without its project file counts as absent, and a fresh copy is unpacked', async () => {
    const old = `${DOCS}/Threads`
    const { examples, statusOf } = rig({
      records: { 'threads-finished': { version: 'threads-v1', folder: old } },
      files: [`${old}/Media/clip.mp4`],
    })
    expect(statusOf('threads-finished').folder).toBeNull()
    await expect(examples.open('threads-finished', false)).resolves.toEqual({ outcome: 'opened', dir: `${old} 2` })
  })
})

describe('the record', () => {
  it('is written for the copy of a verified pack before it opens', async () => {
    const { examples, log } = rig()
    await examples.open('threads-finished', false)
    const dir = `${DOCS}/Threads`
    expect(log.slice(-2)).toEqual([`record threads-finished ${dir}`, `open ${dir}`])
  })

  it('is the only thing an open writes besides the copy: the copy is never trusted', async () => {
    const { examples, log } = rig()
    await examples.open('threads-materials', true)
    const dir = `${DOCS}/Threads materials`
    // The trust question is the user's to answer, in the copy, as in any project.
    expect(log.filter((l) => !/^(download|hash) /.test(l))).toEqual([
      `unpack ${packPath(CATALOG[1]!)} → ${dir}`, `record threads-materials ${dir}`, `open ${dir}`,
    ])
  })

  it('is never written when the download fails', async () => {
    const { examples, log } = rigWithFailingDownload()
    await expect(examples.open('threads-finished', false)).resolves.toEqual({ outcome: 'failed', reason: { kind: 'download', message: 'offline' } })
    expect(log.some((l) => /^(trust|record|unpack|open)/.test(l))).toBe(false)
  })
})

describe('cancel', () => {
  it('during the download opens nothing and keeps the bytes for a resume', async () => {
    const { examples, log, server, queue, records } = rig()
    server.hold = true
    const opening = examples.open('threads-materials', true)
    await until(() => log.includes('download threads-materials'))
    examples.cancel('threads-materials')
    await expect(opening).resolves.toEqual({ outcome: 'cancelled' })
    await until(() => !queue.isPending('threads-materials'))
    expect(log).toContain('paused threads-materials')
    expect(log.some((l) => /^(unpack|trust|record|open)/.test(l))).toBe(false)
    expect(records['threads-materials']).toBeUndefined()
  })

  it('during the unpack stops that unpack', async () => {
    const { examples, log, unpackGate } = rig()
    unpackGate.hold = true
    const opening = examples.open('threads-finished', false)
    await until(() => log.some((l) => l.startsWith('unpack')))
    examples.cancel('threads-finished')
    await expect(opening).resolves.toEqual({ outcome: 'cancelled' })
    expect(log).toContain('cancel unpack')
    expect(log.some((l) => /^(trust|record|open)/.test(l))).toBe(false)
  })

  it('is implied for an older open still waiting when a newer one is asked: the last asked is what opens', async () => {
    const { examples, log, server, cache, release } = rig()
    cache.set('threads-materials', PIN)
    server.hold = true
    const finished = examples.open('threads-finished', false)
    await until(() => log.includes('download threads-finished'))
    await expect(examples.open('threads-materials', false)).resolves.toMatchObject({ outcome: 'opened' })
    release()
    await expect(finished).resolves.toEqual({ outcome: 'cancelled' })
    expect(log.filter((l) => l.startsWith('unpack')).length).toBe(1)
    expect(cache.has('threads-finished'), 'its download still lands in the cache').toBe(true)
  })
})

describe('the walkthrough', () => {
  it('keeps its place in the record across a restart, and a Continue keeps it', async () => {
    const { examples, records } = rig()
    await examples.open('threads-materials', false)
    examples.walkthrough('threads-materials', 3, true)
    const restarted = rig({ records, files: [`${DOCS}/Threads materials/project.wcpr`] })
    expect(restarted.statusOf('threads-materials').walkthrough).toEqual({ step: 3, closed: true })
    await restarted.examples.open('threads-materials', false)
    expect(restarted.records['threads-materials']?.walkthrough).toEqual({ step: 3, closed: true })
  })

  it('is stored for nothing when no copy is recorded, and refuses a state that is not one', () => {
    const { examples, records } = rig()
    examples.walkthrough('threads-materials', 1, false)
    expect(records).toEqual({})
    expect(() => examples.walkthrough('threads-materials', -1, false)).toThrow()
    expect(() => examples.walkthrough('other', 1, false)).toThrow(/Unknown example/)
  })
})

describe('the status push', () => {
  it('follows an example download to its end, the cached pack read last', async () => {
    const { examples, pushes } = rig()
    await examples.open('threads-finished', true)
    const states = pushes.map((p) => p.find((s) => s.id === 'threads-finished')!.pack.state)
    expect(states).toContain('downloading')
    expect(states.at(-1)).toBe('cached')
    expect(pushes.at(-1)!.find((s) => s.id === 'threads-finished')!.folder).toBe(`${DOCS}/Threads`)
  })
})

/** A rig whose every download fails, for the paths that must write nothing. */
function rigWithFailingDownload() {
  const log: string[] = []
  const queue = new ContentQueue({
    catalog: CATALOG, isInstalled: () => false, totalBytesOf: () => 2,
    download: async () => ({ ok: false, error: 'offline' }),
    onChange: () => {}, onInstalled: () => {}, onItemEvent: () => {}, onPendingChanged: () => {}, now: () => 0,
  })
  const examples = createExampleProjects({
    catalog: CATALOG, platform: 'linux-x64', queue,
    cachedPack: () => null, hashFile: async () => PIN, removeDownload: () => {},
    unpack: async () => { log.push('unpack'); return { outcome: 'cancelled' } },
    cancelUnpack: () => {}, open: async (d) => { log.push(`open ${d}`) },
    records: () => ({}),
    setRecord: (id) => { log.push(`record ${id}`) }, isProject: () => false, occupied: async () => false,
    defaultParent: async () => DOCS, join: (...p) => p.join('/'), changed: () => {}, warn: () => {},
  })
  return { examples, log }
}
