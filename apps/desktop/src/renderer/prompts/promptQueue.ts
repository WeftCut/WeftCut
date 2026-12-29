// The one queue for dialogs the app opens on its own (ADR 0205): one shows at
// a time, in `PROMPT_ORDER`, and none shows while a modal is open or the
// splash or the project-open overlay covers the window. What the user opens
// does not queue. The modal stack is `components/modalStack.ts`.
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { modalOpen, subscribeModals } from "../components/modalStack";

/// Who goes first when several wait: what went wrong last time, then what
/// changed in the app, then what the open project asks, then an export an
/// agent started.
const PROMPT_ORDER = ["previous-session", "release-notes", "project-trust", "export-panel"] as const;

export type PromptKind = (typeof PROMPT_ORDER)[number];

interface Entry {
  kind: PromptKind;
  show: () => void;
  arrival: number;
}

let arrivals = 0;
let waiting: Entry[] = [];
let showing: Entry | null = null;
let holds = 0;
let idle = true;
const idleListeners = new Set<(idle: boolean) => void>();

function first(a: Entry, b: Entry): Entry {
  const rank = PROMPT_ORDER.indexOf(a.kind) - PROMPT_ORDER.indexOf(b.kind);
  return rank < 0 || (rank === 0 && a.arrival < b.arrival) ? a : b;
}

function settle(): void {
  if (!showing && holds === 0 && !modalOpen() && waiting.length > 0) {
    const next = waiting.reduce(first);
    waiting = waiting.filter((e) => e !== next);
    showing = next;
    next.show();
  }
  const now = !showing && waiting.length === 0 && holds === 0 && !modalOpen();
  if (now === idle) return;
  idle = now;
  for (const listener of [...idleListeners]) listener(now);
}

// A modal closing is what lets the next prompt show, including the one the
// last prompt opened.
subscribeModals(settle);

export interface PromptHandle {
  /// The prompt closed, or no longer needs to show: the next one may. Safe to
  /// call more than once.
  done(): void;
}

/// Asks for a turn. `show` runs once, when the turn comes; the handle is
/// called when the dialog it opened closes, or to withdraw a prompt still
/// waiting.
export function enqueuePrompt(kind: PromptKind, show: () => void): PromptHandle {
  const entry: Entry = { kind, show, arrival: ++arrivals };
  waiting = [...waiting, entry];
  settle();
  return {
    done() {
      if (showing === entry) showing = null;
      else waiting = waiting.filter((e) => e !== entry);
      settle();
    },
  };
}

/// Keeps every prompt waiting until the returned release is called: the
/// splash and the project-open overlay cover what a prompt would ask about,
/// and a prompt still reading whether to ask holds its place this way.
export function holdPrompts(): () => void {
  holds++;
  settle();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    settle();
  };
}

/// Holds the queue while `active`. A layout effect, so a cover mounted in the
/// same commit as a prompt holds before the prompt's turn is asked for.
export function usePromptHold(active: boolean): void {
  useLayoutEffect(() => (active ? holdPrompts() : undefined), [active]);
}

/// Waits for a turn while `wanted`, and gives it back when `wanted` turns
/// false or the caller unmounts (a project closed under its prompt). True
/// while the caller's dialog may show.
export function usePromptTurn(kind: PromptKind, wanted: boolean): boolean {
  const [turn, setTurn] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    const handle = enqueuePrompt(kind, () => setTurn(true));
    return () => {
      handle.done();
      setTurn(false);
    };
  }, [kind, wanted]);
  return wanted && turn;
}

/// True when no prompt shows or waits and nothing holds the queue: what an
/// app walkthrough waits for before it starts.
export function promptsIdle(): boolean {
  return idle;
}

export function subscribePromptsIdle(listener: (idle: boolean) => void): () => void {
  idleListeners.add(listener);
  return () => idleListeners.delete(listener);
}

export function usePromptsIdle(): boolean {
  return useSyncExternalStore(subscribePromptsIdle, promptsIdle);
}
