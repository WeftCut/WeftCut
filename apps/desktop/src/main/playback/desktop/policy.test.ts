import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'

async function policy(mode: string | undefined, lead?: string, build = '1', software?: string, decoder?: string) {
  vi.resetModules()
  vi.stubEnv('WEFTCUT_E2E_BUILD', build)
  vi.stubEnv('WEFTCUT_NATIVE_VIDEO', mode)
  vi.stubEnv('WEFTCUT_E2E_VIDEO_LEAD', lead)
  vi.stubEnv('WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS', software)
  vi.stubEnv('WEFTCUT_E2E_VIDEO_DECODER_THREADS', decoder)
  return import('./policy')
}

test('the E2E viewer lead sizes every destination, queue and launch', async () => {
  for (const mode of ['viewer', 'copy']) {
    for (const lead of [0, 1, 2]) {
      const { viewer, inspection } = await policy(mode, String(lead))
      expect(viewer.policy).toMatchObject({ leadFrames: lead, pictureLead: 3, pictureBehind: 1 })
      expect(inspection.policy).toMatchObject({ pictureLead: 0, pictureBehind: 0 })
      const outputs = 1 + lead
      expect(viewer.outputCount).toBe(outputs)
      expect(viewer.page.capacity).toBe(1 + outputs)
      const pictures = outputs * 2
      expect(viewer.queue.records).toBe(inspection.queue.records + pictures)
      expect(viewer.launch('bytes')).toMatchObject({ pictures, pictureBytes: viewer.maxPayloadBytes * BigInt(pictures) })
      expect(viewer.launch('shared-d3d11')).toMatchObject({ pictures, pictureBytes: 0n })
    }
  }
})

test('invalid viewer leads fail at launch and only E2E viewer modes read the override', async () => {
  for (const lead of ['-1', '3', '', '1.5', 'x']) {
    await expect(policy('copy', lead)).rejects.toThrow(/WEFTCUT_E2E_VIDEO_LEAD.*0, 1 or 2/)
  }
  const defaults = (await policy('viewer')).viewer
  for (const other of [await policy('viewer', '3', '0'), await policy('1', '3'), await policy(undefined, '3')]) {
    expect(other.viewer.policy).toEqual(defaults.policy)
    expect(other.viewer.page).toEqual(defaults.page)
    expect(other.viewer.launch('bytes')).toEqual(defaults.launch('bytes'))
  }
})

test('the page picture limit matches the library', async () => {
  const { maxPictureSide } = await import('./text')
  const source = readFileSync('native/video/src/plan.rs', 'utf8')
  expect(source).toContain('pub const MAX_PICTURE_SIDE: u32 = ' + maxPictureSide + ';')
})

test('the software range follows the media limit', async () => {
  const { threadLimits } = await policy('viewer')
  const media = readFileSync('native/media/src/software.rs', 'utf8')
  const maximum = media.match(/const MAX_SOFTWARE_THREADS:\s*u32\s*=\s*(\d+);/)
  expect(threadLimits.softwareThreads.max).toBe(Number(maximum?.[1]))
})

test('the decoder thread range ends at the live decoder ceiling', async () => {
  const { threadLimits, governorPolicy } = await policy('viewer')
  expect(threadLimits.decoderThreads.max).toBe(governorPolicy('inspection').maxActiveDecoders)
})

test('each E2E thread override accepts its endpoints and rejects non-decimal and out-of-range values', async () => {
  const { threadLimits } = await policy('viewer')
  for (const [key, { max, variable }] of Object.entries(threadLimits)) {
    const software = key === 'softwareThreads'
    const load = (mode: string, value: string) =>
      policy(mode, undefined, '1', software ? value : undefined, software ? undefined : value)
    for (const mode of software ? ['viewer', 'copy', '1'] : ['viewer', 'copy']) {
      for (const n of [1, max]) {
        const { governorPolicy } = await load(mode, String(n))
        const grant = governorPolicy(mode === '1' ? 'inspection' : 'bytes')
        expect(software ? grant.softwareThreads : grant.decoderThreads).toBe(n)
      }
      for (const value of ['', '-1', '0', String(max + 1), '1.5', '1.0', '1e1', '0x2', ' 3', 'x'])
        await expect(load(mode, value)).rejects.toThrow(`${variable} must be an integer from 1 to ${max}`)
    }
  }
})

test('only active E2E modes read overrides and inspection ignores the owner override', async () => {
  const defaults = await policy('viewer')
  for (const [mode, build] of [['viewer', '0'], ['copy', '0'], ['1', '0'], [undefined, '1'], ['other', '1']]) {
    for (const raw of ['4', 'bad']) {
      const other = await policy(mode, undefined, build, raw, raw)
      expect(other.viewer.launch('bytes')).toEqual(defaults.viewer.launch('bytes'))
      for (const kind of ['inspection', 'bytes'] as const)
        expect(other.governorPolicy(kind)).toEqual(defaults.governorPolicy(kind))
    }
  }
  const inspecting = await policy('1', undefined, '1', undefined, 'bad')
  expect(inspecting.governorPolicy('inspection')).toEqual(defaults.governorPolicy('inspection'))
})

test('only a Mac viewer attempts IOSurface delivery, independently of Windows device capabilities', async () => {
  const { preferredDelivery } = await policy('viewer')
  for (const mode of ['1', 'viewer', 'copy'] as const) {
    for (const adapter of [false, true]) for (const pool of [false, true]) {
      expect(preferredDelivery('darwin', mode, adapter, pool)).toBe(mode === 'viewer' ? 'shared-iosurface' : 'bytes')
      expect(preferredDelivery('linux', mode, adapter, pool)).toBe('bytes')
      const shared = mode === '1' ? adapter : mode === 'viewer' && adapter && pool
      expect(preferredDelivery('win32', mode, adapter, pool)).toBe(shared ? 'shared-d3d11' : 'bytes')
    }
  }
})

test('stored picture overrides are independent u32 distances only on E2E viewer launches', async () => {
  const { pictureVariables, viewer: defaults } = await policy('viewer')
  for (const [key, variable] of Object.entries(pictureVariables)) {
    for (const n of [0, 11, 0xffffffff]) {
      vi.stubEnv(variable, String(n))
      for (const mode of ['viewer', 'copy']) {
        const { viewer, inspection } = await policy(mode)
        expect(viewer.policy).toEqual({ ...defaults.policy, [key]: n })
        expect(inspection.policy).toMatchObject({ pictureLead: 0, pictureBehind: 0 })
      }
    }
    for (const raw of ['', '-1', '2.5', '1e2', '4294967296']) {
      vi.stubEnv(variable, raw)
      await expect(policy('viewer')).rejects.toThrow(variable)
    }
    for (const other of [await policy('viewer', undefined, '0'), await policy('1'), await policy(undefined)])
      expect(other.viewer.policy).toEqual(defaults.policy)
    vi.stubEnv(variable, undefined)
  }
})
