// Shared texture transport for Motif's slot reader and the Viewer's
// per-picture bitmap handoff (docs/preview.md § The Standard engine).

import { sharedTexture } from 'electron'
import type { ColorSpace, SharedTextureImported, WebFrameMain } from 'electron'
import type { SlotTag } from '../../shared/frameCarrier/wire'

/** One producer texture: its NT handle in the addon's wire bytes, its size and
 * its byte order. */
export interface SlotTexture {
  handle: Buffer
  width: number
  height: number
  format: 'rgba' | 'bgra'
}

export function trackSharedOutput(close: () => void) {
  let workerOwns = true
  let imports = 0
  let closed = false
  const finish = () => {
    if (closed || workerOwns || imports) return
    closed = true
    close()
  }
  return {
    retain(onReleased: () => void) {
      imports++
      let released = false
      return () => {
        if (released) return
        released = true
        imports--
        try { onReleased() } finally { finish() }
      }
    },
    releaseWorker() {
      workerOwns = false
      finish()
    },
  }
}

/// The colour tag of every slot texture. The producers already wrote
/// working-space RGBA (the native NV12→RGBA shader for video, the Motif
/// renderer's own pixels), so the browser must treat the bytes as plain sRGB
/// and do no colour math of its own: this tag is what makes the preload's
/// `createImageBitmap` a byte copy. This constant and the native shader
/// constants together are the hardware lane's colour contract.
const SRGB_PASSTHROUGH: ColorSpace = {
  primaries: 'bt709',
  transfer: 'srgb',
  matrix: 'rgb',
  range: 'full',
}

/** Imports `texture` and sends it to `frame` tagged `tag`, resolving with the
 * import once the frame has received it. `onAllReleased` runs once when no
 * process references the texture any more; when the import itself fails it
 * runs before the rejection, since no reference was ever taken. A failed send
 * releases the import before it rejects. */
export async function importAndSend(
  frame: WebFrameMain,
  texture: SlotTexture,
  tag: SlotTag,
  onAllReleased: () => void,
): Promise<SharedTextureImported> {
  const { width, height } = texture
  let imported: SharedTextureImported
  try {
    imported = sharedTexture.importSharedTexture({
      textureInfo: {
        codedSize: { width, height },
        visibleRect: { x: 0, y: 0, width, height },
        pixelFormat: texture.format,
        colorSpace: SRGB_PASSTHROUGH,
        timestamp: 0,
        handle: { ntHandle: texture.handle },
      },
      allReferencesReleased: onAllReleased,
    })
  } catch (error) {
    onAllReleased()
    throw error
  }
  try {
    // The tag rides as the receiver's extra argument, so a texture is keyed by
    // its own tag whatever order textures and sessions arrive in. The send has
    // its own timeout (about a second) and can reject.
    await sharedTexture.sendSharedTexture({ frame, importedSharedTexture: imported }, tag)
  } catch (error) {
    try { imported.release() }
    catch (releaseError) { console.warn('[main] shared texture release failed', releaseError) }
    throw error
  }
  return imported
}

export async function sendSharedPicture(
  importTexture: typeof sharedTexture.importSharedTexture,
  sendTexture: typeof sharedTexture.sendSharedTexture,
  frame: WebFrameMain,
  texture: SlotTexture,
  tag: unknown,
  onAllReleased: () => void,
): Promise<void> {
  let released = false
  const allReleased = () => {
    if (released) return
    released = true
    onAllReleased()
  }
  const { width, height } = texture
  let imported: SharedTextureImported
  try {
    imported = importTexture({
      textureInfo: {
        codedSize: { width, height },
        visibleRect: { x: 0, y: 0, width, height },
        pixelFormat: texture.format,
        colorSpace: SRGB_PASSTHROUGH,
        timestamp: 0,
        handle: { ntHandle: texture.handle },
      },
      allReferencesReleased: allReleased,
    })
  } catch (error) {
    allReleased()
    throw error
  }
  try {
    await sendTexture({ frame, importedSharedTexture: imported }, tag)
  } finally {
    try { imported.release() }
    catch (error) { console.warn('[main] shared texture release failed', error) }
  }
}

// LANDMINE: importing an RGBA IOSurface as BGRA crashes Chromium's GPU process.
export function importIOSurface(importTexture: typeof sharedTexture.importSharedTexture, ioSurface: Buffer): typeof importTexture {
  return options => importTexture({
    ...options,
    textureInfo: { ...options.textureInfo, pixelFormat: 'rgba', handle: { ioSurface } },
  })
}
