import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { composeMotifHtml } from '../../shared/motifs/catalog'
import { MotifBackups } from './backups'
import { declaredPackage } from './motifPackage'
import { copyProjectMotifs } from './projectCopy'

// The step of a copy that fails: copying the files into the staging folder,
// or moving that folder into place. The copy runs before it throws, so a
// staging folder is there to clean up.
const failing = vi.hoisted(() => ({ step: null as 'copy' | 'move' | null }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const staging = (p: unknown) => /[\\/]\.stage-[^\\/]*$/.test(String(p))
  const cpSync: typeof fs.cpSync = (source, target, options) => {
    fs.cpSync(source, target, options)
    if (failing.step === 'copy' && staging(target)) throw new Error('EIO: synthetic copy failure')
  }
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (failing.step === 'move' && staging(from)) throw new Error('EPERM: synthetic rename failure')
    fs.renameSync(from, to)
  }
  return { ...fs, cpSync, renameSync, default: { ...fs, cpSync, renameSync } }
})

const roots: string[] = []
function project(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wc-project-copy-'))
  roots.push(dir)
  return dir
}
function write(dir: string, rel: string, text: string): void {
  const file = path.join(dir, ...rel.split('/'))
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}
afterEach(() => { failing.step = null; for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('copyProjectMotifs', () => {
  it('copies the named folders whole and nothing else', () => {
    const from = project(), to = project()
    write(from, 'Motifs/title-card/index.html', '<p>title</p>')
    write(from, 'Motifs/title-card/assets/bg.svg', '<svg/>')
    write(from, 'Motifs/untracked/index.html', '<p>left over</p>')
    copyProjectMotifs(from, to, ['title-card'])
    expect(readFileSync(path.join(to, 'Motifs/title-card/index.html'), 'utf8')).toBe('<p>title</p>')
    expect(readFileSync(path.join(to, 'Motifs/title-card/assets/bg.svg'), 'utf8')).toBe('<svg/>')
    expect(existsSync(path.join(to, 'Motifs/untracked'))).toBe(false)
  })

  it('replaces a folder of the same id at the target rather than merging into it', () => {
    const from = project(), to = project()
    write(from, 'Motifs/title-card/index.html', '<p>new</p>')
    write(to, 'Motifs/title-card/index.html', '<p>old</p>')
    write(to, 'Motifs/title-card/stale.js', 'old()')
    copyProjectMotifs(from, to, ['title-card'])
    expect(readFileSync(path.join(to, 'Motifs/title-card/index.html'), 'utf8')).toBe('<p>new</p>')
    expect(existsSync(path.join(to, 'Motifs/title-card/stale.js'))).toBe(false)
  })

  it('skips a Motif missing in the original, which the copy then shows missing too', () => {
    const from = project(), to = project()
    copyProjectMotifs(from, to, ['gone'])
    expect(existsSync(path.join(to, 'Motifs/gone'))).toBe(false)
  })

  it('leaves the folders alone when saving over the same project', () => {
    const dir = project()
    write(dir, 'Motifs/title-card/index.html', '<p>title</p>')
    const folder = statSync(path.join(dir, 'Motifs/title-card')).ino
    copyProjectMotifs(dir, dir, ['title-card'])
    expect(readFileSync(path.join(dir, 'Motifs/title-card/index.html'), 'utf8')).toBe('<p>title</p>')
    // Not copied over itself: the folder is the one that was there.
    expect(statSync(path.join(dir, 'Motifs/title-card')).ino).toBe(folder)
  })
})

describe('copyProjectMotifs onto the same folder under another name', () => {
  it('leaves the folders alone when the target is a link to the original', () => {
    const dir = project()
    write(dir, 'Motifs/title-card/index.html', '<p>title</p>')
    const link = path.join(project(), 'Film')
    symlinkSync(dir, link, 'junction')
    const folder = statSync(path.join(dir, 'Motifs/title-card')).ino
    copyProjectMotifs(dir, link, ['title-card'])
    expect(readFileSync(path.join(dir, 'Motifs/title-card/index.html'), 'utf8')).toBe('<p>title</p>')
    // Not copied over itself: the folder is the one that was there.
    expect(statSync(path.join(dir, 'Motifs/title-card')).ino).toBe(folder)
  })
})

describe('a copy that fails', () => {
  it.each([
    ['copying the files', 'copy', /synthetic copy failure/],
    ['moving the copy into place', 'move', /synthetic rename failure/],
  ] as const)('keeps the folder the target held and leaves no staging behind, when %s fails', (_name, step, failure) => {
    const from = project(), to = project()
    write(from, 'Motifs/title-card/index.html', '<p>new</p>')
    write(to, 'Motifs/title-card/index.html', '<p>old</p>')
    failing.step = step
    expect(() => copyProjectMotifs(from, to, ['title-card'])).toThrow(failure)
    expect(readFileSync(path.join(to, 'Motifs/title-card/index.html'), 'utf8')).toBe('<p>old</p>')
    expect(readdirSync(path.join(to, 'Motifs'))).toEqual(['title-card'])
  })
})

describe('the Motif backups', () => {
  it('go with the folders, so undo in the copy can put a folder back', () => {
    const from = project(), to = project()
    write(from, 'Motifs/title-card/index.html', '<p>title</p>')
    const before = [{ path: 'index.html', bytes: Buffer.from(composeMotifHtml({ id: 'title-card', name: 'Before', version: 1, size: [64, 64], default_duration_s: 1, props_schema: {} },
      '<html><head></head><body><script>motif.define({frame(t){}})</script></body></html>')) }]
    const { revision } = declaredPackage(before, 'title-card')
    new MotifBackups(from).backup('title-card', before, revision)
    copyProjectMotifs(from, to, ['title-card'])
    new MotifBackups(to).restore('title-card', revision)
    expect(readFileSync(path.join(to, 'Motifs/title-card/index.html'))).toEqual(before[0]!.bytes)
  })
})
