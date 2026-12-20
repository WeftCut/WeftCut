// The walkthrough on screen (`show_walkthrough`, `shared/editorUi.ts`): the
// steps an agent sent and where the user is in them. View state only: nothing
// here reaches the project, its history or a work session, and nothing is
// kept across a reload.
import { create } from "zustand";
import type { WalkthroughStatus, WalkthroughStep } from "../../shared/editorUi";

export interface ShownWalkthrough {
  /// Counts the walkthroughs shown, so a card tells a new one from a new step.
  serial: number;
  client: string;
  steps: readonly WalkthroughStep[];
  index: number;
}

/// TRIAL: both ways of marking a step's subject stay until one is chosen;
/// the other then goes, with this field and the card's switch.
export type WalkthroughMarkStyle = "dim" | "ring";

interface WalkthroughState {
  current: ShownWalkthrough | null;
  /// How the last walkthrough ended; null while one shows or none has.
  ended: WalkthroughStatus | null;
  markStyle: WalkthroughMarkStyle;
}

export const useWalkthroughStore = create<WalkthroughState>(() => ({ current: null, ended: null, markStyle: "dim" }));

let serial = 0;

/// A new walkthrough replaces the one showing.
export function showWalkthrough(client: string, steps: readonly WalkthroughStep[]): void {
  serial += 1;
  useWalkthroughStore.setState({ current: { serial, client, steps, index: 0 }, ended: null });
}

function end(state: "completed" | "dismissed"): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null) return;
  useWalkthroughStore.setState({
    current: null,
    ended: { state, step: current.index + 1, steps: current.steps.length, client: current.client },
  });
}

/// Past the last step the walkthrough is completed.
export function nextWalkthroughStep(): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null) return;
  if (current.index + 1 >= current.steps.length) end("completed");
  else useWalkthroughStore.setState({ current: { ...current, index: current.index + 1 } });
}

export function previousWalkthroughStep(): void {
  const { current } = useWalkthroughStore.getState();
  if (current === null || current.index === 0) return;
  useWalkthroughStore.setState({ current: { ...current, index: current.index - 1 } });
}

export function dismissWalkthrough(): void {
  end("dismissed");
}

export function toggleWalkthroughMarkStyle(): void {
  useWalkthroughStore.setState((s) => ({ markStyle: s.markStyle === "dim" ? "ring" : "dim" }));
}

/// What `project://ui` says of the last walkthrough; null when none was shown.
export function walkthroughStatus(): WalkthroughStatus | null {
  const { current, ended } = useWalkthroughStore.getState();
  if (current === null) return ended;
  return { state: "showing", step: current.index + 1, steps: current.steps.length, client: current.client };
}
