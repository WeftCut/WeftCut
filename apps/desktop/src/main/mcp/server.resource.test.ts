import { beforeAll, describe, it, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureSkillBundle } from './skillResources'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildMcpServer, handleCallTool, handleReadResource } from './server'
import { HOST_RESOURCE_DEFS, HOST_RESOURCE_TEMPLATES } from './hostResources'
import { mediaItemTemplate } from '../state/mutations/media'
import { recordDerivativeJob, resetDerivativeJobs } from '../state/derivative-jobs'
import { createActor } from '../state/actor'
import { uuidV7Gen } from '../state/ids'
import { blankProject, rootComposition } from '../state/model'
import { EFFECT_KINDS, effectParamDefault, effectParamSpecs } from '../../shared/effects/params'

// A still's thumbnail goes through Electron's image decoder. Unit jobs install
// no Electron binary, and loading `electron` without one downloads it
// synchronously, past the test timeout. Keyed by path: a still not listed here
// is one the decoder cannot read.
const stills = vi.hoisted(() => new Map<string, { width: number; height: number }>())
vi.mock('electron', () => {
  const image = (size: { width: number; height: number } | undefined, label: string) => ({
    isEmpty: () => !size,
    getSize: () => size ?? { width: 0, height: 0 },
    resize: ({ width }: { width: number }) => image(size && { width, height: Math.round(size.height * width / size.width) }, `${label} resized`),
    toJPEG: (quality: number) => Buffer.from(`${label} ${size?.width}x${size?.height} q${quality}`),
  })
  return { nativeImage: { createFromPath: (file: string) => image(stills.get(file), file) } }
})

function tsHostStub() {
  const idGen = uuidV7Gen()
  const actor = createActor({ initial: blankProject(idGen, 'res'), idGen, clock: () => '<TS>' })
  return { actor, motifTool: () => [] } as any
}
function fakeBackend(spy: (u: string, s?: string) => Promise<string>) {
  return { mcpReadResource: spy } as any
}
function contents(out: unknown) {
  return (out as { contents: Array<{ text: string; mimeType: string }> }).contents
}

describe('the served skill', () => {
  const noBackend = fakeBackend(async () => { throw new Error('no backend') })
  beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), 'weftcut-served-skill-'))
    mkdirSync(join(root, 'weftcut', 'craft'), { recursive: true })
    writeFileSync(join(root, 'weftcut', 'SKILL.md'), '---\nname: weftcut\ndescription: Drive it.\n---\n# Long form\n')
    writeFileSync(join(root, 'weftcut', 'craft', 'rules.md'), 'rules\n')
    configureSkillBundle(root)
  })
  it('reads with no host and no project open', async () => {
    expect(contents(await handleReadResource(noBackend, () => null, 'skill://weftcut/SKILL.md'))[0].text).toContain('# Long form')
    expect(contents(await handleReadResource(noBackend, () => tsHostStub(), 'skill://weftcut/craft/rules.md'))[0].text).toBe('rules\n')
  })
  it('read_project answers the same files, and only that view takes a path', async () => {
    const call = (args: Record<string, unknown>) => handleCallTool(noBackend, () => null, 'read_project', args) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>
    expect((await call({ view: 'skill' })).content[0]!.text).toContain('# Long form')
    expect((await call({ view: 'skill', path: 'craft/rules.md' })).content[0]!.text).toBe('rules\n')
    const stray = await call({ view: 'skill', path: '../SKILL.md' })
    expect(stray.isError).toBe(true)
    expect(stray.content[0]!.text).toContain('not a file of the weftcut skill')
    const ts = tsHostStub()
    ts.mcpCall = (n: string, a: string) => ts.actor.mcpCall(n, a)
    const other = await handleCallTool(noBackend, () => ts, 'read_project', { view: 'tracks', path: 'x' }) as { isError?: boolean; content: Array<{ text: string }> }
    expect(other.isError).toBe(true)
    expect(other.content[0]!.text).toContain('takes no path')
  })
})

