import { expect, test, vi } from 'vitest'

async function policy(mode: string | undefined, lead?: string, build = '1') {
  vi.resetModules()
  vi.stubEnv('WEFTCUT_E2E_BUILD', build)
  vi.stubEnv('WEFTCUT_NATIVE_VIDEO', mode)
  vi.stubEnv('WEFTCUT_E2E_VIDEO_LEAD', lead)
  return import('./policy')
}

test('the E2E viewer lead sizes every destination, queue and launch', async () => {
  for (const mode of ['viewer', 'copy']) {
    for (const lead of [0, 1, 2]) {
      const { viewer, inspection } = await policy(mode, String(lead))
      expect(viewer.policy.leadFrames).toBe(lead)
      const outputs = 1 + lead
      expect(viewer.outputCount).toBe(outputs)
      expect(viewer.page.capacity).toBe(1 + outputs)
      const pictures = outputs * 2
      expect(viewer.queue.records).toBe(inspection.queue.records + pictures)
      expect(viewer.launch('planes')).toMatchObject({ pictures, pictureBytes: viewer.maxPayloadBytes * BigInt(pictures) })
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
    expect(other.viewer.launch('planes')).toEqual(defaults.launch('planes'))
  }
})
