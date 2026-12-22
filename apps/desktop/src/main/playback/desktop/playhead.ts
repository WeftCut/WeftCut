import type { EditorPlayheadReport } from '../../../shared/editorPlayhead'
import type { DocumentAttachment } from '../document'
import { inspection } from './policy'

export type Read = () => Promise<Pick<EditorPlayheadReport, 'root_id' | 'composition_id' | 't_us' | 'playing'>>

export function followPlayhead(root: string, read: Read, observe: DocumentAttachment['observe']) {
  let last: { playing: boolean, position: number, at: number } | undefined
  let epoch = 0n
  let sequence = 0n
  let pending = false
  let stopped = false

  async function poll() {
    if (pending || stopped) return
    pending = true
    try {
      const report = await read()
      if (stopped || report.root_id !== root || report.composition_id !== root) return
      const { playing, t_us: position } = report
      if (!Number.isSafeInteger(position) || position < 0) return
      if (last && last.playing === playing && last.position === position) return
      const at = performance.now() * 1000
      // Reports carry no seek serial. Compare playing advances with 1×
      // monotonic time, allowing for the IPC round trip in either sample.
      if (!last || playing !== last.playing || !playing || position < last.position
        || Math.abs(position - last.position - (at - last.at)) > inspection.seekSlopUs) {
        epoch++
        sequence = 0n
      }
      if (observe({ epoch, sequence: ++sequence, playing, audibleUs: BigInt(position), pageObservedUs: null, mainSendUs: null })) {
        last = { playing, position, at }
      }
    } catch {
      // PlayheadReader rejects while the editor mounts or reloads.
    } finally { pending = false }
  }

  const timer = setInterval(() => void poll(), inspection.pollMs)
  void poll()
  return () => { stopped = true; clearInterval(timer) }
}
