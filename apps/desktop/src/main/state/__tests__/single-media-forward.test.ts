import { describe, it, expect, vi } from 'vitest'
import {
  resolveSingleMediaArgs, resolveWaveformKeyArg, singleMediaForwardArgs,
} from '../single-media-forward'
import type { MediaItem } from '../model'

const item = { id: 'm1', label: null, kind: 'Video', file_hash_blake3: 'h' } as never

describe('singleMediaForwardArgs', () => {
  const FX_KEY = 'fx:abc123.fx-0123456789abcdef'
  const FX_PATH = '/cache/waveforms/abc123.fx-0123456789abcdef.v4.peaks'
  const sources = () => ({
    pool: vi.fn(() => ({ m1: item })),
    resolveFxKey: vi.fn((): string | null => FX_PATH),
  })

  it('forwards a timeline filmstrip tile with the resolved item', () => {
    const s = sources()
    expect(singleMediaForwardArgs('get_filmstrip_tile', { mediaId: 'm1', lod: 3, index: 7 }, s))
      .toEqual({ item, lod: 3, index: 7 })
  })

  // Not a single-media channel: the gate leaves it to the later routes without
  // paying for a project snapshot.
  it('refuses a channel that takes no media item, without reading the pool', () => {
    const s = sources()
    expect(singleMediaForwardArgs('get_project', { mediaId: 'm1' }, s)).toBeNull()
    expect(s.pool).not.toHaveBeenCalled()
  })

  it('turns an fx key into a waveformPath on both peaks-file channels', () => {
    for (const channel of ['get_waveform_levels', 'get_waveform_tile']) {
      const s = sources()
      expect(singleMediaForwardArgs(channel, { mediaId: 'm1', level: 2, waveformKey: FX_KEY }, s))
        .toEqual({ item, level: 2, waveformPath: FX_PATH })
      expect(s.resolveFxKey).toHaveBeenCalledWith(FX_KEY)
    }
  })

  // Thumbnails, whole-file peaks and filmstrips read no peaks file by key.
  it('never consults the baker on the other single-media channels', () => {
    for (const channel of ['get_waveform_peaks', 'get_filmstrip_tile', 'get_media_thumbnail']) {
      const s = sources()
      const out = singleMediaForwardArgs(channel, { mediaId: 'm1', waveformKey: FX_KEY }, s)
      expect(out?.item).toBe(item)
      expect(out).not.toHaveProperty('waveformPath')
      expect(s.resolveFxKey).not.toHaveBeenCalled()
    }
  })

  it('raises not_ready on a peaks-file channel whose fx key the baker cannot resolve', () => {
    const s = { ...sources(), resolveFxKey: () => null }
    expect(() => singleMediaForwardArgs('get_waveform_tile', { mediaId: 'm1', waveformKey: FX_KEY }, s))
      .toThrow(/not_ready/)
  })

  it('throws a not-found error for a media id the pool does not hold', () => {
    expect(() => singleMediaForwardArgs('get_filmstrip_tile', { mediaId: 'gone' }, sources()))
      .toThrow(/media gone not found/)
  })
})

describe('resolveSingleMediaArgs', () => {
  it('replaces { mediaId } with the resolved { item }', () => {
    const pool = { m1: item }
    expect(resolveSingleMediaArgs({ mediaId: 'm1' }, pool)).toEqual({ item })
  })
  it('throws a not-found error when the id is absent', () => {
    expect(() => resolveSingleMediaArgs({ mediaId: 'gone' }, {})).toThrow(/media gone not found/)
  })
  it('passes through extra args for get_waveform_tile', () => {
    const pool = { m1: { id: 'm1' } as unknown as MediaItem }
    const out = resolveSingleMediaArgs(
      { mediaId: 'm1', level: 2, channel: 1, startPeak: 0, count: 2048 } as never,
      pool,
    )
    expect(out.item).toBe(pool.m1)
    expect(out).toMatchObject({ level: 2, channel: 1, startPeak: 0, count: 2048 })
  })
})

describe('resolveWaveformKeyArg', () => {
  const FX_KEY = 'fx:abc123.fx-0123456789abcdef'
  const FX_PATH = '/cache/waveforms/abc123.fx-0123456789abcdef.v4.peaks'

  it('turns an fx key into the explicit waveformPath and keeps the other args', () => {
    const resolve = vi.fn(() => FX_PATH)
    const out = resolveWaveformKeyArg(
      { mediaId: 'm1', level: 2, channel: 1, waveformKey: FX_KEY }, resolve,
    )
    expect(out).toEqual({ mediaId: 'm1', level: 2, channel: 1, waveformPath: FX_PATH })
    expect(resolve).toHaveBeenCalledWith(FX_KEY)
  })

  // A media-id key is the default; Rust then reads item.waveform_path, which is
  // the raw-conform waveform.
  it('drops a media-id key without consulting the baker', () => {
    const resolve = vi.fn(() => FX_PATH)
    const out = resolveWaveformKeyArg({ mediaId: 'm1', waveformKey: 'm1' }, resolve)
    expect(out).toEqual({ mediaId: 'm1' })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('passes args with no key through untouched', () => {
    expect(resolveWaveformKeyArg({ mediaId: 'm1', lod: 3 }, () => null)).toEqual({ mediaId: 'm1', lod: 3 })
  })

  // The renderer already drops to the media-id key on not_ready, so this is
  // what makes an evicted peaks sibling degrade to the raw waveform instead of
  // silently drawing it as if it were the processed one.
  it('raises not_ready when the baker cannot resolve the key', () => {
    expect(() => resolveWaveformKeyArg({ mediaId: 'm1', waveformKey: FX_KEY }, () => null))
      .toThrow(/not_ready/)
  })
})
