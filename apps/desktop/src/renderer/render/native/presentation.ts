import type { Application } from 'pixi.js'
import { pictureNow } from '../../../shared/nativeViewer'
import type { Availability, ClockBridge, Control, GiveBack, PageCondition, Screen, SlowReason, Tick, ViewRevision } from '../../../shared/nativeViewer'
import { useAppSettingsStore } from '../../settings/appSettingsStore'
import { previewRenderTargetId, useCompositionAnchorStore } from '../../state/compositionAnchorStore'
import { useCropEditingStore } from '../../state/cropEditingStore'
import { usePathEditingStore } from '../../state/pathEditingStore'
import { useProjectStore } from '../../state/projectStore'
import type { Compositor } from '../Compositor'
import { hasColorOverrides, subscribeColorOverrides } from '../colorOverrides'
import { hasEffectOverrides, subscribeEffectOverrides } from '../effects/effectOverrides'
import { useExportPreviewSuspension } from '../exportPreviewSuspension'
import { hasTransformOverrides, subscribeTransformOverrides } from '../transformOverrides'
import { createProgress, pageCondition, type Inputs } from './ownership'
import type { Selection } from './selection'
import type { PageStages } from './stages'
import { createSurface, type CompositionSize } from './surface'

export interface PreviewBridge {
  refresh(): void
  beforeVisual(): void
  afterVisual(at: number): void
  picture(): Screen['picture']
  captureUs: number | undefined
  captureAt<T>(us: number, read: () => Promise<T>): Promise<T>
}

export function stores(visible: () => boolean, monitor: () => boolean) {
  return {
    read(): Inputs {
      return {
        visible: visible(), monitor: monitor(),
        exporting: useExportPreviewSuspension.getState().by !== null,
        root: previewRenderTargetId() === useProjectStore.getState().summary?.root_id,
        settings: useAppSettingsStore.getState().settings,
        transform: hasTransformOverrides(),
        effect: hasEffectOverrides(),
        color: hasColorOverrides(),
        crop: useCropEditingStore.getState().layerId !== null,
        path: usePathEditingStore.getState().layerId !== null,
      }
    },
    subscribe(refresh: () => void) {
      const stops = [
        useExportPreviewSuspension.subscribe(refresh), useCompositionAnchorStore.subscribe(refresh),
        useProjectStore.subscribe(refresh), useAppSettingsStore.subscribe(refresh),
        useCropEditingStore.subscribe(refresh), usePathEditingStore.subscribe(refresh),
        subscribeColorOverrides(refresh), subscribeEffectOverrides(refresh), subscribeTransformOverrides(refresh),
      ]
      return () => stops.forEach(stop => stop())
    },
  }
}

