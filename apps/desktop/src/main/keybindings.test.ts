import { describe, it, expect } from 'vitest'
import { createKeybindingsStore } from './keybindings'
import { errno, memAtomicFs as memFs } from './state/__tests__/fixtures/memAtomicIo'

const PATH = '/cfg/keybindings.json'
const DIR = '/cfg'

const store = (seed?: Record<string, string>) => {
  const { fs } = memFs(seed)
  return createKeybindingsStore({ fs, path: PATH, dir: DIR })
}

const storeWithFs = (seed?: Record<string, string>) => {
  const { fs, files } = memFs(seed)
  return { store: createKeybindingsStore({ fs, path: PATH, dir: DIR }), fs, files }
}

describe('keybindings store', () => {
  it('empty when no file yet', () => {
    expect(store().get()).toEqual({})
  })

  it('set round-trips', () => {
    const { store: s, fs } = storeWithFs()
    s.set('undo', ['F3'])
    // Read back via a fresh store instance sharing the same fs
    const s2 = createKeybindingsStore({ fs, path: PATH, dir: DIR })
    expect(s2.get()['undo']).toEqual(['F3'])
  })

  it('set overwrites existing action', () => {
    const s = store()
    s.set('undo', ['Mod+Z', 'F3'])
    s.set('undo', ['Mod+Z'])
    expect(s.get()['undo']).toEqual(['Mod+Z'])
  })

  it('empty keys means explicitly unbound (persists distinct from no entry)', () => {
    const s = store()
    s.set('undo', [])
    // Must be present as an empty array, not undefined
    const got = s.get()
    expect('undo' in got).toBe(true)
    expect(got['undo']).toEqual([])
  })

  it('reset_all clears everything', () => {
    const s = store()
    s.set('undo', ['F3'])
    s.set('save', ['Ctrl+Alt+S'])
    s.resetAll()
    expect(s.get()).toEqual({})
  })

  it('export and reimport round-trips (export → reset → import restores)', () => {
    const { fs } = memFs()
    const s = createKeybindingsStore({ fs, path: PATH, dir: DIR })
    const BACKUP = '/tmp/backup.json'
    s.set('undo', ['F3'])
    s.exportTo(BACKUP)
    s.resetAll()
    expect(s.get()).toEqual({})
    const restored = s.importFrom(BACKUP)
    expect(restored['undo']).toEqual(['F3'])
    // The store reflects the imported file, not just the return value.
    expect(s.get()['undo']).toEqual(['F3'])
  })

  it('import rejects invalid JSON without touching the current file', () => {
    const { fs } = memFs({ '/tmp/broken.json': '{ not json' })
    const s = createKeybindingsStore({ fs, path: PATH, dir: DIR })
    // Pre-existing override survives a failed import.
    s.set('undo', ['F3'])
    expect(() => s.importFrom('/tmp/broken.json')).toThrow()
    // Override must still be present after the failed import.
    expect(s.get()['undo']).toEqual(['F3'])
  })

  it('tolerates an empty file', () => {
    const { store: s } = storeWithFs({ [PATH]: '' })
    expect(s.get()).toEqual({})
    // And we can still write to it.
    s.set('undo', ['F3'])
    expect(Object.keys(s.get()).length).toBe(1)
  })

  it('saves and exports by handing the whole file to the fs atomic replace, never a temp of its own', () => {
    const DEST = '/tmp/export.json'
    const { fs, writes } = memFs()
    const s = createKeybindingsStore({ fs, path: PATH, dir: DIR })
    s.set('undo', ['F3'])
    s.exportTo(DEST)
    s.resetAll()
    s.importFrom(DEST)
    expect(new Set(writes)).toEqual(new Set([PATH, DEST]))
  })

  it('a save or export another process blocks leaves the previous file and no temp behind', () => {
    const DEST = '/tmp/export.json'
    const { fs, files, io } = memFs()
    const s = createKeybindingsStore({ fs, path: PATH, dir: DIR })
    s.set('undo', ['F3'])
    s.exportTo(DEST)
    const saved = files.get(PATH)
    const exported = files.get(DEST)
    io.fail('rename', errno('EPERM'))
    expect(() => s.resetAll()).toThrow('EPERM')
    expect(() => s.set('undo', ['F4'])).toThrow('EPERM')
    expect(() => s.exportTo(DEST)).toThrow('EPERM')
    expect(files.get(PATH)).toBe(saved)
    expect(files.get(DEST)).toBe(exported)
    expect([...files.keys()].sort()).toEqual([PATH, DEST].sort())
  })

  it('exportTo writes valid JSON at the dest path', () => {
    const DEST = '/tmp/export.json'
    const { store: s, files } = storeWithFs()
    s.set('undo', ['Mod+Z', 'F3'])
    s.exportTo(DEST)
    expect(files.has(DEST)).toBe(true)
    const parsed = JSON.parse(files.get(DEST)!) as { overrides?: Record<string, string[]> }
    expect(parsed.overrides?.['undo']).toEqual(['Mod+Z', 'F3'])
  })

  it('exportTo on empty store writes {"overrides":{}} template', () => {
    const DEST = '/tmp/export-empty.json'
    const { store: s, files } = storeWithFs()
    s.exportTo(DEST)
    const parsed = JSON.parse(files.get(DEST)!) as { overrides?: Record<string, string[]> }
    expect(parsed.overrides).toEqual({})
  })

  it('multiple actions persist independently', () => {
    const s = store()
    s.set('undo', ['Mod+Z'])
    s.set('redo', ['Mod+Shift+Z'])
    s.set('save', ['Mod+S'])
    const got = s.get()
    expect(got['undo']).toEqual(['Mod+Z'])
    expect(got['redo']).toEqual(['Mod+Shift+Z'])
    expect(got['save']).toEqual(['Mod+S'])
  })
})

