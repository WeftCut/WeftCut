// Which operations read a package's bytes: an unchanged package is answered
// from its recorded revision (ADR 0164). The reads are observed at `node:fs`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { composeMotifHtml, type Manifest } from '../../shared/motifs/catalog'
import { listMotifsInner, motifRevision } from './authoring'
import { packageContentHash } from './contentHash'
import { readMotifDirectory } from './packageFiles'
import { PackageRevisions, STAMP_SETTLE_MS } from './packageRevisions'
import { MotifResolver } from './resolver'
import { ALL_TRUSTED } from './trust'
import { UserMotifStore } from './store'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const spied = vi.fn(fs.readFileSync)
  return { ...fs, readFileSync: spied, default: { ...fs, readFileSync: spied } }
})

const pathsRead = () => vi.mocked(readFileSync).mock.calls.map(call => String(call[0]))
const forgetReads = () => { vi.mocked(readFileSync).mockClear() }

/** A clock far enough ahead that files written by the test have settled. */
const settledClock = () => Date.now() + 2 * STAMP_SETTLE_MS

/** New bytes of the same length, with a modification time no earlier write had. */
function rewrite(file: string, bytes: Buffer): void {
  const earlier = statSync(file).mtimeMs / 1000 - 10
  writeFileSync(file, bytes)
  utimesSync(file, earlier, earlier)
}

const MODEL = Buffer.from([1, 2, 3, 4]), OTHER_MODEL = Buffer.from([4, 3, 2, 1])
const manifest = (id: string): Manifest =>
  ({ id, name: 'Scene', version: 1, size: [64, 64], default_duration_s: 1, fonts: [], props_schema: {} })
const page = (id: string) => composeMotifHtml(manifest(id), '<head></head><body><script>motif.define({setup(){}})</script></body>')

const roots: string[] = []
function temp(): string { const dir = mkdtempSync(path.join(tmpdir(), 'motif-reads-')); roots.push(dir); return dir }
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('an installed package with a model', () => {
  let root: string, model: string
  const install = (store: UserMotifStore) => {
    store.addVersion('scene', 1, [{ path: 'index.html', bytes: Buffer.from(page('scene')) }])
    mkdirSync(path.dirname(model))
    writeFileSync(model, MODEL)
  }
  const listed = (store: UserMotifStore) => listMotifsInner(store, []).find(e => e.id === 'scene')!.content_hash
  beforeEach(() => { root = temp(); model = path.join(root, 'scene', 'v1', 'assets', 'model.glb') })

  it('is listed again without its model being read, while its files are unchanged', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    install(store)
    const first = listed(store)
    expect(pathsRead(), 'the first listing hashes the model').toContain(model)

    forgetReads()
    expect(listed(store)).toBe(first)
    expect(pathsRead()).not.toContain(model)
  })

  it('answers its revision to a cover or a read without its model being read', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    install(store)
    const first = listed(store)

    forgetReads()
    expect(motifRevision(store, [], 'scene')).toBe(first)
    expect(pathsRead()).not.toContain(model)
  })

  it('is read again while its files changed too recently for their times to be trusted', () => {
    // Every stamp is taken at the moment of the install, however slow the runner.
    const installedAt = Date.now()
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', () => installedAt) })
    install(store)
    const first = listed(store)

    forgetReads()
    expect(listed(store)).toBe(first)
    expect(pathsRead()).toContain(model)
  })

  it('lists the revision of its new bytes after an edit in the store that keeps every size', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    install(store)
    const first = listed(store)

    rewrite(model, OTHER_MODEL)
    const second = listed(store)
    expect(second).not.toBe(first)
    expect(second).toBe(packageContentHash(readMotifDirectory(path.join(root, 'scene', 'v1'))))
  })

  it('lists another revision when a file is added to it or removed', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    install(store)
    const first = listed(store)

    writeFileSync(path.join(root, 'scene', 'v1', 'extra.js'), '')
    const withExtra = listed(store)
    expect(withExtra).not.toBe(first)
    rmSync(path.join(root, 'scene', 'v1', 'extra.js'))
    expect(listed(store)).toBe(first)
  })

  it('is pinned under the revision it lists, before and after an edit in the store', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    const resolver = new MotifResolver(store, [], ALL_TRUSTED)
    install(store)
    const first = listed(store) as string

    const pin = resolver.pin('scene--library', first)
    expect(resolver.readFile('scene--library', `.revisions/${first}/assets/model.glb`)).toEqual(MODEL)
    pin.release()

    rewrite(model, OTHER_MODEL)
    const second = listed(store) as string
    const repinned = resolver.pin('scene--library', second)
    expect(resolver.readFile('scene--library', `.revisions/${second}/assets/model.glb`)).toEqual(OTHER_MODEL)
    repinned.release()
  })

  it('keeps its recorded revision through the move to its version folder', () => {
    // A format 1 library kept the package at `<id>/`, recorded there.
    const flat = path.join(root, 'scene')
    mkdirSync(path.join(flat, 'assets'), { recursive: true })
    writeFileSync(path.join(flat, 'index.html'), page('scene'))
    writeFileSync(path.join(flat, 'assets', 'model.glb'), MODEL)
    writeFileSync(path.join(root, '.format'), '1')
    const revisions = new PackageRevisions(null, '', settledClock)
    const revision = packageContentHash(readMotifDirectory(flat))
    revisions.record(flat, revisions.stamp(flat), { revision })
    const store = new UserMotifStore(root, { revisions })
    store.upgrade()

    forgetReads()
    expect(listed(store)).toBe(revision)
    expect(pathsRead()).not.toContain(model)
  })

  it('is not pinned under a revision its bytes never had', () => {
    const store = new UserMotifStore(root, { revisions: new PackageRevisions(null, '', settledClock) })
    install(store)
    listed(store)
    expect(() => new MotifResolver(store, [], ALL_TRUSTED).pin('scene--library', 'f'.repeat(64))).toThrow(/revision changed/)
  })
})
