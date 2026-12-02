import { describe, expect, it } from 'vitest'
import { mediaMimeForExt } from './mediaMime.js'
import { EXT_MIME } from '../shared/tuning.js'

describe('weftcut-media Content-Type', () => {
  it('names the real type for every image the renderer hands to ImageDecoder', () => {
    // ImageDecoder refuses application/octet-stream where createImageBitmap
    // would sniff the bytes; a generic type here froze every animated GIF to
    // its first frame. EXT_MIME is the renderer's set of those images.
    for (const [ext, mime] of Object.entries(EXT_MIME)) {
      expect(mediaMimeForExt(`.${ext}`), ext).toBe(mime)
      expect(mediaMimeForExt(`.${ext.toUpperCase()}`), ext.toUpperCase()).toBe(mime)
    }
  })

  it('tags containers binary and falls back to octet-stream for unknown ones', () => {
    expect(mediaMimeForExt('.mp4')).toBe('video/mp4')
    expect(mediaMimeForExt('.MOV')).toBe('video/quicktime')
    expect(mediaMimeForExt('.wav')).toBe('audio/wav')
    expect(mediaMimeForExt('.flac')).toBe('application/octet-stream')
    // Never a text type: that is what re-enables the main-thread text decode.
    for (const ext of ['', '.bin', '.ts', '.txt']) expect(mediaMimeForExt(ext), ext).not.toMatch(/^text\//)
  })
})
