import type { Control, GiveBack, PresentationLimits, Tick, ViewRevision } from '../../../shared/nativeViewer'
import type { AppSettings } from '../../../shared/app-settings'

export interface Inputs {
  visible: boolean
  exporting: boolean
  root: boolean
  transform: boolean
  effect: boolean
  color: boolean
  crop: boolean
  path: boolean
  monitor: boolean
  settings: Pick<AppSettings, 'decode_engine' | 'playback_resolution'>
}

export function ineligible(s: Inputs, control: Control | undefined, holding: boolean, capture: boolean): GiveBack | 'preparing' | null {
  if (s.exporting) return 'export'
  if (!s.visible) return 'hidden'
  if (!s.root) return 'nested'
  if (capture) return 'capture'
  if (s.transform) return 'transform'
  if (s.effect) return 'effect'
  if (s.color) return 'color'
  if (s.crop) return 'crop'
  if (s.path) return 'path'
  if (s.monitor) return 'monitor'
  if (s.settings.playback_resolution !== 'full') return 'resolution'
  if (s.settings.decode_engine !== 'auto') return 'decode'
  if (control?.kind === 'clear') return control.reason ?? 'ended'
  // An edit can prepare a successor while the last serving picture is held.
  if (control?.kind === 'preparing' && !holding) return 'preparing'
  return null
}

export function createProgress() {
  let scope: ViewRevision | undefined
  let limits: PresentationLimits | undefined
  let firstMs = 0
  let blocked: GiveBack | null = null
  let waiting: number | undefined
  let advanced: number | undefined
  let lagging: number | undefined
  let last: string | undefined

  function reset() {
    waiting = advanced = lagging = last = undefined
  }

  function control(message: Control) {
    const next = message.kind === 'open' ? message : message.kind === 'preparing' ? message.scope : message.makeRoom
    if (message.kind === 'open') {
      limits = message.viewer?.limits
      firstMs = limits?.firstMs ?? 0
    } else if (message.kind === 'clear' && message.makeRoom) firstMs = message.makeRoom.firstMs
    if (next && (scope?.view !== next.view || scope.revision !== next.revision)) {
      scope = next
      blocked = null
      reset()
      return true
    }
    return false
  }

  function check(tick: Tick, now: number) {
    if (blocked || !limits) return blocked
    const { outcome, picture } = tick
    if (waiting !== undefined && now - waiting > firstMs) {
      blocked = 'first'
      return blocked
    }
    if (!picture || outcome === 'hold') {
      waiting ??= now
      return blocked
    }
    waiting = undefined
    if (!tick.playing) {
      advanced = lagging = undefined
      return null
    }
    if (picture.positionUs !== last) {
      advanced = now
      last = picture.positionUs
    }
    if (outcome === 'late' && Number(tick.tickUs) - Number(picture.positionUs) > limits.lagUs) {
      lagging ??= now
      if (now - lagging > limits.lagWindowMs) blocked = 'lag'
    } else lagging = undefined
    if (now - (advanced ??= now) > limits.stallMs) blocked = 'stall'
    return blocked
  }

  return {
    control, reset, check,
    expire() { blocked = 'first' },
    blocked: () => blocked,
    firstMs: () => firstMs,
  }
}
