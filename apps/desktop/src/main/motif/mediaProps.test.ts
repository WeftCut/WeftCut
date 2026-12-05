import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveMotifMediaProps, servedMotifMedia, setMotifMediaSource } from './mediaProps'
import { SHIPPED_FFMPEG as FFMPEG, shippedFfmpegTitle } from '../testing/shippedFfmpeg'

const manifest = { props_schema: { photo: { type: 'media' as const, default: '' as const }, label: { type: 'string' as const, default: 'x' } } }

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motif-media-'))
  const png = path.join(dir, 'brain.png')
  // A 1×1 PNG.
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'))
  const pool: Record<string, { kind: 'Image' | 'Video' | 'Audio'; path_abs: string; file_hash_blake3: string }> = {
    img: { kind: 'Image', path_abs: png, file_hash_blake3: 'h1' },
    aud: { kind: 'Audio', path_abs: png, file_hash_blake3: 'h2' },
  }
  setMotifMediaSource(() => pool, path.join(dir, 'frames'))
  return { dir, pool }
}

describe('media props at capture', () => {
  it('become a URL on the Motif origin that serves the file, leaving other props alone', async () => {
    setup()
    const out = await resolveMotifMediaProps('clipping-sticker', manifest, { photo: 'img', label: 'img' })
    expect(out).toEqual({ photo: 'motif://clipping-sticker/.media/h1', label: 'img' })
    expect(servedMotifMedia('.media/h1')?.mime).toBe('image/png')
    expect(servedMotifMedia('index.html')).toBeNull()
  })

  it('resolve to "" for nothing, a missing item, or a non-picture', async () => {
    setup()
    for (const photo of ['', 'gone', 'aud']) expect((await resolveMotifMediaProps('m', manifest, { photo, label: '' })).photo).toBe('')
  })

  it.skipIf(FFMPEG === null)(shippedFfmpegTitle('take a video frame once, at full size, keyed by hash and time'), async () => {
    const ffmpeg = FFMPEG as string
    const { dir, pool } = setup()
    const vid = path.join(dir, 'clip.mp4')
    const [width, height] = [320, 180]
    const made = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=10:duration=1`, '-pix_fmt', 'yuv420p', vid])
    expect(made.status, String(made.stderr)).toBe(0)
    pool.vid = { kind: 'Video', path_abs: vid, file_hash_blake3: 'hv' }
    // The frame grab runs "ffmpeg" from PATH, where main puts the shipped
    // binary's directory at startup (src/main/index.ts).
    const outerPath = process.env.PATH
    process.env.PATH = `${path.dirname(ffmpeg)}${path.delimiter}${outerPath ?? ''}`
    const out = await resolveMotifMediaProps('m', manifest, { photo: 'vid@500000', label: '' })
      .finally(() => { process.env.PATH = outerPath })
    expect(out.photo).toBe(`motif://m/.media/${encodeURIComponent('hv@500000')}`)
    const served = servedMotifMedia('.media/hv@500000')!
    const png = fs.readFileSync(served.file)
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    // IHDR: width and height, big-endian, right after the signature and chunk header.
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height])
    // Once: with the clip gone, the same key still resolves to the frame already taken.
    fs.rmSync(vid)
    expect((await resolveMotifMediaProps('m', manifest, { photo: 'vid@500000', label: '' })).photo).toBe(out.photo)
    expect(servedMotifMedia('.media/hv@500000')!.file).toBe(served.file)
    expect(fs.readFileSync(served.file)).toEqual(png)
  })
})