describe('handleReadResource', () => {
  it('serves project://settings from the actor without calling the backend', async () => {
    const ts = tsHostStub()
    const spy = vi.fn(async () => '{"ok":true,"result":{"contents":[]}}')
    const out = await handleReadResource(fakeBackend(spy), () => ts, 'project://settings')
    expect(spy).not.toHaveBeenCalled()
    expect(contents(out)[0].mimeType).toBe('application/json')
    expect(JSON.parse(contents(out)[0].text).metadata).toEqual(ts.actor.snapshot().metadata)
  })
  it('serves project://history from the actor (no backend call)', async () => {
    const ts = tsHostStub()
    const out = await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, 'project://history')
    const body = JSON.parse(contents(out)[0].text)
    expect(Array.isArray(body.ops)).toBe(true)
  })
  it('forwards project://compiled to the backend with the injected project', async () => {
    const ts = tsHostStub()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[{"uri":"project://compiled","mimeType":"application/json","text":"{}"}]}}')
    await handleReadResource(fakeBackend(spy), () => ts, 'project://compiled')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('project://compiled')
    expect(JSON.parse(spy.mock.calls[0][1] as string).project.project_id).toBe(ts.actor.snapshot().project_id)
  })
  it('forwards a media://{id}/thumbnail read of an id the pool lacks with a null MediaItem', async () => {
    const ts = tsHostStub()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[]}}')
    await handleReadResource(fakeBackend(spy), () => ts, 'media://gone/thumbnail')
    const injected = JSON.parse(spy.mock.calls[0][1] as string)
    expect('media' in injected).toBe(true)
    expect(injected.media).toBeNull()
  })
  it('forwards a media://{id}/thumbnail read of a pooled video with its MediaItem from the pool', async () => {
    const ts = tsHostStub()
    const VID = '00000000-0000-0000-0000-0000000000ae'
    ts.actor.dispatch('add_media_item', { media: mediaItemTemplate(VID, 'Video', 4_000_000) })
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[]}}')
    await handleReadResource(fakeBackend(spy), () => ts, `media://${VID}/thumbnail`)
    expect(spy.mock.calls[0][0]).toBe(`media://${VID}/thumbnail`)
    expect(JSON.parse(spy.mock.calls[0][1] as string).media).toEqual(ts.actor.snapshot().media_pool[VID])
  })
  // media://{id}/description is the READ half of the description cache key, and
  // the tool is the write half (`server.flip.test.ts`). One provider fills both,
  // so the whole view has to reach both — a missing axis here does not fail, it
  // reports every source as undescribed, which reads as lost prose.
  it.each(['description', 'shot-description'])('forwards media://{id}/%s with the whole describe view', async (resource) => {
    const ts = tsHostStub()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[]}}')
    await handleReadResource(fakeBackend(spy), () => ts, `media://m1/${resource}`, () => ({
      config: { qwen3_vl: { kind: 'local' } },
      preferred: 'byo_endpoint',
      language: 'zh-CN',
      fps: 2.5,
      focus: 'shot-type',
    }))
    const injected = JSON.parse(spy.mock.calls[0][1] as string)
    expect(injected.vlm_config).toEqual({ qwen3_vl: { kind: 'local' } })
    expect(injected.language).toBe('zh-CN')
    expect(injected.describe_fps).toBe(2.5)
    expect(injected.describe_focus).toBe('shot-type')
    expect(injected.describe_preferred).toBe('byo_endpoint')
  })
  it('forwards composition://meter with no state injection', async () => {
    const ts = tsHostStub()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[]}}')
    await handleReadResource(fakeBackend(spy), () => ts, 'composition://meter')
    expect(spy.mock.calls[0][1]).toBe('{}')
  })
})

describe('resources/templates/list and resources/list', () => {
  const RUST_CATALOG = readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')
  async function connected() {
    const ts = tsHostStub()
    const backend = { mcpCatalog: async () => RUST_CATALOG, mcpReadResource: async () => '{"ok":true,"result":{"contents":[]}}' } as any
    const server = buildMcpServer(backend, { getTsHost: () => ts })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'resources-test', version: '0' })
    await Promise.all([server.connect(serverT), client.connect(clientT)])
    return client
  }

  it('advertises every parameterised family as an RFC 6570 template with a description', async () => {
    const client = await connected()
    const { resourceTemplates } = await client.listResourceTemplates()
    const templates = resourceTemplates.map((t) => t.uriTemplate).sort()
    expect(templates).toEqual(HOST_RESOURCE_TEMPLATES.map((t) => t.uriTemplate).sort())
    for (const want of ['project://layers/{id}', 'project://tracks{?composition}', 'project://composition{?composition}', 'media://{id}/frame/{src_us}', 'media://{id}/thumbnail']) expect(templates).toContain(want)
    for (const t of resourceTemplates) expect(typeof t.description, t.uriTemplate).toBe('string')
  })

  it('resources/list carries the TS-served views, the TS description winning over the Rust one for the same URI', async () => {
    const client = await connected()
    const { resources } = await client.listResources()
    const byUri = new Map(resources.map((r) => [r.uri, r]))
    for (const d of HOST_RESOURCE_DEFS) expect(byUri.get(d.uri)?.description, d.uri).toBe(d.description)
    expect(byUri.get('project://tracks')?.description).toContain('ENVELOPES')
    expect(resources.filter((r) => r.uri === 'project://tracks')).toHaveLength(1)
    for (const uri of ['project://links', 'project://transitions', 'project://settings', 'project://session']) expect(byUri.has(uri), uri).toBe(true)
  })
})

