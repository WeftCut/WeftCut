import type { Application } from 'pixi.js'
import type { Control, GiveBack, Screen, Tick } from '../../../shared/nativeViewer'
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
import { createProgress, ineligible, type Inputs } from './ownership'
import type { Selection } from './selection'
import { createSurface } from './surface'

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

export function createPresentation() {
  const progress = createProgress()
  let state: Control = { kind: 'clear' }
  let tick: Tick | null = null
  const ticks = { exact: 0, late: 0, hold: 0, none: 0 }
  const giveBacks: Screen['giveBacks'] = {}
  let panel: ReturnType<typeof mount> | undefined

  function mount(app: Application, compositor: Compositor, inputs: ReturnType<typeof stores>, position: () => number) {
    let reason: Screen['reason'] = 'waiting'
    let failedId: string | undefined
    let disposed = false
    const surface = createSurface(app, compositor, () => {
      if (reason === null) drawFailed()
    })

    function giveBack(next: GiveBack, exporting: boolean) {
      const owned = reason === null
      reason = next
      if (!owned) return
      giveBacks[next] = (giveBacks[next] ?? 0) + 1
      console.info('[native-video] Pixi', next)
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

    function refresh() {
      const s = inputs.read()
      const unavailable = ineligible(s, state, reason === null, bridge.captureUs !== undefined)
      if (unavailable) {
        progress.reset()
        if (unavailable === 'preparing') reason = unavailable
        else giveBack(unavailable, s.exporting)
        return false
      }
      if (reason !== null) reason = progress.blocked() ?? (failedId && failedId === tick?.picture?.id ? 'draw' : 'waiting')
      return true
    }

    function present(t: Tick, selected: Selection<ImageBitmap>, now: number) {
      if (!refresh()) return
      const slow = progress.check(t, now)
      if (slow) return giveBack(slow, false)
      if (selected.outcome === 'hold') return
      if (selected.outcome === 'none') return giveBack('none', false)
      const { picture, bitmap } = selected.entry
      if (failedId === picture.id) return
      reason = null
      try { surface.show(picture, bitmap) }
      catch (error) {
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
          if (disposed || reason !== 'capture' || performance.now() - start >= progress.firstMs()) {
            throw Error('Preview capture unavailable')
          }
          compositor.setAnchorTime(us)
          compositor.compositeFrame(us)
          // Active video frames can be ready while the scene still waits
          // for a Motif. Never read the outgoing snapshot as the new scene.
          if (!surface.picture() && compositor.captureReady()) return await read()
          await new Promise(requestAnimationFrame)
        }
      } finally {
        bridge.captureUs = undefined
        if (!disposed) refresh()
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
      present, refresh, captureAt,
      snapshot(): Screen {
        return { owner: reason === null ? 'engine' : 'pixi', reason, tick,
          positionUs: surface.positionUs() ?? position(), picture: surface.picture(),
          ticks: { ...ticks }, giveBacks: { ...giveBacks },
          ownerCompositeCount: compositor.presentationSnapshot().ownerCompositeCount }
      },
      dispose() {
        disposed = true
        unsubscribe()
        delete compositor.viewer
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
    control(message: Control) {
      state = message
      if (message.kind === 'clear') tick = null
      progress.control(message)
      panel?.refresh()
    },
    begin: progress.reset,
    nested() { tick = null },
    present(t: Tick, selected: Selection<ImageBitmap>, now: number) {
      tick = t
      ticks[t.outcome]++
      panel?.present(t, selected, now)
    },
    snapshot: () => panel?.snapshot(),
    captureAt<T>(us: number, read: () => Promise<T>) {
      if (!panel) throw Error('No preview')
      return panel.captureAt(us, read)
    },
  }
}
