// `show_walkthrough` and `project://ui` / `read_project { view: "ui" }` over
// the MCP surface: both are the editor's to answer, the read is one record as
// a tool and as a resource, and every refusal names its cause.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { handleCallTool, handleReadResource } from './server'
import { EditorUi } from './editorUi'
import { createActor } from '../state/actor'
import { groupedProject } from '../state/__tests__/fixtures/project'
import { WALKTHROUGH_MAX_STEPS, WALKTHROUGH_TEXT_LIMIT, type EditorUiAsk, type EditorUiRefusal, type EditorUiReport, type WalkthroughShown } from '../../shared/editorUi'

const RUST_CATALOG = readFileSync('fixtures/mcp/rust-catalog-snapshot.json', 'utf8')

const REPORT: EditorUiReport = {
  view: 'editor', language: 'en-US',
  panels: [{ panel: 'effect', label: 'Effects', visible: false }],
  commands: [{ command: 'splitAtPlayhead', label: 'Split at playhead', keys: 'Ctrl+B', button: true, menu: 'Edit', panels: ['timeline'] }],
  walkthrough: null,
}

type Answer = EditorUiReport | WalkthroughShown | { refusal: EditorUiRefusal } | null

/** A host whose editor answers each ask with `editor(ask)` (null for a window
 *  that is gone), wired the way the app wires it. */
function host(editor: (ask: EditorUiAsk) => Answer, opened = true) {
  const { p, idGen, innerId } = groupedProject()
  const actor = createActor({ initial: p, idGen, clock: () => '<TS>' })
  const asked: EditorUiAsk[] = []
  const ui = new EditorUi({
    ask: (m) => {
      const answer = editor(m.ask)
      if (answer === null) return false
      asked.push(m.ask)
      queueMicrotask(() => ui.answer('refusal' in answer ? { request_id: m.request_id, refusal: answer.refusal } : { request_id: m.request_id, result: answer }))
      return true
    },
  })
  const ts = {
    actor,
    mcpCall: (name: string, argsJson: string) => actor.mcpCall(name, argsJson),
    openedProject: () => (opened ? { dir: '/home/u/film' } : null),
    editorUi: { read: () => ui.read(), walkthrough: (client: string, steps: never) => ui.walkthrough(client, steps) },
    motifTool: () => [], handleInvoke: async () => null, start: () => {}, stop: () => {},
  } as any
  const backend = { mcpCallTool: async () => { throw new Error('rust must not be called') }, mcpReadResource: async () => { throw new Error('rust must not be called') }, mcpCatalog: async () => RUST_CATALOG } as any
  return { innerId, asked, ts, backend }
}

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }
const step = (anchor: Record<string, unknown>, text = 'Do this.') => ({ anchor, text })

describe('the interface read', () => {
  it('answers the same record as a tool and as a resource', async () => {
    const h = host(() => REPORT)
    const tool = await handleCallTool(h.backend, () => h.ts, 'read_project', { view: 'ui' }) as Res
    expect(tool.isError).toBeFalsy()
    const res = await handleReadResource(h.backend, () => h.ts, 'project://ui') as { contents: Array<{ text: string }> }
    expect(JSON.parse(res.contents[0]!.text)).toEqual(REPORT)
    expect(JSON.parse(tool.content[0]!.text)).toEqual(REPORT)
    expect(h.asked).toEqual([{ kind: 'read' }, { kind: 'read' }])
  })

  it('is refused with NoProjectOpen on the start screen, without asking the editor', async () => {
    const editor = vi.fn(() => null)
    const h = host(editor, false)
    const tool = await handleCallTool(h.backend, () => h.ts, 'read_project', { view: 'ui' }) as Res
    expect(tool.structuredContent).toMatchObject({ error: 'NoProjectOpen' })
    await expect(handleReadResource(h.backend, () => h.ts, 'project://ui')).rejects.toThrow(/No project is open/)
    expect(editor).not.toHaveBeenCalled()
  })

  it('is refused with EditorNotReady when the editor window is gone, or the host has no editor', async () => {
    const h = host(() => null)
    const gone = await handleCallTool(h.backend, () => h.ts, 'read_project', { view: 'ui' }) as Res
    expect(gone.structuredContent).toMatchObject({ code: 'invalid_request', error: 'EditorNotReady' })
    await expect(handleReadResource(h.backend, () => h.ts, 'project://ui')).rejects.toMatchObject({ data: { error: 'EditorNotReady' } })
    delete h.ts.editorUi
    const none = await handleCallTool(h.backend, () => h.ts, 'read_project', { view: 'ui' }) as Res
    expect(none.structuredContent).toMatchObject({ error: 'EditorNotReady' })
  })
})