// Each pooled file is a resource of its own, so a client that offers resources
// at its prompt (an @-mention) lets the user name the media item itself rather
// than a path. What is attached is a short card, never the bytes.
describe('one media item as a resource', () => {
  const MID = '00000000-0000-0000-0000-0000000000aa'
  const RUST_CATALOG = readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')
  function pooled() {
    const ts = tsHostStub()
    ts.actor.dispatch('add_media_item', { media: { ...mediaItemTemplate(MID, 'Video', 4_000_000), label: 'Interview A', path_abs: '/proj/Media/interview.mp4', path_rel: 'Media/interview.mp4' } })
    return ts
  }
  async function connected(ts: ReturnType<typeof tsHostStub>) {
    const backend = { mcpCatalog: async () => RUST_CATALOG, mcpReadResource: async () => '{"ok":true,"result":{"contents":[]}}' } as any
    const server = buildMcpServer(backend, { getTsHost: () => ts })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'media-card-test', version: '0' })
    await Promise.all([server.connect(serverT), client.connect(clientT)])
    return client
  }

  it('media://{id} answers its card from the pool, naming the layers that use it', async () => {
    const ts = pooled()
    const track = rootComposition(ts.actor.snapshot()).tracks[0].id
    const added = ts.actor.dispatch('add_layer', { kind: 'video', track, media: MID, src_in_us: 0, src_out_us: 2_000_000, t_start_us: 0, t_end_us: 2_000_000 })
    expect(added.ok).toBe(true)
    const out = await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, `media://${MID}`)
    const card = JSON.parse(contents(out)[0].text)
    expect(card).toMatchObject({ media_id: MID, kind: 'Video', label: 'Interview A', path: '/proj/Media/interview.mp4', path_rel: 'Media/interview.mp4', duration_us: 4_000_000 })
    expect(card.used_by).toEqual([added.value])
    expect(card.resources).toContain(`media://${MID}/description`)
  })

  // Sim L4: /tmp filled, the waveform job died, and every read said "not
  // generated yet" for ten minutes. The card and the refusal say failed.
  it('a failed waveform job reads failed on the card, in project://media, and in the reader\'s refusal', async () => {
    const ts = tsHostStub()
    ts.actor.dispatch('add_media_item', { media: mediaItemTemplate(MID, 'Audio', 4_000_000, true) })
    recordDerivativeJob('media:job_started', { media_id: MID, kind: 'conform' })
    recordDerivativeJob('media:job_error', { media_id: MID, kind: 'waveform', error: 'Disk quota exceeded' })
    try {
      const card = JSON.parse(contents(await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, `media://${MID}`))[0].text)
      expect(card.derivatives).toEqual({ waveform: { failed: 'Disk quota exceeded' }, conform: 'running' })
      const pool = JSON.parse(contents(await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, 'project://media'))[0].text)
      expect(pool[MID].derivatives.waveform).toEqual({ failed: 'Disk quota exceeded' })
      // A row names its id as `import_media` and the card do.
      expect(pool[MID].media_id).toBe(MID)
      expect('id' in pool[MID]).toBe(false)
      const reader = fakeBackend(async () => JSON.stringify({ ok: false, error: { code: 'not_found', message: `waveform not generated yet for media ${MID} — the import's background jobs are still generating it; retry in a few seconds`, data: { error: 'DerivativeNotReady', media_id: MID, derivative: 'waveform' } } }))
      const refused = await handleReadResource(reader, () => ts, `media://${MID}/waveform`).then(() => null, (e: Error & { data?: unknown }) => e)
      expect(refused?.message).toContain('waveform failed for media')
      expect(refused?.data).toMatchObject({ error: 'DerivativeNotReady', derivative: 'waveform', state: 'failed', reason: 'Disk quota exceeded', retry_after_s: null })
    } finally { resetDerivativeJobs() }
  })

  it('media://{id} of an id the pool lacks is not found', async () => {
    await expect(handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => tsHostStub(), 'media://nope')).rejects.toThrow(/media nope not found/)
  })

  it('resources/list names each pooled file by its label', async () => {
    const client = await connected(pooled())
    const { resources } = await client.listResources()
    expect(resources.find((r) => r.uri === `media://${MID}`)).toMatchObject({ name: 'Interview A', mimeType: 'application/json' })
  })

  it('declares that the resource list changes', async () => {
    const client = await connected(pooled())
    expect(client.getServerCapabilities()?.resources).toMatchObject({ listChanged: true })
  })

  it('read_project view media with an id answers that item\'s card, named by media_id and label', async () => {
    const ts = pooled()
    const r = ts.actor.mcpCall('read_project', JSON.stringify({ view: 'media', id: MID }))
    if (!r.ok) throw new Error(r.error.message)
    const text = (r.result.content[0] as { text: string }).text
    expect(JSON.parse(text)).toMatchObject({ media_id: MID, label: 'Interview A' })
  })

  it('read_project view media with an id reads the same card media://{id} serves', async () => {
    const ts = pooled()
    const track = rootComposition(ts.actor.snapshot()).tracks[0].id
    expect(ts.actor.dispatch('add_layer', { kind: 'video', track, media: MID, src_in_us: 0, src_out_us: 2_000_000, t_start_us: 0, t_end_us: 2_000_000 }).ok).toBe(true)
    const r = ts.actor.mcpCall('read_project', JSON.stringify({ view: 'media', id: MID }))
    if (!r.ok) throw new Error(r.error.message)
    const view = JSON.parse((r.result.content[0] as { text: string }).text)
    const card = JSON.parse(contents(await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, `media://${MID}`))[0].text)
    expect(view).toEqual(card)
  })
})

