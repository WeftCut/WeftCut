import { describe, it, expect } from 'vitest'
import { createExportSettingsStore } from './export-settings'
import { errno, memAtomicFs as memFs } from './state/__tests__/fixtures/memAtomicIo'

const WS = '/ws'
const FILE = '/ws/export.json'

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

  it('saves by handing the whole file to the fs atomic replace, never a temp of its own', () => {
    const { fs, files, writes } = memFs()
    createExportSettingsStore({ fs, join: (...p) => p.join('/') }).save(WS, { codec: 'h264' })
    expect(new Set(writes)).toEqual(new Set([FILE]))
    expect([...files.keys()]).toEqual([FILE])
    expect(JSON.parse(files.get(FILE)!)).toEqual({ codec: 'h264' })
  })

  it('a save another process blocks leaves the previous file and no temp behind', () => {
    const { fs, files, io } = memFs()
    const s = createExportSettingsStore({ fs, join: (...p) => p.join('/') })
    s.save(WS, { codec: 'h264' })
    const saved = files.get(FILE)
    io.fail('rename', errno('EPERM'))
    expect(() => s.save(WS, { codec: 'av1' })).toThrow('EPERM')
    expect(files.get(FILE)).toBe(saved)
    expect([...files.keys()]).toEqual([FILE])
  })

  it('returns null on an empty file', () => {
    expect(store({ [FILE]: '' }).load(WS)).toBeNull()
  })

  it('returns null on garbage JSON', () => {
    expect(store({ [FILE]: '{ not json' }).load(WS)).toBeNull()
  })
})
