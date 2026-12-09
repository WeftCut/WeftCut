// apps/desktop/src/main/state/__tests__/mcp.repoint.test.ts
// `update_layer_params { media_id }` points a VideoClip, ImageOverlay or Audio
// layer at another media item (ADR 0192 §2): its link partners playing the
// same item move with it, and an item the layer or a partner cannot play
// refuses (`MediaKindMismatch`, `SourceTooShort`) with nothing written. It is
// one recorded edit, which one undo takes back whole.
import { describe, it, expect } from 'vitest'
import { createActor } from '../actor'
import { seededGen } from '../ids'
import { blankProject, type Layer, type MediaItem } from '../model'
import { mediaItemTemplate } from '../mutations/media'
import { root } from './fixtures/project'

const S = 1_000_000
const ids = {
  video: '00000000-0000-7000-8000-0000000000b1',
  video2: '00000000-0000-7000-8000-0000000000b2',
  short: '00000000-0000-7000-8000-0000000000b3',
  mute: '00000000-0000-7000-8000-0000000000b4',
  image: '00000000-0000-7000-8000-0000000000b5',
  image2: '00000000-0000-7000-8000-0000000000b6',
  music: '00000000-0000-7000-8000-0000000000b7',
  music2: '00000000-0000-7000-8000-0000000000b8',
  music9: '00000000-0000-7000-8000-0000000000b9',
  vo: '00000000-0000-7000-8000-0000000000ba',
}

function media(id: string, kind: MediaItem['kind'], durationUs: number | null, withAudio = false): MediaItem {
  const m = mediaItemTemplate(id, kind, durationUs, withAudio)
  if (kind !== 'Audio') m.metadata.video = { width: 1920, height: 1080, fps_num: 30, fps_den: 1 }
  return { ...m, path_abs: `/home/u/Project/Media/${id}.bin` }
}

function world() {
  const idGen = seededGen()
  const p = blankProject(idGen, 'repoint')
  for (const m of [
    media(ids.video, 'Video', 10 * S, true), media(ids.video2, 'Video', 10 * S, true), media(ids.short, 'Video', 2 * S, true),
    media(ids.mute, 'Video', 10 * S), media(ids.image, 'Image', null), media(ids.image2, 'Image', null),
    media(ids.music, 'Audio', 10 * S), media(ids.music2, 'Audio', 10 * S), media(ids.music9, 'Audio', 9 * S), media(ids.vo, 'Audio', 10 * S),
  ]) p.media_pool[m.id] = m
  const actor = createActor({ initial: p, idGen, clock: () => '<TS>' })
  const call = (tool: string, args: Record<string, unknown>) => actor.mcpCall(tool, JSON.stringify(args))
  const ok = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
    const r = call(tool, args)
    if (!r.ok) throw new Error(`${tool} refused: ${r.error.message}`)
    return r.result.structuredContent as Record<string, unknown>
  }
  const refused = (tool: string, args: Record<string, unknown>) => {
    const r = call(tool, args)
    if (r.ok) throw new Error(`${tool} was not refused`)
    return r.error as { code: string; message: string; data: Record<string, unknown> }
  }
  const layers = () => Object.values(actor.snapshot().compositions).flatMap((c) => c.tracks.flatMap((t) => t.layers))
  const layer = (id: string): Layer => layers().find((l) => l.id === id)!
  const mediaOf = (id: string) => (layer(id).params as { media: string }).media
  const track = (at: number) => root(actor.snapshot()).tracks[at]!.id
  const place = (content: Record<string, unknown>, at = 0, end = 4 * S): string =>
    ((ok('add_layers', { layers: [{ track_id: track(at), t_start_us: 0, t_end_us: end, content }] }).layers as Array<{ layer_id: string }>)[0]!.layer_id)
  /** A video with its linked dialogue audio; answers both ids and the link. */
  const pair = (mediaId: string) => {
    const video = place({ kind: 'video', media_id: mediaId, src_in_us: 0, audio: 'linked' })
    const audio = layers().find((l) => l.params.kind === 'Audio' && (l.params as { media: string }).media === mediaId)!.id
    const link = Object.values(actor.snapshot().compositions).flatMap((c) => c.links).find((k) => k.members.includes(video))!.id
    return { video, audio, link }
  }
  return { actor, call, ok, refused, layer, mediaOf, place, pair, track }
}