describe('read_project picture views answer an image block from the media reader', () => {
  const MID = '00000000-0000-0000-0000-0000000000aa'
  function host() {
    const ts = tsHostStub()
    ts.actor.dispatch('add_media_item', { media: mediaItemTemplate(MID, 'Video', 4_000_000) })
    ts.mcpCall = (n: string, a: string) => ts.actor.mcpCall(n, a)
    return ts
  }
  it('media_thumbnail reads media://{id}/thumbnail and returns the blob as an image', async () => {
    const ts = host()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[{"uri":"media://x/thumbnail","mimeType":"image/jpeg","blob":"/9j/AAAA"}]}}')
    const out = await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_thumbnail', id: MID }) as { content: Array<Record<string, unknown>> }
    expect(spy.mock.calls[0][0]).toBe(`media://${MID}/thumbnail`)
    expect(out.content[0]).toEqual({ type: 'image', data: '/9j/AAAA', mimeType: 'image/jpeg' })
  })
  it('a still\'s thumbnail is its frame 0: stills have no thumbnail job', async () => {
    const ts = tsHostStub()
    const IMG = '00000000-0000-0000-0000-0000000000bb'
    ts.actor.dispatch('add_media_item', { media: { ...mediaItemTemplate(IMG, 'Image', 0), kind: 'Image' } })
    ts.mcpCall = (n: string, a: string) => ts.actor.mcpCall(n, a)
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[{"uri":"u","mimeType":"image/jpeg","blob":"SU1H"}]}}')
    const out = await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_thumbnail', id: IMG }) as { content: Array<Record<string, unknown>> }
    expect(spy.mock.calls[0][0]).toBe(`media://${IMG}/frame/0`)
    expect(out.content[0]).toEqual({ type: 'image', data: 'SU1H', mimeType: 'image/jpeg' })
  })
  it('a still the image decoder reads is its own thumbnail, at most 640 px wide', async () => {
    const ts = tsHostStub()
    const [WIDE, SMALL] = ['00000000-0000-0000-0000-0000000000bc', '00000000-0000-0000-0000-0000000000bd']
    for (const [id, path, size] of [[WIDE, '/stills/wide.png', { width: 1920, height: 1080 }], [SMALL, '/stills/small.png', { width: 320, height: 240 }]] as const) {
      ts.actor.dispatch('add_media_item', { media: { ...mediaItemTemplate(id, 'Image', 0), kind: 'Image', path_abs: path } })
      stills.set(path, size)
    }
    ts.mcpCall = (n: string, a: string) => ts.actor.mcpCall(n, a)
    const spy = vi.fn(async (_u: string, _s?: string) => { throw new Error('a decoded still reads no frame') })
    const jpeg = async (id: string) => {
      const out = await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_thumbnail', id }) as { content: Array<{ data: string; mimeType: string }> }
      expect(out.content[0]!.mimeType).toBe('image/jpeg')
      return Buffer.from(out.content[0]!.data, 'base64').toString()
    }
    expect(await jpeg(WIDE)).toBe('/stills/wide.png resized 640x360 q85')
    expect(await jpeg(SMALL)).toBe('/stills/small.png 320x240 q85')
    expect(spy).not.toHaveBeenCalled()
  })
  it('media_frame needs src_us and reads media://{id}/frame/{src_us}', async () => {
    const ts = host()
    const spy = vi.fn(async (_u: string, _s?: string) => '{"ok":true,"result":{"contents":[{"uri":"u","mimeType":"image/jpeg","blob":"QUJD"}]}}')
    await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_frame', id: MID, src_us: 1_500_000 })
    expect(spy.mock.calls[0][0]).toBe(`media://${MID}/frame/1500000`)
    const refused = await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_frame', id: MID }) as { isError?: boolean; content: Array<{ text: string }> }
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain('src_us')
    const noId = await handleCallTool(fakeBackend(spy), () => ts, 'read_project', { view: 'media_thumbnail' }) as { isError?: boolean; content: Array<{ text: string }> }
    expect(noId.isError).toBe(true)
    expect(noId.content[0].text).toContain('media id')
  })
})

