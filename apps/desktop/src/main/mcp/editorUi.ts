// apps/desktop/src/main/mcp/editorUi.ts
//
// `project://ui` / `read_project { view: "ui" }` and `show_walkthrough`: both
// are answered by the editor window, which alone knows what is on screen, how
// the user bound their keys and in which language the controls are named. Main
// carries the ask and the answer (`EditorUi`) and shapes the tool results. The
// editor's half is `renderer/walkthrough/`; the wire is `shared/editorUi.ts`.
import { randomUUID } from 'node:crypto'
import type { ServerResult } from '@modelcontextprotocol/sdk/types.js'
import { mcpDef } from '../state/mcp-commands.js'
import { toolRecord } from '../state/mcp-results.js'
import { EditorNotReadyError } from './playheadView.js'
import { toolErrorResult } from './toolResult.js'
import type { EditorUiAsk, EditorUiAskMessage, EditorUiRefusal, EditorUiReport, WalkthroughShown, WalkthroughStep } from '../../shared/editorUi.js'

export const SHOW_WALKTHROUGH = 'show_walkthrough'

/** How long an ask waits for the editor. Answering is a few store and layout
 *  reads, so only an editor that is gone or reloading takes this long. */
export const EDITOR_UI_TIMEOUT_MS = 3_000

const NOT_READY = 'The editor window is not ready to answer about its interface yet; retry in a moment.'

/** The editor answered, and would not do it: an anchor it does not have. */
export class EditorUiRefusedError extends Error {
  constructor(readonly refusal: EditorUiRefusal) {
    super(refusal.message)
    this.name = 'EditorUiRefusedError'
  }
}

export interface EditorUiDeps {
  /** Send the ask to the editor window; false when there is no window. */
  ask: (message: EditorUiAskMessage) => boolean
  timeoutMs?: number
}

interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** Main's side of the asks: one round trip each, nothing otherwise. */
export class EditorUi {
  private readonly pending = new Map<string, Pending>()
  constructor(private readonly deps: EditorUiDeps) {}

  read(): Promise<EditorUiReport> {
    return this.ask({ kind: 'read' }) as Promise<EditorUiReport>
  }

  walkthrough(client: string, steps: WalkthroughStep[]): Promise<WalkthroughShown> {
    return this.ask({ kind: 'walkthrough', client, steps }) as Promise<WalkthroughShown>
  }

  /** The editor's `EDITOR_UI_ANSWER`. An answer nobody waits for any more (an
   *  ask that timed out) is dropped. */
  answer(message: unknown): void {
    const m = (message ?? {}) as { request_id?: unknown; result?: unknown; refusal?: unknown }
    if (typeof m.request_id !== 'string') throw new Error('editor_ui_answer needs request_id')
    if (isRefusal(m.refusal)) this.settle(m.request_id, new EditorUiRefusedError(m.refusal))
    else if (m.result !== null && typeof m.result === 'object') this.settle(m.request_id, m.result)
    else throw new Error('editor_ui_answer needs a result or a refusal')
  }

  private ask(ask: EditorUiAsk): Promise<unknown> {
    const request_id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request_id)
        reject(new EditorNotReadyError(NOT_READY))
      }, this.deps.timeoutMs ?? EDITOR_UI_TIMEOUT_MS)
      this.pending.set(request_id, { resolve, reject, timer })
      if (!this.deps.ask({ request_id, ask })) this.settle(request_id, new EditorNotReadyError(NOT_READY))
    })
  }

  private settle(requestId: string, outcome: object): void {
    const p = this.pending.get(requestId)
    if (p === undefined) return
    this.pending.delete(requestId)
    clearTimeout(p.timer)
    if (outcome instanceof Error) p.reject(outcome)
    else p.resolve(outcome)
  }
}

function isRefusal(v: unknown): v is EditorUiRefusal {
  if (v === null || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.variant === 'string' && typeof r.message === 'string'
}

/** What the host offers the MCP server; absent where no editor can be asked. */
export interface EditorUiHost {
  read: () => Promise<EditorUiReport>
  walkthrough: (client: string, steps: WalkthroughStep[]) => Promise<WalkthroughShown>
}

/** `project://ui`'s record. A host built without an editor has none to ask. */
export function readEditorUi(ui: EditorUiHost | undefined): Promise<Record<string, unknown>> {
  return ui ? ui.read() as unknown as Promise<Record<string, unknown>> : Promise.reject(new EditorNotReadyError(NOT_READY))
}

/** `show_walkthrough`: the steps go to the editor as parsed; it resolves every
 *  anchor before showing any, so a refusal shows nothing. */
export async function runShowWalkthrough(ui: EditorUiHost | undefined, client: string | undefined, args: Record<string, unknown>): Promise<ServerResult> {
  const { steps } = mcpDef(SHOW_WALKTHROUGH).parseDedicated!(args) as { steps: WalkthroughStep[] }
  try {
    if (!ui) throw new EditorNotReadyError(NOT_READY)
    return toolRecord(await ui.walkthrough(client ?? 'MCP', steps) as unknown as Record<string, unknown>) as unknown as ServerResult
  } catch (e) {
    const refused = editorUiRefusal(e)
    if (refused) return toolErrorResult({ code: 'invalid_request', message: refused.message, data: { error: refused.variant, ...refused.data } })
    throw e
  }
}

/** The refusal behind an editor error, in one shape for the tool and the
 *  resource; null for anything else. */
export function editorUiRefusal(e: unknown): EditorUiRefusal | null {
  if (e instanceof EditorUiRefusedError) return e.refusal
  if (e instanceof EditorNotReadyError) return { variant: e.variant, message: e.message }
  return null
}
