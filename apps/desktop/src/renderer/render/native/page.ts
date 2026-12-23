import type { ClockBridge, Tick } from '../../../shared/nativeViewer'
import { previewRenderTargetId } from '../../state/compositionAnchorStore'
import { useProjectStore } from '../../state/projectStore'
import { snapFrameRound } from '../../frames'
import type { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import { createClock } from './clock'
import type { createViewer } from './viewer'

let viewer: ReturnType<typeof createViewer> | undefined
let connected: Promise<void> | undefined
const clock = createClock(sample => window.__weftcutClock!.observe(sample))

async function connect(bridge: ClockBridge) {
  if (bridge.summary) {
    const { createViewer, receivePictures } = await import('./viewer')
    viewer = createViewer(bridge.summary)
    receivePictures(viewer.arrive)
  }
  bridge.connect(message => {
    clock.control(message)
    viewer?.control(message, performance.now())
  })
}

let listener: ((tick: Tick) => void) | undefined
export function listen(receive: (tick: Tick) => void) {
  listener = receive
  return () => { listener = undefined }
}

export function current() { return viewer?.current() }

export function observe(audio: PreviewAudioEngine, visible: () => boolean) {
  connected ??= connect(window.__weftcutClock!)
  function request(playing: boolean) {
    if (clock.request(playing)) viewer?.begin()
  }
  request(audio.isPlayRequested())
  const state = audio.onStateChange(next => request(next.requestedPlaying))
  const seek = audio.onSeek(() => {
    clock.interrupt()
    viewer?.begin()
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
      if (target !== summary.root_id) return viewer.nested()
      if (!result) return viewer.waiting(positionUs)
      const { opening, epoch, changed, playing, nested } = result
      if (nested) return viewer.nested()
      if (changed) viewer.begin({ ...opening, epoch })
      const selected = viewer.select(opening, epoch, playing, positionUs, nowMs, comp.fps_num, comp.fps_den)
      if (import.meta.env.VITE_WEFTCUT_E2E === '1' && selected) listener?.(viewer.current()!.tick)
      return selected
    },
    dispose() { seek(); state() },
  }
}