describe('effects://catalog: the effect vocabulary is readable, not learned from refusals', () => {
  it('lists every kind add_effect takes with each param\'s default and range, as a resource and as a read_project view', async () => {
    const ts = tsHostStub()
    ts.mcpCall = (n: string, a: string) => ts.actor.mcpCall(n, a)
    const out = await handleReadResource(fakeBackend(async () => { throw new Error('no backend') }), () => ts, 'effects://catalog')
    const body = JSON.parse(contents(out)[0].text) as { kinds: Array<{ kind: string; target: string; params: Record<string, { default: number; range: [number, number] }> }>; param_key: string }
    // What is advertised is what the parser accepts: the kinds, and each
    // param's range and default, from the catalogs it refuses against.
    expect(body.kinds.map((k) => k.kind)).toEqual([...EFFECT_KINDS])
    for (const k of body.kinds) {
      const specs = effectParamSpecs(k.kind)!
      expect(Object.keys(k.params), k.kind).toEqual(Object.keys(specs))
      for (const [key, spec] of Object.entries(specs)) {
        expect(k.params[key]!.range, `${k.kind}.${key}`).toEqual(spec.range)
        const d = effectParamDefault(k.kind, key)
        if (d === null) expect(k.params[key], `${k.kind}.${key}`).not.toHaveProperty('default')
        else expect(k.params[key]!.default, `${k.kind}.${key}`).toBe(d)
      }
    }
    expect(body.kinds.find((k) => k.kind === 'blur')!.target).toBe('visual')
    const denoise = body.kinds.find((k) => k.kind.startsWith('audio.'))!
    expect(denoise.target).toBe('audio')
    expect(Object.keys(denoise.params).length).toBeGreaterThan(0)
    // A region bound carries no default: "no region yet" is what the effect's
    // completeness check refuses on, and a default would read as one chosen.
    const region = (denoise as { region?: { in_key: string } }).region
    if (region) expect(denoise.params[region.in_key]).not.toHaveProperty('default')
    expect(body.param_key).toContain('effects[<effect_id>].params[<key>]')
    const view = await handleCallTool(fakeBackend(async () => { throw new Error('no backend') }), () => ts, 'read_project', { view: 'effects' }) as { content: Array<{ text: string }> }
    expect(JSON.parse(view.content[0].text).kinds.map((k: { kind: string }) => k.kind)).toEqual(body.kinds.map((k) => k.kind))
  })
})
