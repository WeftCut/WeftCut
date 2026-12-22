import { createRequire } from 'node:module'
import { loadNativeDecode, loadNativeDecodeWith } from './native-decode'
import { probeDefaults, runDecodeProbe, type DecodeProbeRequest } from './decodeProbeProcess'

// A one-shot probe host. Loading the addon is inside the parent's deadline,
// too. Do not import Electron main bootstrap or create a window here.
const port = process.parentPort
function finish(message: object, code: number) {
  port.once('message', event => {
    if (event.data?.type === 'ack') process.exit(code)
  })
  port.postMessage(message)
}
port.once('message', event => {
  const request = event.data as DecodeProbeRequest
  if (!['videotoolbox', 'd3d11va', 'nvdec', 'vaapi'].includes(request?.lane) || typeof request.path !== 'string') {
    finish({ type: 'failed' }, 1)
    return
  }
  try {
    // The utility has no Electron app. Windows inherits the DLL path
    // installed when main loaded the component to learn its lanes.
    const require_ = createRequire(import.meta.url)
    const native = process.platform === 'win32'
      ? loadNativeDecodeWith(() => require_('@weftcut/native-decode'), null)
      : loadNativeDecode()
    if (!native.backend || !native.lanes.includes(request.lane)) {
      finish({ type: 'failed' }, 1)
      return
    }
    const addon = require_('@weftcut/native-decode') as { configureDecodeThreads(threads: number): void }
    addon.configureDecodeThreads(probeDefaults.threads)
    // The native timeout is advisory. The parent enforces the real deadline
    // and can terminate us even when VideoToolbox never returns.
    const verdict = runDecodeProbe(native.backend, request)
    finish({ type: 'result', verdict: { ok: verdict.ok, reason: verdict.reason ?? null } }, 0)
  } catch { finish({ type: 'failed' }, 1) }
})
port.postMessage({ type: 'ready' })
