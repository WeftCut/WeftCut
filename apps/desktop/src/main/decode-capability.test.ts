import { describe, expect, it, vi } from 'vitest'
import { createDecodeCapabilityStore, classKeyOf, parseClassKey, resolveHwLane, coalesceHwLaneResolution, HW_LANE_PRIORITY, type HwLaneResolution } from './decode-capability'
import { errno, memAtomicFs } from './state/__tests__/fixtures/memAtomicIo'

const memFs = () => memAtomicFs().fs

describe('decode capability cache', () => {
  it('saves by handing the whole file to the fs atomic replace, never a temp of its own', () => {
    const { fs, writes } = memAtomicFs()
    createDecodeCapabilityStore({ fs, path: '/x/c.json', dir: '/x' }).put('sw', 'k', 'v1', true)
    expect(new Set(writes)).toEqual(new Set(['/x/c.json']))
  })
  it('a save another process blocks leaves the previous file and no temp behind', () => {
    const { fs, files, io } = memAtomicFs()
    const s = createDecodeCapabilityStore({ fs, path: '/x/c.json', dir: '/x' })
    s.put('sw', 'k', 'v1', true)
    const saved = files.get('/x/c.json')
    io.fail('rename', errno('EPERM'))
    expect(() => s.put('sw', 'k', 'v1', false)).toThrow('EPERM')
    expect(files.get('/x/c.json')).toBe(saved)
    expect([...files.keys()]).toEqual(['/x/c.json'])
  })
  it('shares an in-flight format-class probe across import path swaps', async () => {
    const verdict = { ok: true, lane: 'videotoolbox' as const, device: null, reason: null }
    let finish!: (value: typeof verdict) => void
    const resolve = vi.fn(() => new Promise<typeof verdict>(r => { finish = r }))
    const probe = coalesceHwLaneResolution(resolve)
    const a = probe({ path: '/original.mp4', classKey: 'h264::yuv420p:hd' })
    const b = probe({ path: '/project/copy.mp4', classKey: 'h264::yuv420p:hd' })
    await Promise.resolve()
    expect(resolve).toHaveBeenCalledTimes(1)
    finish(verdict)
    expect(await a).toEqual(verdict)
    expect(await b).toEqual(verdict)
    resolve.mockResolvedValue(verdict)
    await probe({ path: '/next.mp4', classKey: 'h264::yuv420p:hd' })
    expect(resolve).toHaveBeenCalledTimes(2)
  })
  it('neither retains rejected resolutions nor conflates distinct classes', async () => {
    const resolve = vi.fn(async () => { throw new Error('IPC failed') })
    const probe = coalesceHwLaneResolution(resolve)
    const request = { path: '/original.mp4', classKey: 'h264::yuv420p:hd' }
    await expect(probe(request)).rejects.toThrow('IPC failed')
    await expect(probe(request)).rejects.toThrow('IPC failed')
    expect(resolve).toHaveBeenCalledTimes(2)

    // Two classes in flight at once from the same file: each gets its own resolution.
    const finishers: Array<(value: HwLaneResolution) => void> = []
    const resolveHeld = vi.fn((_request: { path: string; classKey: string }) =>
      new Promise<HwLaneResolution>(r => { finishers.push(r) }))
    const held = coalesceHwLaneResolution(resolveHeld)
    const h264 = held(request)
    const hevc = held({ ...request, classKey: 'hevc::yuv420p10le:hd' })
    await Promise.resolve()
    expect(resolveHeld.mock.calls.map(([r]) => r.classKey)).toEqual(['h264::yuv420p:hd', 'hevc::yuv420p10le:hd'])
    const h264Verdict = { ok: true, lane: 'videotoolbox' as const, device: null, reason: null }
    const hevcVerdict = { ok: false, lane: null, device: null, reason: 'no hw lane passed' }
    finishers[0]!(h264Verdict)
    finishers[1]!(hevcVerdict)
    expect(await h264).toEqual(h264Verdict)
    expect(await hevc).toEqual(hevcVerdict)
  })
  it('preserves native rejection details across cached resolutions', async () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    const probe = vi.fn(() => ({ ok: false, reason: 'open input: permission denied' }))
    const deps = { lanes: ['videotoolbox'], store: s, classKey: 'h264::yuv420p:hd', envKey: async () => 'gpu', devices: () => [null], probe }
    const first = await resolveHwLane(deps)
    expect(first.diagnostic).toEqual({ kind: 'failed', reason: 'open input: permission denied' })
    expect((await resolveHwLane(deps)).diagnostic).toEqual(first.diagnostic)
    expect(probe).toHaveBeenCalledTimes(1)
  })
  it('session failure overrides cached positives even when it occurs during environment lookup', async () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    s.put('videotoolbox', 'h264::yuv420p:hd', 'gpu', true)
    let failure: string | null = null
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const result = await resolveHwLane({
      lanes: ['videotoolbox'], store: s, classKey: 'h264::yuv420p:hd',
      envKey: async () => { failure = 'timeout'; return 'gpu' }, devices: () => [null],
      unavailableReason: () => failure, probe,
    })
    expect(result).toMatchObject({ ok: false, lane: null, reason: 'timeout' })
    expect(probe).not.toHaveBeenCalled()
    expect(s.get('videotoolbox', 'h264::yuv420p:hd', 'gpu')).toBe(true)
  })
  it('awaits isolated probes and never persists a timeout as unsupported hardware', async () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    const deps = {
      lanes: ['videotoolbox'], store: s, classKey: 'h264::yuv420p:hd',
      envKey: async () => 'gpu', devices: () => [null],
      probe: async () => ({ ok: false, reason: 'timeout', cacheable: false }),
    }
    expect(await resolveHwLane(deps)).toMatchObject({ ok: false, lane: null, reason: 'timeout' })
    expect(s.get('videotoolbox', deps.classKey, 'gpu')).toBeNull()
    expect(await resolveHwLane({ ...deps, probe: async () => ({ ok: true, reason: null }) })).toMatchObject({ ok: true, lane: 'videotoolbox' })
    expect(s.get('videotoolbox', deps.classKey, 'gpu')).toBe(true)
  })
  it('misses, stores, hits', () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/decode_capability.json', dir: '/x' })
    expect(s.get('sw', 'prores::yuv422p10le:hd', 'avcodec=61')).toBeNull()
    s.put('sw', 'prores::yuv422p10le:hd', 'avcodec=61', true)
    expect(s.get('sw', 'prores::yuv422p10le:hd', 'avcodec=61')).toBe(true)
  })
  it('envKey change invalidates the lane', () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    s.put('sw', 'k', 'v1', true)
    expect(s.get('sw', 'k', 'v2')).toBeNull()       // stale env → miss
    s.put('sw', 'k', 'v2', false)
    expect(s.get('sw', 'k', 'v2')).toBe(false)
  })
  it('envKey change wipes the WHOLE lane, not just the touched classKey', () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    s.put('sw', 'prores::yuv422p10le:hd', 'v1', true)
    s.put('sw', 'h264::yuv420p:hd', 'v1', true)
    s.put('sw', 'av1::yuv420p:hd', 'v2', false)
    // Both v1-era classKeys must be unreachable under the new env stamp —
    // a merge bug would leave them reachable since only 'av1::...' was touched.
    expect(s.get('sw', 'prores::yuv422p10le:hd', 'v2')).toBeNull()
    expect(s.get('sw', 'h264::yuv420p:hd', 'v2')).toBeNull()
    expect(s.get('sw', 'av1::yuv420p:hd', 'v2')).toBe(false)
  })
  it('keys HW verdicts per device (VAAPI multi-node) without collision', () => {
    const s = createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
    s.put('vaapi', 'h264::yuv420p:hd', 'gpu', true, '/dev/dri/renderD128')
    s.put('vaapi', 'h264::yuv420p:hd', 'gpu', false, '/dev/dri/renderD129')
    expect(s.get('vaapi', 'h264::yuv420p:hd', 'gpu', '/dev/dri/renderD128')).toBe(true)
    expect(s.get('vaapi', 'h264::yuv420p:hd', 'gpu', '/dev/dri/renderD129')).toBe(false)
    // A device-less lookup for the same classKey is a DISTINCT (device=null) key,
    // so it must not pick up either node's verdict.
    expect(s.get('vaapi', 'h264::yuv420p:hd', 'gpu')).toBeNull()
  })
  it('corrupt file degrades to empty', () => {
    const fs = memFs()
    fs.writeFile('/x/c.json', '{nope')
    const s = createDecodeCapabilityStore({ fs, path: '/x/c.json', dir: '/x' })
    expect(s.get('sw', 'k', 'v')).toBeNull()
  })
})