export function createPresentation(report: ClockBridge['yielded'], availability: (value: Availability) => void,
  stages?: PageStages) {
  const progress = createProgress()
  let state: Control | undefined = { kind: 'clear' }
  let tick: Tick | null = null
  const ticks = { exact: 0, late: 0, hold: 0, none: 0 }
  const giveBacks: Screen['giveBacks'] = {}
  const yieldGiveBacks: Screen['yieldGiveBacks'] = {}
  let unavailable = false
  let retiring = false
  let reports = 0
  let waits = 0
  let clearTimeouts = 0
  let yields = 0
  let taken = 0
  let snapshotMs: number | null = null
  let yieldToPictureMs: number | null = null
  let panel: ReturnType<typeof mount> | undefined

  function control(message: Control) {
    state = message
    if (message.kind === 'clear') tick = null
    const changed = progress.control(message)
    if (message.kind === 'clear' || (changed && !unavailable)) retiring = false
    panel?.control(changed)
  }

  function mount(app: Application, compositor: Compositor, inputs: ReturnType<typeof stores>, position: () => number,
    playing = () => false) {
    let pending: { scope: ViewRevision, start: number, deadline: number,
      timer: ReturnType<typeof setTimeout> } | undefined
    let clearTimer: ReturnType<typeof setTimeout> | undefined
    let reason: Screen['reason'] = 'waiting'
    const waitingForClear = () => retiring && reason === null
    let condition: PageCondition | null | undefined
    let failedId: string | undefined
    let disposed = false
    let submission: { submitted: Screen['picture'], renderFailures: number } | undefined
    const surface = createSurface(app, compositor, () => {
      if (import.meta.env.VITE_WEFTCUT_E2E === '1') submission!.renderFailures++
      if (reason === null && !retiring) drawFailed()
    })

    // The compositor owns the single submit observer. Sample the same render
    // without displacing it or counting a bind before the low-priority tick.
    const render = app.render
    if (import.meta.env.VITE_WEFTCUT_E2E === '1') {
      submission = { submitted: null, renderFailures: 0 }
      app.render = () => {
        const stage = reason === null ? stages?.pending(surface.picture()) : undefined
        if (stage) stage.rendering = pictureNow()
        render.call(app)
        if (stage) stage.rendered = pictureNow()
        submission!.submitted = reason === null ? surface.picture() : null
      }
    }

    function finish(outcome: GiveBack | 'taken') {
      if (!pending) return
      clearTimeout(pending.timer)
      if (outcome === 'taken') {
        taken++
        yieldToPictureMs = performance.now() - pending.start
      } else yieldGiveBacks[outcome] = (yieldGiveBacks[outcome] ?? 0) + 1
      console.info(`[native-video] yield outcome ${outcome} view=${pending.scope.view} revision=${pending.scope.revision}`)
      pending = undefined
    }

    function giveBack(next: GiveBack, exporting: boolean) {
      const owned = reason === null
      reason = next
      if (!owned) return
      giveBacks[next] = (giveBacks[next] ?? 0) + 1
      if (pending) finish(next)
      else console.info('[native-video] Pixi', next)
      try {
        surface.release(exporting)
        const at = position()
        compositor.setAnchorTime(at)
        compositor.compositeFrame(at)
      } catch (error) {
        console.error('[native-video] Pixi resume failed', error)
      }
    }

    function drawFailed() {
      failedId = tick?.picture?.id
      giveBack('draw', inputs.read().exporting)
    }

    function slow(reason: SlowReason) {
      const { view, revision } = progress.scope()
      giveBack(reason, inputs.read().exporting)
      reports++
      availability({ view, revision, reason })
    }

    function expire() {
      clearTimeout(clearTimer)
      progress.expire()
      slow('first')
    }

    function expireClear() {
      clearTimeouts++
      console.warn('[native-video] Park timed out. Pixi may fall back to software decoding.')
      control({ kind: 'clear', reason: 'parked' })
    }

    function makeRoom({ view, revision }: ViewRevision) {
      const scope = { view, revision }
      const start = performance.now()
      try {
        snapshotMs = surface.freeze()
        reason = null
        state = undefined
        progress.reset()
        // Clear removes the selection queue, so there may be no ticks until the retry serves.
        const deadline = start + progress.firstMs()
        pending = { scope, start, deadline, timer: setTimeout(expire, Math.ceil(deadline - performance.now())) }
        yields++
        yieldToPictureMs = null
        console.info(`[native-video] yielded view=${scope.view} revision=${scope.revision} snapshotMs=${snapshotMs}`)
        report?.(scope)
      } catch (error) {
        // A refresh must not retry a failed snapshot without another offer.
        state = { kind: 'clear', reason: 'denied' }
        console.error('[native-video] yield failed', error)
        giveBack('draw', false)
      }
    }

    function refresh() {
      if (disposed) return false
      const s = inputs.read()
      const mounting = condition === undefined
      condition = pageCondition(s, bridge.captureUs !== undefined)
      if (unavailable !== !!condition || (mounting && condition)) {
        unavailable = !!condition
        reports++
        availability(condition ?? 'available')
      }
      const clear = state?.kind === 'clear' ? state : undefined
      if (condition && !clear && !retiring) {
        retiring = true
        if (reason === null) {
          waits++
          const ms = progress.stallMs()
          if (ms !== undefined) clearTimer = setTimeout(expireClear, ms)
        }
      }
      if (waitingForClear()) {
        // Export releases its own suspension synchronously, even if the park is still draining.
        compositor.setSuspended(true)
        return false
      }
      if (condition || clear) {
        if (!condition && clear?.makeRoom && report && reason !== null && !progress.blocked() && !playing()) {
          makeRoom(clear.makeRoom)
          return false
        }
        progress.reset()
        giveBack(condition ?? clear?.reason ?? 'ended', s.exporting)
        return false
      }
      if (reason !== null && state?.kind === 'preparing') {
        reason = 'preparing'
        return false
      }
      if (reason !== null) reason = progress.blocked() ?? (failedId && failedId === tick?.picture?.id ? 'draw' : 'waiting')
      return !retiring && !progress.blocked()
    }

    function present(t: Tick, selected: Selection<ImageBitmap>, now: number, composition: CompositionSize) {
      if (!refresh()) return
      if (pending && now > pending.deadline) return expire()
      const blocked = progress.check(t, now)
      if (blocked) return slow(blocked)
      if (selected.outcome === 'hold') return
      if (selected.outcome === 'none') {
        if (!pending) giveBack('none', false)
        return
      }
      const { picture, bitmap } = selected.entry
      if (failedId === picture.id) return
      reason = null
      try {
        const stage = stages?.pending(picture)
        if (stage) stage.tick ??= performance.timeOrigin + now
        surface.show(picture, bitmap, composition, stage)
        finish('taken')
      } catch (error) {
        console.error('[native-video] draw failed', error)
        drawFailed()
      }
    }

    async function captureAt<T>(us: number, read: () => Promise<T>): Promise<T> {
      if (bridge.captureUs !== undefined) throw Error('Preview capture in progress')
      bridge.captureUs = us
      try {
        refresh()
        const start = performance.now()
        while (true) {
          if (disposed || condition !== 'capture' || performance.now() - start >= progress.firstMs()) {
            throw Error('Preview capture unavailable')
          }
          if (!waitingForClear()) {
            compositor.setAnchorTime(us)
            compositor.compositeFrame(us)
            // Active video frames can be ready while the scene still waits
            // for a Motif. Never read the outgoing snapshot as the new scene.
            if (!surface.hasImage() && compositor.captureReady()) return await read()
          }
          await new Promise(requestAnimationFrame)
        }
      } finally {
        bridge.captureUs = undefined
        refresh()
      }
    }

    const bridge = {
      captureUs: undefined as number | undefined,
      refresh, captureAt, ...surface,
    }
    compositor.viewer = bridge
    const unsubscribe = inputs.subscribe(refresh)
    refresh()
    return {
      present, captureAt,
      control(changed: boolean) {
        if (!retiring) clearTimeout(clearTimer)
        if (pending && changed && !waitingForClear()) giveBack('ended', inputs.read().exporting)
        refresh()
      },
      snapshot(): Screen {
        return { ...submission, owner: pending ? 'yielded' : reason === null ? 'engine' : 'pixi', reason, tick,
          waitingForClear: waitingForClear(), waits, clearTimeouts, reports,
          yields, taken, yieldGiveBacks: { ...yieldGiveBacks }, snapshotMs, yieldToPictureMs,
          positionUs: surface.positionUs() ?? position(), picture: surface.picture(),
          ticks: { ...ticks }, giveBacks: { ...giveBacks },
          ownerCompositeCount: compositor.presentationSnapshot().ownerCompositeCount }
      },
      dispose() {
        disposed = true
        clearTimeout(clearTimer)
        finish('ended')
        unsubscribe()
        delete compositor.viewer
        if (import.meta.env.VITE_WEFTCUT_E2E === '1') app.render = render
        surface.dispose()
        progress.reset()
      },
    }
  }

  return {
    attach(...args: Parameters<typeof mount>) {
      panel?.dispose()
      const current = panel = mount(...args)
      return () => {
        if (panel !== current) return
        current.dispose()
        panel = undefined
      }
    },
    control,
    begin: progress.reset,
    nested() { tick = null },
    present(t: Tick, selected: Selection<ImageBitmap>, now: number, composition: CompositionSize) {
      tick = t
      ticks[t.outcome]++
      panel?.present(t, selected, now, composition)
    },
    snapshot: () => panel?.snapshot(),
    captureAt<T>(us: number, read: () => Promise<T>) {
      if (!panel) throw Error('No preview')
      return panel.captureAt(us, read)
    },
  }
}
