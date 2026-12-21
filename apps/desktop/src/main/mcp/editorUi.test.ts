// The round trip to the editor behind `project://ui` and `show_walkthrough`
// (`EditorUi`), and how its outcomes become tool results.
import { describe, it, expect, vi } from 'vitest'
import { EditorUi, EditorUiRefusedError, editorUiRefusal, runShowWalkthrough } from './editorUi'
import { EditorNotReadyError } from './playheadView'
import type { EditorUiAskMessage, EditorUiReport, WalkthroughStep } from '../../shared/editorUi'

const REPORT: EditorUiReport = { view: 'editor', language: 'en-US', panels: [], commands: [], walkthrough: null }
const STEPS: WalkthroughStep[] = [{ anchor: { command: 'splitAtPlayhead' }, text: 'Cut here.' }]

describe('EditorUi', () => {
  it('asks the editor once per call, carrying the ask, and resolves with its answer', async () => {
    const asked: EditorUiAskMessage[] = []
    const ui = new EditorUi({ ask: (m) => { asked.push(m); return true } })
    expect(asked).toEqual([])
    const read = ui.read()
    const shown = ui.walkthrough('claude-code', STEPS)
    expect(asked.map((m) => m.ask)).toEqual([{ kind: 'read' }, { kind: 'walkthrough', client: 'claude-code', steps: STEPS }])
    ui.answer({ request_id: asked[1]!.request_id, result: { steps: [{ shown_on: 'button' }] } })
    ui.answer({ request_id: asked[0]!.request_id, result: REPORT })
    await expect(read).resolves.toEqual(REPORT)
    await expect(shown).resolves.toEqual({ steps: [{ shown_on: 'button' }] })
  })

  it('refuses at once when there is no editor window to ask', async () => {
    const ui = new EditorUi({ ask: () => false })
    await expect(ui.read()).rejects.toBeInstanceOf(EditorNotReadyError)
  })

  it("passes the editor's refusal through with its variant and data", async () => {
    let id = ''
    const ui = new EditorUi({ ask: (m) => { id = m.request_id; return true } })
    const shown = ui.walkthrough('mcp', STEPS)
    const refusal = { variant: 'UnknownCommand', message: 'no such command', data: { nearest: ['splitAtPlayhead'] } }
    ui.answer({ request_id: id, refusal })
    const error = await shown.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(EditorUiRefusedError)
    expect(editorUiRefusal(error)).toEqual(refusal)
  })

  it('refuses an ask the editor never answers, and drops the late answer', async () => {
    vi.useFakeTimers()
    let id = ''
    const ui = new EditorUi({ ask: (m) => { id = m.request_id; return true }, timeoutMs: 50 })
    const settled = expect(ui.read()).rejects.toBeInstanceOf(EditorNotReadyError)
    vi.advanceTimersByTime(50)
    await settled
    expect(() => ui.answer({ request_id: id, result: REPORT })).not.toThrow()
  })

  it('throws on an answer that is neither a result nor a refusal', () => {
    const ui = new EditorUi({ ask: () => true })
    expect(() => ui.answer({ request_id: 'x' })).toThrow('editor_ui_answer needs a result or a refusal')
    expect(() => ui.answer({ result: REPORT })).toThrow('editor_ui_answer needs request_id')
  })
})

describe('show_walkthrough', () => {
  type Res = { isError?: boolean; structuredContent?: Record<string, unknown> }

  it('sends the parsed steps under the calling client and answers what the editor showed', async () => {
    const sent: Array<{ client: string; steps: WalkthroughStep[] }> = []
    const ui = { read: async () => REPORT, walkthrough: async (client: string, steps: WalkthroughStep[]) => { sent.push({ client, steps }); return { steps: [{ shown_on: 'button' as const, label: 'Split', keys: 'Ctrl+B' }] } } }
    const out = await runShowWalkthrough(ui, 'claude-code', { steps: [{ anchor: { command: 'splitAtPlayhead' }, text: '  Cut here.  ' }] }) as Res
    expect(out.isError).toBeFalsy()
    expect(sent).toEqual([{ client: 'claude-code', steps: STEPS }])
    expect(out.structuredContent).toEqual({ steps: [{ shown_on: 'button', label: 'Split', keys: 'Ctrl+B' }] })
  })

  it("answers the editor's refusal as a tool error naming the variant and its data", async () => {
    const refusal = { variant: 'UnknownCommand', message: "steps[0].anchor.command 'split' is not a command", data: { nearest: ['splitAtPlayhead'] } }
    const ui = { read: async () => REPORT, walkthrough: async () => { throw new EditorUiRefusedError(refusal) } }
    const out = await runShowWalkthrough(ui, undefined, { steps: [{ anchor: { command: 'split' }, text: 'Cut.' }] }) as Res
    expect(out.isError).toBe(true)
    expect(out.structuredContent).toMatchObject({ error: 'UnknownCommand', nearest: ['splitAtPlayhead'] })
  })

  it('refuses as not ready where no editor can be asked', async () => {
    const out = await runShowWalkthrough(undefined, undefined, { steps: [{ anchor: { panel: 'effect' }, text: 'Look here.' }] }) as Res
    expect(out.isError).toBe(true)
    expect(out.structuredContent?.error).toBe('EditorNotReady')
  })
})