// Advertisement-gated multi-lane HW resolution: resolvers
// probe ONLY lanes the component compiled in, in NVDEC > VAAPI > d3d11va >
// videotoolbox order, per DRM node for VAAPI, and fall back to software when
// none pass. Driven by FAKE capabilities (the `lanes` array), FAKE devices, and
// a FAKE verdict (the `probe` spy) — platform-independent, no GPU, runs in CI.
describe('resolveHwLane (advertisement-gated multi-lane HW probe)', () => {
  const envKey = () => Promise.resolve('gpu:1:2:drv')
  const store = () => createDecodeCapabilityStore({ fs: memFs(), path: '/x/c.json', dir: '/x' })
  // NVDEC/d3d11va/videotoolbox decode on the sole GPU/OS handle (device=null);
  // VAAPI enumerates DRM render nodes.
  const twoNodeDevices = (lane: 'sw' | 'd3d11va' | 'nvdec' | 'vaapi' | 'videotoolbox') =>
    lane === 'vaapi' ? ['/dev/dri/renderD128', '/dev/dri/renderD129'] : [null]

  it('exposes the NVDEC > VAAPI > d3d11va > videotoolbox priority as a stable contract', () => {
    expect(HW_LANE_PRIORITY).toEqual(['nvdec', 'vaapi', 'd3d11va', 'videotoolbox'])
  })

  it('takes NVDEC first when it passes, never touching VAAPI', async () => {
    const s = store()
    const probe = vi.fn((lane: string) => ({ ok: lane === 'nvdec', reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'h264::yuv420p:hd',
      envKey, devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: 'nvdec', device: null, ok: true, reason: null })
    expect(probe.mock.calls).toEqual([['nvdec', null]]) // VAAPI never probed
    expect(s.get('nvdec', 'h264::yuv420p:hd', 'gpu:1:2:drv')).toBe(true)
  })

  it('honors priority regardless of advertisement order (VAAPI listed first)', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['vaapi', 'nvdec'], store: s, classKey: 'k', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r.lane).toBe('nvdec') // priority list, not the order they were advertised
  })

  it('falls from a failed NVDEC to the VAAPI node that passes', async () => {
    const s = store()
    const probe = vi.fn((lane: string, device: string | null) => ({
      ok: lane === 'vaapi' && device === '/dev/dri/renderD129', reason: null,
    }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'k', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: 'vaapi', device: '/dev/dri/renderD129', ok: true, reason: null })
    expect(probe.mock.calls).toEqual([
      ['nvdec', null],
      ['vaapi', '/dev/dri/renderD128'],
      ['vaapi', '/dev/dri/renderD129'],
    ])
    expect(s.get('nvdec', 'k', 'gpu:1:2:drv')).toBe(false)
    expect(s.get('vaapi', 'k', 'gpu:1:2:drv', '/dev/dri/renderD128')).toBe(false)
    expect(s.get('vaapi', 'k', 'gpu:1:2:drv', '/dev/dri/renderD129')).toBe(true)
  })

  it('falls back to software (lane null) and caches every negative when nothing passes', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: false, reason: 'no hw decoder' }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'k', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: null, device: null, ok: false, reason: 'no hw lane passed', diagnostic: { kind: 'failed', reason: 'no hw decoder' } })
    expect(s.get('nvdec', 'k', 'gpu:1:2:drv')).toBe(false)
    expect(s.get('vaapi', 'k', 'gpu:1:2:drv', '/dev/dri/renderD128')).toBe(false)
    expect(s.get('vaapi', 'k', 'gpu:1:2:drv', '/dev/dri/renderD129')).toBe(false)
  })

  it.each<{ build: string; lanes: string[] }>([
    { build: 'a SW-only build (Linux)', lanes: ['software'] },
    { build: 'an unloaded component', lanes: [] },
  ])('NEVER probes when the build advertises no HW lane: $build', async ({ lanes }) => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes, store: s, classKey: 'k', envKey, devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: null, device: null, ok: false, reason: 'hw lane unavailable', diagnostic: { kind: 'unavailable', reason: 'no advertised hardware lane' } })
    expect(probe).not.toHaveBeenCalled()
  })

  it('short-circuits on a cached positive without re-probing', async () => {
    const s = store()
    s.put('nvdec', 'k', 'gpu:1:2:drv', true)
    const probe = vi.fn(() => ({ ok: false, reason: 'should not run' }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'k', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: 'nvdec', device: null, ok: true, reason: 'cached' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('a cached NEGATIVE for NVDEC skips it (no re-probe) and moves to VAAPI', async () => {
    const s = store()
    s.put('nvdec', 'k', 'gpu:1:2:drv', false)
    const probe = vi.fn((lane: string) => ({ ok: lane === 'vaapi', reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'k', envKey,
      devices: (lane) => (lane === 'vaapi' ? ['/dev/dri/renderD128'] : [null]), probe,
    })
    expect(r).toEqual({ lane: 'vaapi', device: '/dev/dri/renderD128', ok: true, reason: null })
    expect(probe.mock.calls).toEqual([['vaapi', '/dev/dri/renderD128']]) // NVDEC never re-probed
  })

  it('skips a VAAPI lane that enumerates zero DRM render nodes', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'vaapi'], store: s, classKey: 'k', envKey,
      devices: () => [], probe, // no render nodes present
    })
    expect(r).toEqual({ lane: null, device: null, ok: false, reason: 'no hw lane passed', diagnostic: { kind: 'unavailable', reason: 'vaapi: no render devices' } })
    expect(probe).not.toHaveBeenCalled()
  })

  it('resolves the Windows d3d11va lane through the same path (device null)', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'd3d11va'], store: s, classKey: 'h264::yuv420p:hd', envKey,
      devices: (lane) => (lane === 'vaapi' ? ['/dev/dri/renderD128'] : [null]), probe,
    })
    expect(r).toEqual({ lane: 'd3d11va', device: null, ok: true, reason: null })
    expect(probe).toHaveBeenCalledWith('d3d11va', null)
    expect(s.get('d3d11va', 'h264::yuv420p:hd', 'gpu:1:2:drv')).toBe(true)
  })

  it('resolves the macOS videotoolbox lane through the same path (device null)', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'videotoolbox'], store: s, classKey: 'h264::yuv420p:hd', envKey,
      devices: (lane) => (lane === 'vaapi' ? ['/dev/dri/renderD128'] : [null]), probe,
    })
    expect(r).toEqual({ lane: 'videotoolbox', device: null, ok: true, reason: null })
    expect(probe).toHaveBeenCalledWith('videotoolbox', null)
    expect(s.get('videotoolbox', 'h264::yuv420p:hd', 'gpu:1:2:drv')).toBe(true)
  })

  it('falls back to software when the advertised videotoolbox lane probes unusable', async () => {
    // The advertisement is unconditional on macOS; the cached probe verdict is
    // the actual gate — a refusal must land on software, and be remembered.
    const s = store()
    const probe = vi.fn(() => ({ ok: false, reason: 'no hw surface' }))
    const r = await resolveHwLane({
      lanes: ['software', 'videotoolbox'], store: s, classKey: 'h264::yuv420p:uhd', envKey,
      devices: (lane) => (lane === 'vaapi' ? ['/dev/dri/renderD128'] : [null]), probe,
    })
    expect(r).toEqual({ lane: null, device: null, ok: false, reason: 'no hw lane passed', diagnostic: { kind: 'failed', reason: 'no hw surface' } })
    expect(s.get('videotoolbox', 'h264::yuv420p:uhd', 'gpu:1:2:drv')).toBe(false)
  })

  // Lane-aware eligibility (issue #10): the walk drops advertised
  // lanes the format class is not eligible on (shared/hwLaneEligibility.ts) —
  // an ineligible lane is never probed and never cached, so ProRes/10-bit
  // reaching the probe on macOS cannot change any other lane's behavior.
  it('ProRes resolves videotoolbox on a macOS advertisement — the lane the class is eligible on', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'videotoolbox'], store: s, classKey: 'prores::yuv422p10le:hd', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({ lane: 'videotoolbox', device: null, ok: true, reason: null })
    expect(probe.mock.calls).toEqual([['videotoolbox', null]])
    expect(s.get('videotoolbox', 'prores::yuv422p10le:hd', 'gpu:1:2:drv')).toBe(true)
  })

  it('ProRes on a Linux advertisement (nvdec/vaapi) resolves software WITHOUT probing', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const r = await resolveHwLane({
      lanes: ['software', 'nvdec', 'vaapi'], store: s, classKey: 'prores::yuv422p10le:hd', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(r).toEqual({
      lane: null, device: null, ok: false,
      reason: 'no advertised hw lane is eligible for this format class',
      diagnostic: { kind: 'unavailable', reason: 'format is outside the hardware lane eligibility list' },
    })
    expect(probe).not.toHaveBeenCalled()
    // Nothing cached either: eligibility is a static gate, not a probe verdict.
    expect(s.get('nvdec', 'prores::yuv422p10le:hd', 'gpu:1:2:drv')).toBeNull()
  })

  it('10-bit HEVC rides videotoolbox but never the legacy lanes', async () => {
    const s = store()
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    const mac = await resolveHwLane({
      lanes: ['software', 'videotoolbox'], store: s, classKey: 'hevc::yuv420p10le:uhd', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(mac.lane).toBe('videotoolbox')
    const win = await resolveHwLane({
      lanes: ['software', 'd3d11va'], store: store(), classKey: 'hevc::yuv420p10le:uhd', envKey,
      devices: twoNodeDevices, probe,
    })
    expect(win).toEqual({
      lane: null, device: null, ok: false,
      reason: 'no advertised hw lane is eligible for this format class',
      diagnostic: { kind: 'unavailable', reason: 'format is outside the hardware lane eligibility list' },
    })
    expect(probe.mock.calls).toEqual([['videotoolbox', null]]) // d3d11va never probed
  })

  it('a codec no lane admits (MPEG-2) resolves software without probing on every advertisement', async () => {
    const probe = vi.fn(() => ({ ok: true, reason: null }))
    for (const lanes of [['software', 'nvdec', 'vaapi'], ['software', 'd3d11va'], ['software', 'videotoolbox']]) {
      const r = await resolveHwLane({
        lanes, store: store(), classKey: 'mpeg2video::yuv420p:hd', envKey,
        devices: twoNodeDevices, probe,
      })
      expect(r.lane).toBeNull()
    }
    expect(probe).not.toHaveBeenCalled()
  })
})

// Inverse of `classKeyOf` — see decode-capability.ts for the why.
describe('parseClassKey', () => {
  it('round-trips keys built by classKeyOf', () => {
    for (const [codec, pixFmt, width, height] of [
      ['prores', 'yuv422p10le', 1920, 1080],
      ['h264', 'yuv420p', 3840, 2160],
      ['hevc', 'yuv420p10le', 7680, 4320],
      ['h264', null, 640, 360],
    ] as const) {
      expect(parseClassKey(classKeyOf(codec, pixFmt, width, height))).toEqual({ codec, pixFmt })
    }
  })
  it('maps the "unknown" pix_fmt interpolation back to null', () => {
    expect(parseClassKey('h264::unknown:sd')).toEqual({ codec: 'h264', pixFmt: null })
  })
  it('returns null for non-classKey strings', () => {
    expect(parseClassKey('k')).toBeNull()
    expect(parseClassKey('')).toBeNull()
    expect(parseClassKey('h264::')).toBeNull()
    expect(parseClassKey('::yuv420p:hd')).toBeNull()
  })
})
