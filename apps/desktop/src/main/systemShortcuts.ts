import type { GlobalShortcut } from 'electron'
import type { KeybindingsMap } from '../shared/keybindings'
import { ACTION_DEFS } from '../shared/shortcutDefs'
import { toElectronAccelerator } from '../shared/chords'

type Registry = Pick<GlobalShortcut, 'register' | 'unregister'>

/// Own only registrations obtained by this session. isRegistered also
/// reports keys held by another feature in this process.
export class RecordingShortcuts {
  private owned = new Set<string>()
  private stop?: () => void
  private requested: string[] = []
  private portal = false

  constructor(private readonly registry: Registry) {}

  private keys(overrides: KeybindingsMap): string[] {
    return (overrides.stopScreenRecording ?? ACTION_DEFS.stopScreenRecording.defaultKeys)
      .map(key => toElectronAccelerator(key, process.platform === 'darwin')).filter((key): key is string => key !== null)
  }

  private acquire(key: string): boolean {
    const session = this.stop
    try {
      return this.registry.register(key, () => {
        if (this.owned.has(key) && session === this.stop) session?.()
      })
    } catch { return false }
  }

  /// A Wayland portal may reject or change the requested chord after both
  /// register() and isRegistered() returned true.
  confirmed(): string | null {
    return this.portal ? null : this.owned.values().next().value ?? null
  }

  start(overrides: KeybindingsMap, portal: boolean, stop: () => void): string | null {
    this.stop = stop
    this.portal = portal
    this.requested = this.keys(overrides)
    for (const key of this.requested) if (this.acquire(key)) this.owned.add(key)
    return this.confirmed()
  }

  /// Acquire replacements before writing. A rejected registration or failed
  /// disk write leaves the recording's existing stop key intact.
  change(overrides: KeybindingsMap, write: () => void): void {
    if (!this.stop) return write()
    const keys = this.keys(overrides)
    if (keys.length === this.requested.length && keys.every((key, i) => this.requested[i] === key)) return write()
    const added = new Set<string>()
    try {
      for (const key of keys) {
        if (this.owned.has(key)) continue
        if (!this.acquire(key)) throw new Error(`System shortcut unavailable: ${key}`)
        added.add(key)
      }
      write()
    } catch (error) {
      for (const key of added) this.registry.unregister(key)
      throw error
    }
    for (const key of this.owned) if (!keys.includes(key)) this.registry.unregister(key)
    this.owned = new Set(keys)
    this.requested = keys
  }

  release(): void {
    this.stop = undefined
    for (const key of this.owned) this.registry.unregister(key)
    this.owned.clear()
    this.requested = []
  }
}
