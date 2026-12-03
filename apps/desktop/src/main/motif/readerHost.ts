import { isMotifFrameAddress, motifFrameStem } from './frameAddress'
import { motifErrorCode } from '../../shared/motifs/errors'
import { isMotifReaderDiv, type MotifReadPixels, type MotifReadReply, type MotifReaderControl, type MotifReaderReport } from '../../shared/motifs/readerProtocol'

export interface MotifReaderHostPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  postMessage(message: unknown): void
  start(): void
  close(): void
}

/** The native frame file reader (`MotifFrameFileReader` in `native.ts`). */
export interface MotifReaderHostReader {
  /** Rejects decoded: a stored frame that cannot be read is a `miss`. */
  read(path: string, div: number): Promise<MotifReadPixels>
  close(): void
}

interface Dependencies {
  /** Opened at the first document port and closed after the last: an open
   * reader keeps the process's band buffers (docs/motifs.md#reading-stored-frames). */
  openReader(): MotifReaderHostReader
  /** To main: miss reports and port acknowledgements. */
  report(message: MotifReaderReport): void
  /** Ends the process (`process.exit`). */
  exit(code: number): void
}

/** The Motif reader utility process (ADR 0154), without Electron. Main owns
 * the raster root and generation; requests name `(hash, frame, div)` only and
 * are checked like `MotifFrameStore` addresses before any path is built. */
export function createMotifReaderHost(deps: Dependencies) {
  let workspace: { generation: number | null; root: string | null } = { generation: null, root: null }
  const ports = new Map<number, MotifReaderHostPort>()
  let reader: MotifReaderHostReader | null = null

  async function read(request: unknown): Promise<MotifReadReply | null> {
    if (!request || typeof request !== 'object') return null
    const { id, hash, frame, div } = request as Record<string, unknown>
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return null
    if (!isMotifFrameAddress(hash, frame) || !isMotifReaderDiv(div)) return { id, miss: true }
    // Bind the root at admission: a switch mid-read reports against the
    // generation that named the file, which main then ignores.
    const { generation, root } = workspace
    if (!root || generation === null) return { id, miss: true }
    if (!reader) return { id, error: 'No document is attached to the Motif reader' }
    try {
      const { width, height, rgba, timing } = await reader.read(`${motifFrameStem(root, hash, frame as number)}.wfrm`, div)
      return { id, frame: { width, height, rgba, timing } }
    } catch (error) {
      if (motifErrorCode(error) !== 'miss') return { id, error: String((error as Error)?.message ?? error).slice(0, 512) }
      deps.report({ type: 'miss', generation, hash, frame: frame as number })
      return { id, miss: true }
    }
  }

  function closePort(port: MotifReaderHostPort | undefined) {
    try { port?.close() } catch { /* already closed by the document */ }
  }

  function detached() {
    if (ports.size > 0 || !reader) return
    const last = reader
    reader = null
    last.close()
  }

  function retire(id: number) {
    const port = ports.get(id)
    ports.delete(id)
    closePort(port)
    detached()
  }

  function attach(id: number, port: MotifReaderHostPort) {
    reader ??= deps.openReader()
    // Not `retire`: a port replaced under its id keeps the reader open.
    const replaced = ports.get(id)
    ports.delete(id)
    closePort(replaced)
    ports.set(id, port)
    port.on('message', event => {
      void read(event.data).then(reply => {
        // MessagePortMain transfers only ports: the pixels are cloned once
        // here, off main's and the page's threads.
        if (reply && ports.get(id) === port) {
          try { port.postMessage(reply) } catch { retire(id) }
        }
      })
    })
    // The document's end closes on navigation, reload or crash.
    port.on('close', () => {
      if (ports.get(id) !== port) return
      ports.delete(id)
      detached()
    })
    port.start()
    // Main hands the document its end only once this one is attached here.
    deps.report({ type: 'port-ready', id })
  }

  return {
    read,
    get ports() { return ports.size },
    control(message: unknown, transferred: readonly MotifReaderHostPort[] = []) {
      const m = message as MotifReaderControl | null
      if (!m || typeof m !== 'object') return
      if (m.type === 'workspace') {
        const valid = (m.generation === null || Number.isSafeInteger(m.generation))
          && (m.root === null || typeof m.root === 'string')
        workspace = valid && m.generation !== null && m.root ? { generation: m.generation, root: m.root } : { generation: null, root: null }
      } else if (m.type === 'port' && Number.isSafeInteger(m.id) && transferred[0]) {
        attach(m.id, transferred[0])
      } else if (m.type === 'retire' && Number.isSafeInteger(m.id)) {
        retire(m.id)
      } else if (m.type === 'stop') {
        // Exit code 0, never a signal: main's diagnostics record a child that
        // ends by a signal as a failed process. No reader close first: a read
        // may still be in flight on it, and the exit frees everything.
        deps.exit(0)
      }
    },
  }
}
