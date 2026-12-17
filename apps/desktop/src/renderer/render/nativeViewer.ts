import { Sprite, Texture, type Application } from 'pixi.js'
import type { NativeViewer } from '../../shared/nativeViewer'
import type { Compositor } from './Compositor'
import type { PreviewAudioEngine } from './audio/PreviewAudioEngine'

type Target = { project_id: string; root_id: string }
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

  function seek() {
    epoch++
    firstMiss = undefined
    blocked = false
    for (const picture of pending.splice(0)) picture.bitmap.close()
    if (sprite) {
      if (!sprite.destroyed) sprite.destroy({ texture: true, textureSource: true })
      sprite = undefined
      current?.bitmap.close()
      current = undefined
      compositor.stage.renderable = true
      compositor.setSuspended(false)
    }
  }

  function reset() {
    if (key) api.close(key)
    key = undefined
    project = undefined
    seek()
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
    if (data.end) { if (data.restart) reset(); else fallback(); return }
    if (!(data.bitmap instanceof ImageBitmap)) return
    if (data.epoch !== epoch) { data.bitmap.close(); return }
    firstMiss ??= performance.now()
    pending.push(data)
    if (pending.length > 2) pending.shift()!.bitmap.close()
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
      compositor.stage.renderable = false
      compositor.setSuspended(true)
    }
    current = picture
  }

  function tick(positionUs: number, intervalMs: number) {
    if (!audio.isPlaying() || blocked) return
    const next = target()
    if (project && (project.project_id !== next?.project_id || project.root_id !== next?.root_id)) reset()
    if (!next) return
    const audible = audio.presentationUs()
    if (audible === null) { reset(); return }
    if (!key) {
      project = next
      key = api.open(next.project_id, next.root_id)
    }
    while (pending.length && pending[0]!.positionUs < positionUs) pending.shift()!.bitmap.close()
    if (pending[0]?.positionUs === positionUs) present(pending.shift()!)
    // Allow a missed tick to hold the previous picture, but yield to Pixi
    // if the transfer cannot catch up, including before the first match.
    if (current?.positionUs === positionUs) firstMiss = undefined
    else if (current) firstMiss ??= performance.now()
    if ((current && current.positionUs > positionUs) || (firstMiss !== undefined && performance.now() - firstMiss > 250)) {
      fallback()
      return
    }
    api.observe(key, {
      epoch, observedUs: Math.round(performance.now() * 1000),
      audibleUs: Math.round(audible),
      leadUs: Math.round(Math.min(50, Math.max(1, intervalMs)) * 1000),
    })
  }

  return {
    tick(positionUs: number, intervalMs: number) {
      try { tick(positionUs, intervalMs) }
      catch (error) {
        console.warn('[native-video] Presentation failed', error)
        fallback()
      }
    },
    positionUs: () => current?.positionUs ?? null,
    projectChanged() { if (blocked) reset() },
    seek, reset, fallback,
    dispose() { window.removeEventListener('message', receive); reset() },
  }
}