describe('shortcut ownership', () => {
  it('allows reuse only between disjoint panel sets, including reset and import', () => {
    const s = store({ '/import': JSON.stringify({ overrides: { previewZoomIn: ['F3'], toggleLinkSelected: ['F3'] } }) })
    s.importFrom('/import')
    const original = s.get()
    for (const id of ['previewZoomOut', 'selectAll', 'editCrop', 'save', 'stopScreenRecording']) {
      expect(() => s.set(id, ['F3'])).toThrow(/conflicts/)
      expect(s.get()).toEqual(original)
    }
    s.set('previewZoomIn', ['Mod+A'])
    s.set('selectAll', [])
    s.set('selectAll', ['Mod+A'])
    expect(s.get().selectAll).toEqual(['Mod+A'])
  })

  it.each([
    { save: ['Mod+A'], selectAll: ['Mod+A'] },
    { toggleLinkSelected: ['Mod+Alt+R'], stopScreenRecording: ['Mod+Alt+R'] },
    { stopScreenRecording: ['R'] },
    { save: ['F3', 'F3'] },
    { save: ['Ctrl+S', 'Control+s'] },
    { save: ['Mod+Backquote'], toggleLog: ['Mod+`'] },
    { save: ['Mod+'] },
    { save: ['F3', 12] },
    { save: 'F3' },
    null,
    [],
  ])('rejects malformed or self-conflicting imports atomically, %j', overrides => {
    const s = store({ '/import': JSON.stringify({ overrides }) })
    s.set('undo', ['F3'])
    expect(() => s.importFrom('/import')).toThrow()
    expect(s.get()).toEqual({ undo: ['F3'] })
  })

  it('keeps existing custom chords ahead of newly introduced defaults on load', () => {
    const original = JSON.stringify({ overrides: { save: ['Mod+0'], oldCommand: ['F3'] } })
    const { store: s, files } = storeWithFs({ [PATH]: original })
    expect(s.get()).toMatchObject({ save: ['Mod+0'], zoomTimelineFit: [], oldCommand: ['F3'] })
    expect(files.get(PATH)).toBe(original)
    s.resetAll()
    expect(s.get()).toEqual({})
  })

  it('rejects edits of locked default actions and drops stale ones on load', () => {
    const s = store({
      [PATH]: JSON.stringify({ overrides: { describeSelected: ['F5'], openGroup: ['F6'], save: ['F4'] } }),
    })
    expect(s.get()).toEqual({ save: ['F4'] })
    expect(() => s.set('projectTrust', ['F8'])).toThrow(/not configurable/)
    expect(() => s.set('restoreMaximizedPanel', [])).toThrow(/not configurable/)
    expect(s.get()).toEqual({ save: ['F4'] })
  })

  it('replaces the whole configuration on import: the file wins over defaults it does not mention', () => {
    const { store: s, fs } = storeWithFs({
      '/import': JSON.stringify({ overrides: { save: ['Mod+0', 'Mod+A'], toggleLinkSelected: ['Mod+Alt+R'] } }),
    })
    s.set('undo', ['F3'])
    const imported = { save: ['Mod+0', 'Mod+A'], toggleLinkSelected: ['Mod+Alt+R'], zoomTimelineFit: [], selectAll: [], stopScreenRecording: [] }
    expect(s.importFrom('/import')).toEqual(imported)
    expect(createKeybindingsStore({ fs, path: PATH, dir: DIR }).get()).toEqual(imported)
    s.set('redo', ['F5'])
    expect(s.get()).toEqual({ ...imported, redo: ['F5'] })
  })

  it('drops only the imported keys a locked action holds', () => {
    const s = store({ '/import': JSON.stringify({ overrides: { save: ['Escape', 'F4'], markIn: ['Escape'], markOut: ['S'] } }) })
    expect(s.importFrom('/import')).toEqual({ save: ['F4'], markIn: [], markOut: ['S'] })
  })

  it('imports the rest of a file that also assigns locked actions, whatever they hold', () => {
    const { store: s, files } = storeWithFs({
      '/import': JSON.stringify({ overrides: { openGroup: ['F6'], describeSelected: ['Mod+S'], openMotifPicker: 'F5', save: ['F4'] } }),
    })
    expect(s.importFrom('/import')).toEqual({ save: ['F4'] })
    expect(s.get()).toEqual({ save: ['F4'] })
    expect(JSON.parse(files.get(PATH)!)).toEqual({ overrides: { save: ['F4'] } })
  })
})
