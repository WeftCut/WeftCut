// The example projects as this window sees them (ADR 0204): main's status,
// fetched when the first reader arrives and kept current by its push; the
// opens this window started and how they ended; and the request that brings
// the examples dialog up. Talks to main only through the IPC wrappers. Knows
// nothing of walkthroughs: the walkthrough's place is one more field of the
// record main keeps.
import { useEffect } from "react";
import { create } from "zustand";
import {
  exampleProjectsCancel,
  exampleProjectsOpen,
  exampleProjectsRemoveDownload,
  exampleProjectsStatus,
  exampleProjectsWalkthrough,
  onExampleProjectsChanged,
  type ExampleFailure,
  type ExampleId,
  type ExampleOpenResult,
  type ExampleStatus,
} from "../ipc";
import { beginProjectOpen, cancelProjectOpen, projectNameFromPath } from "../startup/projectOpenOverlayStore";
import { EXAMPLE_FILMS, type ExampleFilmKey } from "./exampleFilms";

/// What went wrong with one example in this window: an open that did not
/// open, or a removal main refused.
export type ExampleProblem = ExampleFailure | { kind: "remove"; message: string };

interface ExampleProjectsState {
  /// Null until main first answers, and when that fetch failed.
  statuses: ExampleStatus[] | null;
  /// Examples whose open this window is waiting on.
  opening: Partial<Record<ExampleId, true>>;
  /// The example clicked last. Main opens only the newest open, so an older
  /// one still downloading will not open by itself.
  latest: ExampleId | null;
  problems: Partial<Record<ExampleId, ExampleProblem>>;
}

export const useExampleProjectsStore = create<ExampleProjectsState>(() => ({
  statuses: null,
  opening: {},
  latest: null,
  problems: {},
}));

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function exampleStatusOf(id: ExampleId): ExampleStatus | null {
  return useExampleProjectsStore.getState().statuses?.find((s) => s.id === id) ?? null;
}

// ---- Status: wired only while something reads it ----

let readers = 0;
let unwire: (() => void) | null = null;

function wire(): () => void {
  let live = true;
  // A push is newer than any fetch still in flight.
  let pushed = false;
  const stop = onExampleProjectsChanged((statuses) => {
    if (!live) return;
    pushed = true;
    useExampleProjectsStore.setState({ statuses });
  });
  // Subscribed first, so nothing said between the fetch and the subscribe is lost.
  void (async () => {
    await stop.catch(() => {});
    let statuses: ExampleStatus[] | null = null;
    try { statuses = await exampleProjectsStatus(); } catch (error) { console.warn("[examples] status", error); }
    if (live && !pushed) useExampleProjectsStore.setState({ statuses });
  })();
  return () => {
    live = false;
    void stop.then((f) => f(), () => {});
  };
}

function retain(): () => void {
  if (readers++ === 0) unwire = wire();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--readers === 0) { unwire?.(); unwire = null; }
  };
}

/// Calls `listener` with every new status list until unsubscribed.
export function subscribeExampleStatuses(listener: (statuses: ExampleStatus[] | null) => void): () => void {
  const release = retain();
  const unsubscribe = useExampleProjectsStore.subscribe((s, prev) => { if (s.statuses !== prev.statuses) listener(s.statuses); });
  return () => { unsubscribe(); release(); };
}

export function useExampleStatuses(): ExampleStatus[] | null {
  useEffect(() => retain(), []);
  return useExampleProjectsStore((s) => s.statuses);
}

// ---- The dialog: one host per surface, opened from anywhere ----

const requestListeners = new Set<(film: ExampleFilmKey) => void>();
const openedListeners = new Set<() => void>();
let dialogsShown = 0;

/// Brings `film`'s dialog up on the surface showing now.
export function showExampleProjects(film: ExampleFilmKey): void {
  for (const listener of requestListeners) listener(film);
}

