import { Sprite, Texture, type Application } from 'pixi.js'
import type { PictureIdentity } from '../../../shared/nativeViewer'
import type { Compositor } from '../Compositor'
import { UnbindingImageSource, unbindingRenderTexture } from '../unbindOnDestroy'
import { previewRenderFailures } from '../previewPresentation'

function drawable(bitmap: ImageBitmap) {
  const { width, height } = bitmap
  // Pixi may upload again after the selection has moved on, including
  // while a cold Pixi decoder is still filling the stage on hand-back.
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('Viewer canvas unavailable')
  ctx.globalCompositeOperation = 'copy'
  ctx.drawImage(bitmap, 0, 0)
  const source = new UnbindingImageSource({ resource: canvas, width, height })
  let texture: Texture | undefined
  try {
    texture = new Texture({ source })
    const sprite = new Sprite(texture)
    return {
      sprite, width, height,
      update(next: ImageBitmap) {
        ctx.drawImage(next, 0, 0)
        source.update()
      },
    }
  } catch (error) {
    if (texture) texture.destroy(true)
    else source.destroy()
    throw error
  }
}

export function createSurface(app: Application, compositor: Compositor, failed: () => void) {
  let image: ReturnType<typeof drawable> | { sprite: Sprite } | undefined
  let picture: PictureIdentity | null = null
  let pixiPosition: number | undefined

  function discard() {
    const old = image
    image = undefined
    picture = null
    old?.sprite.destroy(true)
  }

  function display(sprite: Sprite) {
    if (sprite.parent === app.stage) return
    app.stage.addChildAt(sprite, app.stage.getChildIndex(compositor.stage) + 1)
    compositor.stage.visible = false
    compositor.setSuspended(true)
  }

  function freeze() {
    const start = performance.now()
    const { width, height } = app.screen
    const target = unbindingRenderTexture({ width, height, resolution: app.renderer.resolution })
    let sprite: Sprite
    try {
      // Overlays stay live above the viewer. Only the scene being suspended belongs in the texture.
      app.renderer.render({ container: compositor.stage, target, clear: true, clearColor: [0, 0, 0, 0] })
      sprite = new Sprite(target)
    } catch (error) {
      target.destroy(true)
      throw error
    }
    const elapsed = performance.now() - start
    discard()
    image = { sprite }
    try { display(sprite) }
    catch (error) {
      discard()
      compositor.stage.visible = true
      compositor.setSuspended(false)
      throw error
    }
    return elapsed
  }

  function show(next: PictureIdentity, bitmap: ImageBitmap) {
    if (picture?.id !== next.id) {
      if (image && 'update' in image && image.width === bitmap.width && image.height === bitmap.height) image.update(bitmap)
      else {
        const replacement = drawable(bitmap)
        discard()
        image = replacement
      }
      picture = next
    }
    display(image!.sprite)
  }

  function release(exporting: boolean) {
    image?.sprite.removeFromParent()
    compositor.stage.visible = true
    compositor.setSuspended(exporting)
  }

  previewRenderFailures.set(app, failed)
  return {
    show, freeze, release,
    hasImage: () => !!image,
    picture: () => picture,
    positionUs: () => picture ? Number(picture.positionUs) : pixiPosition,
    // CompositionNode holds a populated scene until every incoming clip
    // is ready. Lend it the snapshot as that scene, even after a retarget.
    beforeVisual() {
      if (image && !image.sprite.parent) compositor.stage.addChild(image.sprite)
    },
    afterVisual(at: number) {
      if (image && !image.sprite.parent) discard()
      if (!image) pixiPosition = at
    },
    dispose() {
      previewRenderFailures.delete(app)
      discard()
    },
  }
}
