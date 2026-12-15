import { describe, expect, it, vi } from 'vitest'
import { RecordingShortcuts } from './systemShortcuts'

function setup() {
  const active = new Map<string, () => void>()
  const manager = new RecordingShortcuts({
    register(key, callback) {
      if (active.has(key)) return false
      active.set(key, callback)
      return true
    },
    unregister(key) { active.delete(key) },
  })
  return { active, manager }
}

describe('recording shortcut ownership', () => {
  it('never unregisters another owner and ignores callbacks after release', () => {
    const { active, manager } = setup()
    const other = vi.fn()
    active.set('F5', other)
    const stop = vi.fn()
    expect(manager.start({ stopScreenRecording: ['F5', 'F6'] }, false, stop)).toBe('F6')
    const late = active.get('F6')!
    late()
    expect(stop).toHaveBeenCalledOnce()
    manager.release()
    late()
    expect(stop).toHaveBeenCalledOnce()
    expect([...active.keys()]).toEqual(['F5'])
    const next = vi.fn()
    manager.start({ stopScreenRecording: ['F6'] }, false, next)
    late()
    expect(next).not.toHaveBeenCalled()
    active.get('F6')!()
    expect(next).toHaveBeenCalledOnce()
  })

  it('retains old keys on conflicts and disk failures, and relinquishes them after a successful commit', () => {
    const { active, manager } = setup()
    manager.start({ stopScreenRecording: ['F5'] }, false, vi.fn())
    active.set('F7', vi.fn())
    const save = vi.fn()
    expect(() => manager.change({ stopScreenRecording: ['F6', 'F7'] }, save)).toThrow()
    expect(save).not.toHaveBeenCalled()
    expect([...active.keys()]).toEqual(['F5', 'F7'])
    expect(() => manager.change({ stopScreenRecording: ['F6'] }, () => { throw Error('disk') })).toThrow()
    expect([...active.keys()]).toEqual(['F5', 'F7'])
    manager.change({ stopScreenRecording: ['F6'] }, save)
    expect(manager.confirmed()).toBe('F6')
    expect(active.has('F5')).toBe(false)
    manager.change({ stopScreenRecording: [] }, save)
    expect(manager.confirmed()).toBeNull()
    expect([...active.keys()]).toEqual(['F7'])
  })

  it('does not claim Wayland confirmed the requested accelerator', () => {
    const { active, manager } = setup()
    const stop = vi.fn()
    expect(manager.start({}, true, stop)).toBeNull()
    active.get('CommandOrControl+Alt+R')!()
    expect(stop).toHaveBeenCalledOnce()
    manager.release()
    expect(active.size).toBe(0)
  })
})
