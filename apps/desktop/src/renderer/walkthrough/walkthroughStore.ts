// The walkthrough on screen: the steps an agent sent (`show_walkthrough`,
// `shared/editorUi.ts`) or the app itself showed, and where the user is in
// them. View state only: nothing here reaches the project, its history or a
// work session, and nothing is kept across a reload; a caller that wants a
// walkthrough to outlive one keeps it through the options' callbacks.
import { create } from "zustand";
import type { WalkthroughStatus, WalkthroughStep } from "../../shared/editorUi";

/// A step the app itself shows. The extra fields never reach MCP: an agent's
/// steps are plain `WalkthroughStep`s and draw as they always have.
export interface AppWalkthroughStep extends WalkthroughStep {
  /// One more button on the card, under the step's text. With `doneLabel`,
  /// the button says that for a moment after `run`, then its label again.
  action?: { label: string; run(): void; doneLabel?: string | undefined } | undefined;
  /// A block under the text, folded to its summary; the body may be long
  /// preformatted text and scrolls inside the card.
  detail?: { summary: string; body: string } | undefined;
  /// Subscribed when the step shows, unsubscribed when the user leaves it or
  /// the walkthrough ends; calling `advance` moves on to the next step. It is
  /// subscribed again when Back returns to the step, so one that calls
  /// `advance` from inside the subscribe (its condition already holds)
  /// bounces Back forward.
  advanceWhen?: ((advance: () => void) => () => void) | undefined;
}

/// How a walkthrough left the screen: `replaced` when another one took its place.
export type WalkthroughEnd = "completed" | "dismissed" | "replaced";

export interface WalkthroughOptions {
  /// The step to show first; clamped to the steps there are.
  startAt?: number | undefined;
  /// Each step as it shows, the first one included.
  onStep?: ((index: number) => void) | undefined;
  onEnd?: ((state: WalkthroughEnd) => void) | undefined;
  /// The card can fold to a small pill and back.
  collapsible?: boolean | undefined;
  /// Starts folded; ignored unless `collapsible`.
  collapsed?: boolean | undefined;
  /// The user folded or unfolded the card.
  onCollapse?: ((collapsed: boolean) => void) | undefined;
}

export interface ShownWalkthrough {
  /// Counts the walkthroughs shown, so a card tells a new one from a new step.
  serial: number;
  client: string;
  steps: readonly AppWalkthroughStep[];
  index: number;
  collapsible: boolean;
  collapsed: boolean;
}

interface WalkthroughState {
  current: ShownWalkthrough | null;
  /// How the last walkthrough ended; null while one shows or none has.
  ended: WalkthroughStatus | null;
}

export const useWalkthroughStore = create<WalkthroughState>(() => ({ current: null, ended: null }));

let serial = 0;
/// The showing walkthrough's callbacks. Kept out of the store: nothing draws them.
let options: WalkthroughOptions = {};
/// The showing step's `advanceWhen` subscription. `left` marks one whose step
/// was left before its subscribe returned (it advanced at once), so the
/// unsubscribe it then hands back runs straight away.
let watching: { stop: (() => void) | null; left: boolean } | null = null;

function leaveStep(): void {
  const w = watching;
  if (w === null) return;
  watching = null;
  w.left = true;
  w.stop?.();
}

function enterStep(): void {
  leaveStep();
  const { current } = useWalkthroughStore.getState();
  if (current === null) return;
  options.onStep?.(current.index);
  const advanceWhen = current.steps[current.index]?.advanceWhen;
  if (advanceWhen === undefined) return;
  const mine: NonNullable<typeof watching> = { stop: null, left: false };
  watching = mine;
  const stop = advanceWhen(() => {
    if (watching === mine) nextWalkthroughStep();
  });
  if (mine.left) stop();
  else mine.stop = stop;
}

/// A new walkthrough replaces the one showing.
export function showWalkthrough(client: string, steps: readonly AppWalkthroughStep[], opts: WalkthroughOptions = {}): void {
  if (steps.length === 0) return;
  const replaced = useWalkthroughStore.getState().current !== null ? options : null;
  leaveStep();
  serial += 1;
  options = opts;
  const index = Math.max(0, Math.min(steps.length - 1, Math.trunc(opts.startAt ?? 0)));
  const collapsible = opts.collapsible === true;
  useWalkthroughStore.setState({
    current: { serial, client, steps, index, collapsible, collapsed: collapsible && opts.collapsed === true },
    ended: null,
  });
  replaced?.onEnd?.("replaced");
  enterStep();
}

function end(state: "completed" | "dismissed"): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null) return;
  leaveStep();
  const { onEnd } = options;
  options = {};
  useWalkthroughStore.setState({
    current: null,
    ended: { state, step: current.index + 1, steps: current.steps.length, client: current.client },
  });
  onEnd?.(state);
}

/// Past the last step the walkthrough is completed.
export function nextWalkthroughStep(): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null) return;
  if (current.index + 1 >= current.steps.length) {
    end("completed");
    return;
  }
  useWalkthroughStore.setState({ current: { ...current, index: current.index + 1 } });
  enterStep();
}

export function previousWalkthroughStep(): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null || current.index === 0) return;
  useWalkthroughStore.setState({ current: { ...current, index: current.index - 1 } });
  enterStep();
}

export function dismissWalkthrough(): void {
  end("dismissed");
}

/// Folds the card to its pill or unfolds it; a walkthrough shown without
/// `collapsible` stays as it is.
export function setWalkthroughCollapsed(collapsed: boolean): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null || !current.collapsible || current.collapsed === collapsed) return;
  useWalkthroughStore.setState({ current: { ...current, collapsed } });
  options.onCollapse?.(collapsed);
}

/// What `project://ui` says of the last walkthrough; null when none was shown.
export function walkthroughStatus(): WalkthroughStatus | null {
  const { current, ended } = useWalkthroughStore.getState();
  if (current === null) return ended;
  return { state: "showing", step: current.index + 1, steps: current.steps.length, client: current.client };
}
