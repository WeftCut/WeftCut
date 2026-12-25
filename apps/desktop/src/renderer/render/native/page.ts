import type { ClockBridge, Tick } from '../../../shared/nativeViewer'
import { previewRenderTargetId } from '../../state/compositionAnchorStore'
import { useProjectStore } from '../../state/projectStore'
import { snapFrameRound } from '../../frames'
import type { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import { createClock } from './clock'
import type { Compositor } from '../Compositor'
import type { createPresentation, stores } from './presentation'
import { createPageStages, type PageStages } from './stages'
import type { createViewer } from './viewer'

let viewer: ReturnType<typeof createViewer> | undefined
let stages: PageStages | undefined
let screen: ReturnType<typeof createPresentation> | undefined
let sources: typeof stores
let connected: Promise<void> | undefined
const clock = createClock(sample => window.__weftcutClock!.observe(sample))

async function connect(bridge: ClockBridge) {
  if (bridge.summary) {
    const { createViewer, receivePictures } = await import('./viewer')
    const presentation = await import('./presentation')
    sources = presentation.stores
    if (import.meta.env.VITE_WEFTCUT_E2E === '1' && bridge.preloadStages) stages = createPageStages()
    screen = presentation.createPresentation(bridge.yielded, bridge.availability!, stages)
    viewer = createViewer(bridge.summary, stages)
    receivePictures(viewer.arrive)
    if (bridge.text) {
      const { servePictures } = await import('./text')
      bridge.text(servePictures(bridge.answerText!))
    }
  }
  bridge.connect(message => {
    clock.control(message)
    screen?.control(message)
    viewer?.control(message, performance.now())
  })
}

let listener: ((tick: Tick) => void) | undefined
export function listen(receive: (tick: Tick) => void) {
  listener = receive
  return () => { listener = undefined }
}

export function current() { return viewer?.current() }

export function pictureStages() {
  return stages && { preload: window.__weftcutClock!.preloadStages!(), page: stages.snapshot() }
}

export function snapshot() { return screen?.snapshot() ?? null }

export function captureAt<T>(us: number, read: () => Promise<T>) {
  if (!screen) throw Error('No viewer')
  return screen.captureAt(us, read)
}

export function observe(audio: PreviewAudioEngine, visible: () => boolean, compositor?: Compositor) {
  connected ??= connect(window.__weftcutClock!)
  let detach: (() => void) | undefined
  let disposed = false
  if (compositor) void connected.then(() => {
    if (disposed || !screen) return
    const inputs = sources(visible, () => audio.presentationUs() === null)
    detach = screen.attach(compositor.app, compositor, inputs, () => audio.positionUs(), () => audio.isPlayRequested())
  })

  function request(playing: boolean) {
    if (clock.request(playing)) {
      viewer?.begin()
      if (!playing) compositor?.viewer?.refresh()
    }
  }
  request(audio.isPlayRequested())
  const state = audio.onStateChange(next => request(next.requestedPlaying))
  const seek = audio.onSeek(() => {
    clock.interrupt()
    viewer?.begin()
    compositor?.viewer?.refresh()
  })
  return {
    tick(tUs: number) {
      const nowMs = performance.now()
      if (!visible()) return
      const summary = useProjectStore.getState().summary
      const target = previewRenderTargetId()
      if (!summary || !target) return
      const comp = summary.compositions[target]
      if (!comp) return
      const rawUs = audio.presentationUs()
      const positionUs = rawUs === null ? snapFrameRound(tUs, comp.fps_num, comp.fps_den) : tUs
      const result = clock.tick({ target, positionUs, rawUs, nowMs, playing: audio.isPlaying() })
      if (!viewer) return
      if (result?.nested || target !== summary.root_id) {
        screen?.nested()
        return viewer.nested()
      }
      if (result?.changed) {
        if (result.epoch !== result.opening.firstEpoch) screen?.begin()
        viewer.begin({ ...result.opening, epoch: result.epoch })
      }
      const selected = result
        ? viewer.select(result.opening, result.epoch, result.playing, positionUs, nowMs, comp.fps_num, comp.fps_den)
        : viewer.waiting(positionUs)
      if (selected) {
        const t = viewer.current()!.tick
        screen?.present(t, selected, nowMs, comp)
        if (import.meta.env.VITE_WEFTCUT_E2E === '1') listener?.(t)
      }
      return selected
    },
    dispose() { disposed = true; detach?.(); seek(); state() },
  }
}
