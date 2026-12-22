// Session state for the full-screen overlay that covers slow project opens and
// the editor's first hydration frame. Owned here rather than in Root or
// StartupScreen so every open path (recents, picker, OS file open, new project,
// agent open) drives one lifecycle without prop-drilling.
import { create } from "zustand";
import { LEGACY_PROJECT_FILE, PROJECT_FILE } from "../../shared/projectFile";

export type ProjectOpenPhase = "idle" | "opening" | "mounting";

interface ProjectOpenOverlayState {
  phase: ProjectOpenPhase;
  projectName: string | null;
  token: number;
}

export const useProjectOpenOverlayStore = create<ProjectOpenOverlayState>(() => ({
  phase: "idle",
  projectName: null,
  token: 0,
}));

/** Marks a project open as in flight and returns its generation token. */
export function beginProjectOpen(projectName: string | null): number {
  const next = useProjectOpenOverlayStore.getState().token + 1;
  const trimmed = projectName?.trim() || null;
  useProjectOpenOverlayStore.setState({
    phase: "opening",
    projectName: trimmed,
    token: next,
  });
  return next;
}

/** Keeps the overlay up after `project_open` succeeds while `<App>` mounts and
 *  hydrates `useProjectStore`. Ignores stale tokens. */
export function handoffProjectOpenToEditor(token: number): void {
  const cur = useProjectOpenOverlayStore.getState();
  if (cur.token !== token || cur.phase !== "opening") return;
  useProjectOpenOverlayStore.setState({ phase: "mounting" });
}

/** Clears an in-flight open that failed, was cancelled, or was already open. */
export function cancelProjectOpen(token: number): void {
  const cur = useProjectOpenOverlayStore.getState();
  if (cur.token !== token) return;
  useProjectOpenOverlayStore.setState({ phase: "idle", projectName: null });
}

/** Signals that the newly mounted editor has hydrated its project and painted. */
export function finishProjectOpenMounting(): void {
  const cur = useProjectOpenOverlayStore.getState();
  if (cur.phase !== "mounting") return;
  useProjectOpenOverlayStore.setState({ phase: "idle", projectName: null });
}

/** Resets the store to idle unconditionally (tests and full session resets). */
export function resetProjectOpenOverlay(): void {
  useProjectOpenOverlayStore.setState({ phase: "idle", projectName: null });
}

/** Derives a human-readable project folder name from a picked project file or
 *  project folder path, handling both POSIX and Windows separators. */
export function projectNameFromPath(filePath: string): string | null {
  const cleaned = filePath.replace(/[\\/]+$/, "");
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1]!;
  const lower = last.toLowerCase();
  if (lower === PROJECT_FILE || lower === LEGACY_PROJECT_FILE) {
    return parts.length >= 2 ? parts[parts.length - 2]! : null;
  }
  return last;
}
