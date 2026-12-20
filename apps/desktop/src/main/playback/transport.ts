import type { EngineTransport } from './decode-path'

export function workerTransport(platform: NodeJS.Platform = process.platform,
  mode = process.env.WEFTCUT_NATIVE_VIDEO): EngineTransport {
  return platform === 'win32' && mode !== 'copy' ? 'shared-texture' : 'planes'
}