describe('update_layer_params { media_id }', () => {
  it('repoints a video and the link partner playing the same item, leaves a partner on another item, and one undo takes both back', () => {
    const w = world()
    const { video, audio, link } = w.pair(ids.video)
    const vo = w.place({ kind: 'audio', media_id: ids.vo, src_in_us: 0 }, 1)
    w.ok('update_link', { link_id: link, add_layer_ids: [vo] })
    const history = w.actor.historyStatus().len
    const out = w.ok('update_layer_params', { layer_id: video, patch: { kind: 'VideoClip', media_id: ids.video2 } })
    expect(out).toMatchObject({ layer_id: video, params: { media_id: ids.video2 }, siblings: [{ layer_id: audio, media_id: ids.video2 }] })
    expect((out.siblings as unknown[]).length).toBe(1)
    expect([w.mediaOf(video), w.mediaOf(audio), w.mediaOf(vo)]).toEqual([ids.video2, ids.video2, ids.vo])
    expect(w.actor.historyStatus().len).toBe(history + 1)
    expect(w.actor.dispatch('undo', {}).ok).toBe(true)
    expect([w.mediaOf(video), w.mediaOf(audio), w.mediaOf(vo)]).toEqual([ids.video, ids.video, ids.vo])
  })

  it('keeps what the layer is: transform, effects and role stay', () => {
    const w = world()
    const music = w.place({ kind: 'audio', media_id: ids.music, src_in_us: 0, role: 'sfx' }, 1)
    const image = w.place({ kind: 'image', media_id: ids.image })
    w.ok('update_layer_params', { layer_id: image, patch: { kind: 'ImageOverlay', x: 100, opacity: 0.5 } })
    const kept = JSON.stringify({ ...w.layer(image).params, media: null })
    w.ok('update_layer_params', { layer_id: image, patch: { kind: 'ImageOverlay', media_id: ids.image2 } })
    w.ok('update_layer_params', { layer_id: music, patch: { kind: 'Audio', media_id: ids.video } })
    expect(w.mediaOf(image)).toBe(ids.image2)
    expect(JSON.stringify({ ...w.layer(image).params, media: null })).toBe(kept)
    expect(w.layer(music).params).toMatchObject({ media: ids.video, role: 'sfx' })
  })

  it('refuses an item the layer cannot play, naming the layer and the item, and writes nothing', () => {
    const w = world()
    const image = w.place({ kind: 'image', media_id: ids.image })
    const music = w.place({ kind: 'audio', media_id: ids.music, src_in_us: 0 }, 1)
    const history = w.actor.historyStatus().len
    for (const [layer, kind, item] of [[image, 'ImageOverlay', ids.video], [music, 'Audio', ids.mute]] as const) {
      const e = w.refused('update_layer_params', { layer_id: layer, patch: { kind, media_id: item } })
      expect(e).toMatchObject({ code: 'invalid_params', data: { error: 'MediaKindMismatch', layer_id: layer, layer_kind: kind, media_id: item, link_id: null } })
      expect(e.message).toContain(layer)
      expect(e.message).toContain(item)
    }
    expect(w.actor.historyStatus().len).toBe(history)
  })

  it('refuses the whole write when a partner that moves with it cannot play the item, naming the partner and the link', () => {
    const w = world()
    const { video, audio, link } = w.pair(ids.video)
    const e = w.refused('update_layer_params', { layer_id: video, patch: { kind: 'VideoClip', media_id: ids.mute } })
    expect(e.data).toMatchObject({ error: 'MediaKindMismatch', layer_id: audio, layer_kind: 'Audio', media_id: ids.mute, link_id: link })
    expect(e.message).toContain(`update_link { link_id: "${link}", remove_layer_ids: ["${audio}"] }`)
    expect([w.mediaOf(video), w.mediaOf(audio)]).toEqual([ids.video, ids.video])
  })

  it('refuses a locked partner rather than leaving it behind, and says how to repoint alone', () => {
    const w = world()
    const { video, audio, link } = w.pair(ids.video)
    w.ok('set_layer_flags', { layer_ids: [audio], locked: true })
    const e = w.refused('update_layer_params', { layer_id: video, patch: { kind: 'VideoClip', media_id: ids.video2 } })
    expect(e.data).toMatchObject({ error: 'LinkLockedMember', link, locked_layer: audio, touched: video })
    expect(e.message).toContain('update_link')
    expect(e.message).not.toContain('escape_link')
    expect(w.mediaOf(video)).toBe(ids.video)
  })

  it('refuses an item shorter than the source window instead of clamping it', () => {
    const w = world()
    const { video, audio } = w.pair(ids.video)
    const e = w.refused('update_layer_params', { layer_id: video, patch: { kind: 'VideoClip', media_id: ids.short } })
    expect(e.data).toMatchObject({ error: 'SourceTooShort', layer_id: video, media_id: ids.short, src_out_us: 4 * S, duration_us: 2 * S })
    expect([w.mediaOf(video), w.mediaOf(audio)]).toEqual([ids.video, ids.video])
    expect(w.layer(video).params).toMatchObject({ src_in_us: 0, src_out_us: 4 * S })
  })

  it('an audio window already past its old item needs only what the old item filled to fit', () => {
    const w = world()
    const music = w.place({ kind: 'audio', media_id: ids.music, src_in_us: 0 }, 1)
    // [8 s, 12 s) of a 10 s item: the last 2 s are silence.
    w.ok('update_layer_params', { layer_id: music, patch: { kind: 'Audio', src_in_us: 8 * S } })
    w.ok('update_layer_params', { layer_id: music, patch: { kind: 'Audio', media_id: ids.music2 } })
    expect(w.mediaOf(music)).toBe(ids.music2)
    // 9 s would cut the second the old item played from 9 s to 10 s.
    expect(w.refused('update_layer_params', { layer_id: music, patch: { kind: 'Audio', media_id: ids.music9 } }).data)
      .toMatchObject({ error: 'SourceTooShort', layer_id: music, media_id: ids.music9, duration_us: 9 * S })
  })

  it('refuses the item the layer already plays: a repoint that changes nothing', () => {
    const w = world()
    const image = w.place({ kind: 'image', media_id: ids.image })
    const e = w.refused('update_layer_params', { layer_id: image, patch: { kind: 'ImageOverlay', media_id: ids.image } })
    expect(e.message).toMatch(/already plays/)
  })
})
