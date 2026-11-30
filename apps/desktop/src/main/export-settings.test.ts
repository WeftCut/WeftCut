import { describe, it, expect } from 'vitest'
import { createExportSettingsStore, type ExportSettingsFs } from './export-settings'

const WS = '/ws'
const FILE = '/ws/export.json'

function memFs(seed: Record<string, string> = {}) {
  const files = new Map(Object.entries(seed))
  // Every write and rename, in order.
  const ops: Array<['write', string] | ['rename', string, string]> = []
  const fs: ExportSettingsFs = {
    exists: (p) => files.has(p),
    readFile: (p) => { const v = files.get(p); if (v === undefined) throw new Error('ENOENT'); return v },
    writeFile: (p, t) => { ops.push(['write', p]); files.set(p, t) },
    rename: (a, b) => { ops.push(['rename', a, b]); const v = files.get(a); if (v === undefined) throw new Error('ENOENT'); files.set(b, v); files.delete(a) },
    mkdirp: () => {},
  }
  return { fs, files, ops }
}
const store = (seed?: Record<string, string>) =>
  createExportSettingsStore({ ...memFs(seed), join: (...p) => p.join('/') })

describe('export-settings store', () => {
  it('returns null when no file', () => {
    expect(store().load(WS)).toBeNull()
  })

  it('round-trips an opaque value via an independent reader instance', () => {
    const { fs } = memFs()
    const s = createExportSettingsStore({ fs, join: (...p) => p.join('/') })
    const value = { codec: 'av1', quality: 'high' }
    s.save(WS, value)
    const reader = createExportSettingsStore({ fs, join: (...p) => p.join('/') })
    expect(reader.load(WS)).toEqual(value)
  })

  it('atomic write: the file only ever appears whole, by a rename, and leaves no temp behind', () => {
    const { fs, files, ops } = memFs()
    createExportSettingsStore({ fs, join: (...p) => p.join('/') }).save(WS, { codec: 'h264' })
    expect(ops.filter(([op, path]) => op === 'write' && path === FILE)).toEqual([])
    const promote = ops.find((op) => op[0] === 'rename' && op[2] === FILE)
    expect(promote).toBeDefined()
    expect(ops).toContainEqual(['write', promote![1]])
    expect([...files.keys()]).toEqual([FILE])
    expect(JSON.parse(files.get(FILE)!)).toEqual({ codec: 'h264' })
  })

  it('returns null on an empty file', () => {
    expect(store({ [FILE]: '' }).load(WS)).toBeNull()
  })

  it('returns null on garbage JSON', () => {
    expect(store({ [FILE]: '{ not json' }).load(WS)).toBeNull()
  })
})
