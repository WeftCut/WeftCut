import { Sprite, Texture, type Application } from 'pixi.js'
import type { PageStage } from './stages'
import { pictureNow, type PictureIdentity } from '../../../shared/nativeViewer'
import type { Compositor } from '../Compositor'
import { UnbindingImageSource, unbindingRenderTexture } from '../unbindOnDestroy'
import { previewRenderFailures } from '../previewPresentation'

export interface CompositionSize { width: number, height: number }

function draw(ctx: OffscreenCanvasRenderingContext2D, bitmap: ImageBitmap, stage?: PageStage) {
  if (stage) stage.drawing = pictureNow()
  ctx.drawImage(bitmap, 0, 0)
  if (stage) stage.drawn = pictureNow()
}

function drawable(bitmap: ImageBitmap, stage?: PageStage) {
  const { width, height } = bitmap
  // Pixi may upload again after the selection has moved on, including
  // while a cold Pixi decoder is still filling the stage on hand-back.
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('Viewer canvas unavailable')
  ctx.globalCompositeOperation = 'copy'
  draw(ctx, bitmap, stage)
  const source = new UnbindingImageSource({ resource: canvas, width, height })
  if (stage) stage.updated = pictureNow()
  let texture: Texture | undefined
  try {
    texture = new Texture({ source })
    const sprite = new Sprite(texture)
    return {
      sprite, width, height,
      update(next: ImageBitmap, stage?: PageStage) {
        draw(ctx, next, stage)
        source.update()
        if (stage) stage.updated = pictureNow()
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

  function show(next: PictureIdentity, bitmap: ImageBitmap, composition: CompositionSize, stage?: PageStage) {
    if (picture?.id !== next.id) {
      if (image && 'update' in image && image.width === bitmap.width && image.height === bitmap.height) image.update(bitmap, stage)
      else {
        const replacement = drawable(bitmap, stage)
        discard()
        image = replacement
      }
      image.sprite.setSize(composition.width, composition.height)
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
