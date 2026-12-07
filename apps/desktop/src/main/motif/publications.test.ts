// A proposal's record is replaced whole: a decision whose save fails leaves
// the record it replaces and nothing beside it. Renames are blocked at `node:fs`.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { composeMotifHtml, type Manifest } from '../../shared/motifs/catalog'
import { errno } from '../state/__tests__/fixtures/memAtomicIo'
import { newLineage } from './lineage'
import { normalize } from './motifPackage'
import { LibraryPublications } from './publications'
import { PROPOSALS_DIR, UserMotifStore } from './store'

const renames = vi.hoisted(() => ({ blocked: false }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (renames.blocked) throw errno('EPERM')
    fs.renameSync(from, to)
  }
  return { ...fs, renameSync, default: { ...fs, renameSync } }
})

const roots: string[] = []
function temp(): string { const dir = mkdtempSync(path.join(tmpdir(), 'motif-publications-')); roots.push(dir); return dir }
afterEach(() => {
  renames.blocked = false
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const manifest: Manifest = { id: 'x', name: 'Badge', version: 1, size: [64, 64], default_duration_s: 1, props_schema: {} }
const files = [{ path: 'index.html', bytes: Buffer.from(composeMotifHtml(manifest, '<html><head></head><body><script>motif.define({frame(){}})</script></body></html>')) }]

describe('a proposal record', () => {
  it('a decision another process blocks from saving keeps the pending record whole and leaves no temp beside it', () => {
    const library = path.join(temp(), 'library')
    const publications = new LibraryPublications(new UserMotifStore(library))
    const proposed = publications.propose({ project: temp(), motif_id: 'badge', uid: newLineage(),
      revision: normalize(files, 'motif', 'own').revision, files })
    const proposals = path.join(library, PROPOSALS_DIR)
    const record = path.join(proposals, `${proposed.proposal_id}.json`)
    const before = readFileSync(record, 'utf8')

    renames.blocked = true
    expect(() => publications.reject(proposed.proposal_id, 'bigger title')).toThrow('EPERM')
    renames.blocked = false

    expect(readFileSync(record, 'utf8')).toBe(before)
    expect(readdirSync(proposals).sort()).toEqual([proposed.proposal_id, `${proposed.proposal_id}.json`].sort())
    expect(publications.proposals().map(p => p.proposal_id)).toEqual([proposed.proposal_id])
  })
})
