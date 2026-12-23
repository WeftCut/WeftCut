import fs from 'node:fs'

export function loadInspection(packaged: boolean, mode: string | undefined) {
  if (packaged) return
  if (mode === '1' || mode === 'viewer' || mode === 'copy') {
    return import('./playback/desktop/electron.js').then(({ startInspection }) => ({
      startInspection: (inputs: Parameters<typeof startInspection>[0]) => startInspection(inputs, mode),
    }))
  }
}

// A driver update or GPU swap invalidates machine verdicts. An unknown
// Electron shape falls back to a stable key that misses identified GPUs
// but can still match a verdict written under the same fallback.
async function hwEnvKey(gpuInfo: () => Promise<unknown>): Promise<string> {
  try {
    const info = (await gpuInfo()) as {
      gpuDevice?: { vendorId?: number; deviceId?: number; driverVersion?: string }[]
    }
    const d = info.gpuDevice?.[0]
    return `gpu:${d?.vendorId ?? 0}:${d?.deviceId ?? 0}:${d?.driverVersion ?? 'unknown'}`
  } catch {
    return 'gpu:unknown'
  }
}

// libva's default can pick the wrong GPU. Stable order keeps the choice
// deterministic when multiple render nodes pass the same format probe.
function enumerateDrmRenderNodes(): string[] {
  try {
    return fs.readdirSync('/dev/dri').filter(n => n.startsWith('renderD')).sort().map(n => `/dev/dri/${n}`)
  } catch {
    return []
  }
}

export function hardwareEnvironment(lanes: string[], gpuInfo: () => Promise<unknown>) {
  return {
    get lanes() {
      // Lane-parameterised conformance tests and benches pin one advertised
      // accelerator. Keep software for fallback, including when an unbuilt
      // pin leaves the hardware walk with no candidates.
      const forced = process.env.WEFTCUT_FORCE_HW_LANE
      return forced ? lanes.filter(l => l === forced || l === 'software') : lanes
    },
    envKey: () => hwEnvKey(gpuInfo),
    devices: (lane: string) => lane === 'vaapi' ? enumerateDrmRenderNodes() : [null],
  }
}