export function onExampleProjectsRequested(listener: (film: ExampleFilmKey) => void): () => void {
  requestListeners.add(listener);
  return () => { requestListeners.delete(listener); };
}

/// An example this window opened is open; the dialog has done its work.
export function onExampleOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => { openedListeners.delete(listener); };
}

/// Counts the dialog as on screen until the returned release is called.
export function holdExampleDialogShown(): () => void {
  dialogsShown += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    dialogsShown -= 1;
  };
}

// ---- Actions ----

function setOpening(id: ExampleId, on: boolean): void {
  useExampleProjectsStore.setState((s) => {
    const { [id]: _, ...rest } = s.opening;
    return { opening: on ? { ...rest, [id]: true } : rest };
  });
}

function setProblem(id: ExampleId, problem: ExampleProblem | null): void {
  useExampleProjectsStore.setState((s) => {
    const { [id]: _, ...rest } = s.problems;
    return { problems: problem === null ? rest : { ...rest, [id]: problem } };
  });
}

export interface OpenExampleOptions {
  /// Unpack a new copy even when one is recorded.
  fresh?: boolean;
  /// Bring the copy's walkthrough back if the user had closed it.
  reopenWalkthrough?: boolean;
}

/// Opens an example as main decides: the recorded copy, or a new one once the
/// pack is downloaded and checked. Resolves with main's answer, or null when
/// this example's open is already under way. A failure with no dialog on
/// screen brings the dialog up, since that is where it can be tried again.
export async function openExample(id: ExampleId, opts: OpenExampleOptions = {}): Promise<ExampleOpenResult | null> {
  const state = useExampleProjectsStore.getState();
  if (state.opening[id]) return null;
  const fresh = opts.fresh === true;
  const status = exampleStatusOf(id);
  setOpening(id, true);
  setProblem(id, null);
  useExampleProjectsStore.setState({ latest: id });
  // A recorded copy opens at once, as a Recent project does, so it takes the
  // same cover. A new copy downloads and unpacks first; its open announces
  // itself (`project:opened`), as a pack's unpack does.
  const token = !fresh && status?.folder ? beginProjectOpen(projectNameFromPath(status.folder)) : null;
  let result: ExampleOpenResult;
  try {
    if (opts.reopenWalkthrough && status?.folder) {
      // Before the open, so the editor it brings finds the walkthrough open.
      await exampleProjectsWalkthrough(id, status.walkthrough?.step ?? 0, false)
        .catch((error: unknown) => console.warn("[examples] walkthrough", error));
    }
    result = await exampleProjectsOpen(id, fresh);
  } catch (error) {
    result = { outcome: "failed", reason: { kind: "failed", message: message(error) } };
  }
  // Stale once the open announced itself; still current when the copy was
  // the project already open, which announces nothing.
  if (token !== null) cancelProjectOpen(token);
  setOpening(id, false);
  if (useExampleProjectsStore.getState().latest === id) useExampleProjectsStore.setState({ latest: null });
  if (result.outcome === "failed") {
    setProblem(id, result.reason);
    const film = EXAMPLE_FILMS.find((f) => f.finished === id || f.materials === id);
    if (dialogsShown === 0 && film) showExampleProjects(film.key);
  } else if (result.outcome === "opened") {
    for (const listener of openedListeners) listener();
  }
  return result;
}

export function cancelExample(id: ExampleId): void {
  void exampleProjectsCancel(id).catch((error: unknown) => console.warn("[examples] cancel", error));
}

export async function removeExampleDownload(id: ExampleId): Promise<void> {
  setProblem(id, null);
  try {
    await exampleProjectsRemoveDownload(id);
  } catch (error) {
    setProblem(id, { kind: "remove", message: message(error) });
  }
}

/// Stores the walkthrough's place in `id`'s recorded copy.
export function saveExampleWalkthrough(id: ExampleId, step: number, closed: boolean): void {
  void exampleProjectsWalkthrough(id, step, closed).catch((error: unknown) => console.warn("[examples] walkthrough", error));
}