describe('show_walkthrough', () => {
  it('hands the editor the steps under the calling client and answers how each was shown', async () => {
    const shown: WalkthroughShown = { steps: [{ shown_on: 'button', label: 'Split at playhead', keys: 'Ctrl+B' }, { shown_on: 'card', label: 'Effects' }] }
    const h = host(() => shown)
    const out = await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', { steps: [step({ command: 'splitAtPlayhead' }, ' Cut here. '), step({ panel: 'effect' })] }, undefined, undefined, undefined, 'claude-code') as Res
    expect(out.isError).toBeFalsy()
    expect(JSON.parse(out.content[0]!.text)).toEqual(shown)
    expect(h.asked).toEqual([{ kind: 'walkthrough', client: 'claude-code', steps: [step({ command: 'splitAtPlayhead' }, 'Cut here.'), step({ panel: 'effect' })] }])
  })

  it('takes a step without an anchor, which reaches the editor pointing at nothing', async () => {
    const h = host(() => ({ steps: [{ shown_on: 'card' }] }))
    const out = await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', { steps: [{ text: 'Pick a preset, then press Export.' }] }) as Res
    expect(out.isError).toBeFalsy()
    expect(h.asked).toEqual([{ kind: 'walkthrough', client: expect.any(String), steps: [{ anchor: null, text: 'Pick a preset, then press Export.' }] }])
  })

  it('commits nothing: the project and its history are what they were', async () => {
    const h = host(() => ({ steps: [{ shown_on: 'layer' }] }))
    const before = h.ts.actor.snapshot()
    const len = h.ts.actor.historyStatus().len
    await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', { steps: [step({ layer_id: h.innerId })] })
    expect(h.ts.actor.snapshot()).toBe(before)
    expect(h.ts.actor.historyStatus().len).toBe(len)
  })

  it("answers the editor's refusal of an anchor it does not have, with the nearest ids", async () => {
    const h = host(() => ({ refusal: { variant: 'UnknownCommand', message: "steps[0].anchor.command 'split' is not a command of this app", data: { command: 'split', nearest: ['splitAtPlayhead'] } } }))
    const out = await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', { steps: [step({ command: 'split' })] }) as Res
    expect(out.isError).toBe(true)
    expect(out.structuredContent).toMatchObject({ code: 'invalid_request', error: 'UnknownCommand', nearest: ['splitAtPlayhead'] })
    expect(out.content[0]!.text).toContain("'split' is not a command")
  })

  it('refuses malformed steps before the editor is asked', async () => {
    const editor = vi.fn(() => ({ steps: [] }))
    const h = host(editor)
    const bad: Array<Record<string, unknown>> = [
      {},
      { steps: [] },
      { steps: [step({})] },
      { steps: [step({ command: 'splitAtPlayhead', panel: 'effect' })] },
      { steps: [step({ selector: '.weft-quick-action' })] },
      { steps: [step({ layer_id: 'not-a-uuid' })] },
      { steps: [step({ command: 'splitAtPlayhead' }, '   ')] },
      { steps: [step({ command: 'splitAtPlayhead' }, 'x'.repeat(WALKTHROUGH_TEXT_LIMIT + 1))] },
      { steps: Array.from({ length: WALKTHROUGH_MAX_STEPS + 1 }, () => step({ panel: 'effect' })) },
      { steps: [{ ...step({ panel: 'effect' }), run: true }] },
      { steps: [{ anchor: 'effect', text: 'Do this.' }] },
    ]
    for (const args of bad) {
      const out = await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', args) as Res
      expect(out.structuredContent, JSON.stringify(args).slice(0, 80)).toMatchObject({ code: 'invalid_params' })
    }
    expect(editor).not.toHaveBeenCalled()
  })

  it('is refused with NoProjectOpen on the start screen', async () => {
    const h = host(() => ({ steps: [] }), false)
    const out = await handleCallTool(h.backend, () => h.ts, 'show_walkthrough', { steps: [step({ panel: 'effect' })] }) as Res
    expect(out.structuredContent).toMatchObject({ error: 'NoProjectOpen' })
    expect(h.asked).toEqual([])
  })
})
