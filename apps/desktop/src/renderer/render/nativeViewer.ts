import { Sprite, Texture, type Application } from 'pixi.js'
import { snapFrameFloor } from '../frames'
import type { NativeDecodePaths, NativeViewer, ViewerStats } from '../../shared/nativeViewer'
import type { Compositor } from './Compositor'
import type { PreviewAudioEngine } from './audio/PreviewAudioEngine'

type Target = { project_id: string; root_id: string; endUs: number; fps_num: number; fps_den: number }
type Picture = { positionUs: number; bitmap: ImageBitmap }

export function createNativeStage(
  app: Application,
  compositor: Compositor,
  audio: PreviewAudioEngine,
  target: () => Target | null,
) {
  const bridge = (window as Window & { nativeVideoViewer?: NativeViewer }).nativeVideoViewer
  if (!bridge) return undefined
  const api = bridge
  let project: Target | undefined
  let key: string | undefined
  let epoch = 0
  let sprite: Sprite | undefined
  let current: Picture | undefined
  const pending: Picture[] = []
  let blocked = false
  let firstMiss: number | undefined
  let epochPresented = false
  let lastSample: { at: number; position: number; playing: boolean } | undefined
  let ready = false
  let exclusive = false
  let stats: ViewerStats | null = null
  let decodePaths: NativeDecodePaths | null = null
  let unsupportedReason: string | null = null

  function seek(keepPicture = false) {
    epoch++
    firstMiss = undefined
    epochPresented = false
    lastSample = undefined
    for (const picture of pending.splice(0)) picture.bitmap.close()
    if (!keepPicture && sprite) sprite.visible = false
  }

  function releaseStage() {
    if (sprite) {
      if (!sprite.destroyed) sprite.destroy({ texture: true, textureSource: true })
      sprite = undefined
      current?.bitmap.close()
      current = undefined
    }
    if (exclusive) {
      exclusive = false
      compositor.stage.renderable = true
      compositor.setSuspended(false)
    }
  }

  function reset() {
    if (key) api.close(key)
    key = undefined
    project = undefined
    blocked = false
    ready = false
    seek()
    releaseStage()
  }

  function fallback() {
    reset()
    blocked = true
  }

  function receive(event: MessageEvent) {
    if (event.source !== window || !event.data?.viewerKey) return
    const data = event.data
    if (data.viewerKey !== key) {
      if (data.bitmap instanceof ImageBitmap) data.bitmap.close()
      return
    }
    if (data.end) {
      if (typeof data.reason === 'string') unsupportedReason = data.reason
      fallback()
      return
    }
    if (data.yieldDecoder) {
      exclusive = true
      compositor.setSuspended(true)
      return
    }
    if (data.invalidate) { ready = false; seek(); return }
    if (data.ready) {
      ready = true
      decodePaths = data.decodePaths ?? null
      unsupportedReason = null
      lastSample = undefined
      return
    }
    if (data.stats) { stats = data.stats; return }
    if (!(data.bitmap instanceof ImageBitmap)) return
    if (data.epoch !== epoch) { data.bitmap.close(); return }
    pending.push(data)
    if (pending.length > 3) pending.shift()!.bitmap.close()
  }
  window.addEventListener('message', receive)

  function present(picture: Picture) {
    const texture = Texture.from(picture.bitmap, true)
    if (sprite) {
      const old = sprite.texture
      sprite.texture = texture
      old.destroy(true)
      current?.bitmap.close()
    } else {
      sprite = app.stage.addChild(new Sprite(texture))
      exclusive = true
      compositor.stage.renderable = false
      compositor.setSuspended(true)
    }
    sprite.visible = true
    current = picture
  }

  function tick(positionUs: number) {
    if (blocked) return
    const next = target()
    if (!next || positionUs < 0 || positionUs >= next.endUs) {
      if (key) reset()
      return
    }
    if (project && (project.project_id !== next.project_id || project.root_id !== next.root_id)) reset()
    if (!key) {
      project = next
      stats = null
      key = api.open(next.project_id, next.root_id)
    }
    if (!ready) return
    const raw = audio.presentationUs()
    if (raw === null) positionUs = snapFrameFloor(positionUs, next.fps_num, next.fps_den)
    const playing = audio.isPlaying() && raw !== null
    const now = performance.now()
    if (lastSample && lastSample.playing !== playing) {
      if (playing) seek(true)
      else seek()
    } else if (lastSample && !playing && lastSample.position !== positionUs) seek()
    if (!lastSample || (playing && now - lastSample.at >= 80)) {
      api.observe(key, {
        epoch, playing,
        audibleUs: playing ? Math.round(raw) : positionUs,
        leadUs: playing ? Math.round(2_000_000 * next.fps_den / next.fps_num) : 0,
      })
      lastSample = { at: now, position: positionUs, playing }
    }

    while (pending.length && pending[0]!.positionUs < positionUs) pending.shift()!.bitmap.close()
    if (pending[0]?.positionUs === positionUs) {
      present(pending.shift()!)
      epochPresented = true
    }
    if (epochPresented && sprite?.visible && current?.positionUs === positionUs) firstMiss = undefined
    else firstMiss ??= now
    if ((epochPresented && sprite?.visible && current && current.positionUs > positionUs)
      || (firstMiss !== undefined && now - firstMiss > (playing && epochPresented ? 250 : 15_000))) fallback()
  }

  return {
    tick(positionUs: number) {
      try { tick(positionUs) }
      catch (error) {
        console.warn('[native-video] Presentation failed', error)
        fallback()
      }
    },
    positionUs: () => sprite?.visible ? current?.positionUs ?? null : null,
    stats: () => stats,
    decodePaths: () => decodePaths,
    unsupportedReason: () => unsupportedReason,
    projectChanged() { if (blocked) reset() },
    seek, reset,
    dispose() { window.removeEventListener('message', receive); reset() },
  }
}
