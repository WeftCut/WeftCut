// What an agent asks of the editor's own interface: the `project://ui` read
// (which controls exist and where they show) and `show_walkthrough` (step
// cards pointing at them). Main asks, the editor window answers
// (`main/mcp/editorUi.ts`, `renderer/walkthrough/`); nothing travels between
// asks.
//
// Anchors are names the product owns (a command id, a panel kind, a layer or
// track id), never a selector: the same step must resolve in any shell that
// draws these controls.

/** Main → editor: answer this ask now. */
export const EDITOR_UI_ASK_EVENT = 'editor_ui:ask'
/** Editor → main: the answer to one `EDITOR_UI_ASK_EVENT`. */
export const EDITOR_UI_ANSWER = 'editor_ui_answer'

export const WALKTHROUGH_MAX_STEPS = 12
export const WALKTHROUGH_TEXT_LIMIT = 400

/** Exactly one key. */
export type WalkthroughAnchor =
  | { command: string }
  | { panel: string }
  | { layer_id: string }
  | { track_id: string }

export const WALKTHROUGH_ANCHOR_KEYS = ['command', 'panel', 'layer_id', 'track_id'] as const

export interface WalkthroughStep {
  /** Null points at nothing: a step inside a dialog, whose parts have no
   *  name yet, shows as its card alone. */
  anchor: WalkthroughAnchor | null
  text: string
}

/** What stood for a step on screen when it was resolved. `card` is nothing:
 *  the step's card alone carries it. A command shows on its `button`, else on
 *  the `panel` its key works in. */
export type WalkthroughShownOn = 'button' | 'panel' | 'layer' | 'track' | 'card'

export interface WalkthroughStepShown {
  shown_on: WalkthroughShownOn
  /** The name the card draws: the command's or the panel's, in the app's language. */
  label?: string
  /** The command's key as the user has it bound, as the app displays it. */
  keys?: string
}

export interface WalkthroughShown {
  steps: WalkthroughStepShown[]
}

/** How the last walkthrough stands. `step` counts from 1. */
export interface WalkthroughStatus {
  state: 'showing' | 'completed' | 'dismissed'
  step: number
  steps: number
  client: string
}

export interface EditorUiCommand {
  command: string
  label: string
  /** The first key bound to it, as displayed; null when unbound or keyless. */
  keys: string | null
  /** Whether a button for it is on screen now. */
  button: boolean
  /** The menu that lists it, by its title; null when none does. */
  menu: string | null
  /** The panels whose focus arms its key; absent when the key works anywhere. */
  panels?: string[]
}

export interface EditorUiPanel {
  panel: string
  label: string
  visible: boolean
}

export interface EditorUiReport {
  /** Which layout the window shows. The agent view has no timeline or tools. */
  view: 'editor' | 'agent'
  language: string
  panels: EditorUiPanel[]
  commands: EditorUiCommand[]
  walkthrough: WalkthroughStatus | null
}

export type EditorUiAsk =
  | { kind: 'read' }
  | { kind: 'walkthrough'; client: string; steps: WalkthroughStep[] }

export interface EditorUiAskMessage {
  request_id: string
  ask: EditorUiAsk
}

/** Why the editor would not do what was asked, in the tool-refusal shape. */
export interface EditorUiRefusal {
  variant: string
  message: string
  data?: Record<string, unknown>
}

export type EditorUiAnswerMessage =
  | { request_id: string; result: EditorUiReport | WalkthroughShown }
  | { request_id: string; refusal: EditorUiRefusal }
