// The materials example's walkthrough (ADR 0204): from trusting the
// project's Motifs and connecting an agent to the cut it leaves, shown while the open project is the recorded materials
// copy, and kept in that copy's record step by step. The one module that knows
// both the examples (`exampleProjectsStore.ts`) and the walkthrough cards
// (`walkthrough/walkthroughStore.ts`); neither knows the other.
import { useEffect } from "react";
import i18n from "../i18n";
import { useAgentActivity } from "../agent/activityStore";
import { subscribeAgentConnections, useAgentConnectionsStore } from "../agent/connectionsStore";
import { openAgentTab } from "../agent/openAgentTab";
import { workspaceDir, type ExampleStatus, type ProjectTrustSummary } from "../ipc";
import { openProjectTrustDialog, useProjectTrust } from "../motifs/projectTrust";
import { promptsIdle, subscribePromptsIdle } from "../prompts/promptQueue";
import { rendererOS, type RendererOS } from "../platform";
import { requestSettings } from "../settings/settingsRequest";
import {
  dismissWalkthrough,
  showWalkthrough,
  useWalkthroughStore,
  type AppWalkthroughStep,
  type WalkthroughEnd,
} from "../walkthrough/walkthroughStore";
import type { AgentActivitySnapshot, AgentConnectionSnapshot } from "../../shared/agent-activity";
import {
  exampleStatusOf,
  openExample,
  saveExampleWalkthrough,
  showExampleProjects,
  subscribeExampleStatuses,
} from "./exampleProjectsStore";
import promptEn from "./prompts/threads.en.md?raw";
import promptZh from "./prompts/threads.zh.md?raw";
import credits from "./prompts/credits.md?raw";

const EXAMPLE = "threads-materials";
/// Who the card says it is from.
export const WALKTHROUGH_CLIENT = "WeftCut";

/// The steps, in order.
const TRUST = 0;
const CONNECT = 1;
const WATCH = 3;

/// A copy reopened at this step or later had an agent cutting it before, so
/// the agent may need telling to pick up where it was.
const RESUME_FROM = WATCH;

const RESUME_PROMPT = {
  zh: "接着把《Threads》剪完：先看看时间线上已经做了什么，别重做。",
  en: "Finish cutting \"Threads\": look at what's already on the timeline first and don't redo it.",
} as const;

/// The prompts are written for one language each; any UI language but
/// Chinese gets the English one.
function promptLanguage(language: string): "zh" | "en" {
  return language.startsWith("zh") ? "zh" : "en";
}

/// What "Copy prompt" puts on the clipboard: the prompt, a blank line, the
/// credits the film's end titles list.
export function examplePrompt(language: string): string {
  const prompt = promptLanguage(language) === "zh" ? promptZh : promptEn;
  return `${prompt.trim()}\n\n${credits.trim()}\n`;
}

export function resumePrompt(language: string): string {
  return RESUME_PROMPT[promptLanguage(language)];
}

/// Whether two spellings name one project folder, as far as the renderer can
/// tell without the file system: separators and trailing ones, and on Windows
/// and macOS the case the volume ignores. Main resolves the real path for the
/// same question (`sameFolder` in `main/state/ts-actor-host.ts`).
export function sameProjectFolder(a: string, b: string, os: RendererOS = rendererOS): boolean {
  const key = (p: string) => {
    let s = os === "windows" ? p.replace(/\\/g, "/") : p;
    s = s.replace(/\/{2,}/g, "/");
    if (s.length > 1) s = s.replace(/\/+$/, "");
    s = s.normalize("NFC");
    return os === "linux" ? s : s.toLowerCase();
  };
  return key(a) === key(b);
}

// ---- What moves a step on: a change, never a state already holding ----

/// Nothing left to trust: trusted already, or no Motif waits.
const trustSettled = (summary: ProjectTrustSummary | null) => summary !== null && (summary.trusted || summary.motifs.length === 0);

/// The project becoming trusted, from this walkthrough's button, the
/// open-time prompt or File › Trust this project.
export function onProjectTrusted(advance: () => void): () => void {
  let before = useProjectTrust.getState().summary?.trusted ?? false;
  return useProjectTrust.subscribe((s) => {
    const now = s.summary?.trusted ?? false;
    if (!before && now) advance();
    before = now;
  });
}

const connectionCount = (snapshot: AgentConnectionSnapshot | null) => snapshot?.connections.length ?? 0;

/// The first agent to connect. A snapshot not yet known counts as none.
export function onAgentConnected(advance: () => void): () => void {
  let before = connectionCount(useAgentConnectionsStore.getState().snapshot);
  return subscribeAgentConnections((snapshot) => {
    const now = connectionCount(snapshot);
    if (before === 0 && now > 0) advance();
    before = now;
  });
}

/// Calls `advance` when `grew` says the project's activity gained something
/// since the step showed. Another project's snapshot (the one the editor is
/// leaving, or the first one fetched) is a new baseline, never a change.
function onActivity<T>(read: (snapshot: AgentActivitySnapshot) => T, grew: (before: T, now: T) => boolean, advance: () => void): () => void {
  const first = useAgentActivity.getState().snapshot;
  let base = first ? { workspace: first.workspace_id, value: read(first) } : null;
  return useAgentActivity.subscribe((s, prev) => {
    const snapshot = s.snapshot;
    if (snapshot === prev.snapshot || snapshot === null) return;
    const value = read(snapshot);
    if (base !== null && base.workspace === snapshot.workspace_id && grew(base.value, value)) {
      advance();
      return;
    }
    base = { workspace: snapshot.workspace_id, value };
  });
}

const hasNew = (before: ReadonlySet<string>, now: ReadonlySet<string>) => [...now].some((id) => !before.has(id));

/// An agent work session starting: the agent took the prompt and began.
export function onWorkSessionStarted(advance: () => void): () => void {
  return onActivity(
    (s) => new Set([...s.sessions.map((x) => x.id), ...(s.session ? [s.session.id] : [])]),
    hasNew,
    advance,
  );
}

/// A tack an agent opened.
export function onAgentTack(advance: () => void): () => void {
  return onActivity((s) => new Set(s.tacks.filter((x) => x.author === "agent").map((x) => x.id)), hasNew, advance);
}

/// The user replying on a tack an agent opened.
export function onUserReply(advance: () => void): () => void {
  return onActivity(
    (s) => new Map(s.tacks.filter((x) => x.author === "agent").map((x) => [x.id, x.replies.filter((r) => r.author === "user").length])),
    (before, now) => [...now].some(([id, replies]) => replies > (before.get(id) ?? 0)),
    advance,
  );
}

// ---- The steps ----

function copy(text: string): void {
  void navigator.clipboard.writeText(text).catch((error: unknown) => console.warn("[examples] copy", error));
}

/// Opens the finished film. Without a copy or a downloaded pack the open
/// downloads first, so the dialog comes up to show it.
function openFinishedFilm(): void {
  const finished = exampleStatusOf("threads-finished");
  void openExample("threads-finished");
  if (finished === null || (finished.folder === null && finished.pack.state !== "cached")) showExampleProjects("threads");
}

export interface ExampleWalkthroughContext {
  /// The copy was reopened past the prompt: the agent may need the resume prompt.
  restored: boolean;
}

export function exampleWalkthroughSteps({ restored }: ExampleWalkthroughContext): AppWalkthroughStep[] {
  const t = i18n.t.bind(i18n);
  const language = () => i18n.resolvedLanguage ?? i18n.language;
  return [
    {
      anchor: null,
      text: t("examples.walkthrough.trust"),
      action: { label: t("examples.walkthrough.trust_action"), run: openProjectTrustDialog },
      advanceWhen: onProjectTrusted,
    },
    {
      anchor: null,
      text: t("examples.walkthrough.connect"),
      action: { label: t("examples.walkthrough.connect_action"), run: () => requestSettings("agent") },
      advanceWhen: onAgentConnected,
    },
    {
      anchor: null,
      text: t("examples.walkthrough.prompt"),
      action: { label: t("examples.walkthrough.prompt_action"), doneLabel: t("examples.walkthrough.copied"), run: () => copy(examplePrompt(language())) },
      detail: { summary: t("examples.walkthrough.prompt_summary"), body: examplePrompt(language()) },
      advanceWhen: onWorkSessionStarted,
    },
    {
      anchor: { panel: "agent" },
      text: restored
        ? `${t("examples.walkthrough.watch")} ${t("examples.walkthrough.watch_resume")}`
        : t("examples.walkthrough.watch"),
      ...(restored && {
        action: { label: t("examples.walkthrough.resume_action"), doneLabel: t("examples.walkthrough.copied"), run: () => copy(resumePrompt(language())) },
      }),
      advanceWhen: onAgentTack,
    },
    {
      anchor: { panel: "agent" },
      text: t("examples.walkthrough.reply"),
      action: { label: t("examples.walkthrough.reply_action"), run: () => openAgentTab("tacks") },
      advanceWhen: onUserReply,
    },
    {
      anchor: null,
      text: t("examples.walkthrough.done"),
      action: { label: t("examples.walkthrough.done_action"), run: openFinishedFilm },
    },
  ];
}

// ---- The controller ----

/// Shows the walkthrough while `openDir` is the recorded materials copy and
/// the user has not closed it, and keeps its place in the record. It waits
/// while another walkthrough shows (an agent's) and comes back after it.
/// Returns the stop, which takes the walkthrough down without recording an
/// end: the project is leaving, not the user.
export function startExampleWalkthrough(openDir: string, os: RendererOS = rendererOS): () => void {
  let stopped = false;
  let shown: readonly AppWalkthroughStep[] | null = null;
  /// The step on screen last, while this project is open.
  let step: number | null = null;
  /// Decided at the first show and kept, so a step the user reaches later
  /// does not make the copy count as reopened.
  let restored: boolean | null = null;
  /// The user ended it here and main has not yet said so: a status pushed in
  /// between still reads it open.
  let endSent = false;

  const mine = () => shown !== null && useWalkthroughStore.getState().current?.steps === shown;

  function show(status: ExampleStatus): void {
    let start = step ?? status.walkthrough?.step ?? 0;
    restored ??= start >= RESUME_FROM;
    if (start === TRUST && trustSettled(useProjectTrust.getState().summary)) start = CONNECT;
    if (start === CONNECT && connectionCount(useAgentConnectionsStore.getState().snapshot) > 0) start = CONNECT + 1;
    const steps = exampleWalkthroughSteps({ restored });
    shown = steps;
    showWalkthrough(WALKTHROUGH_CLIENT, steps, {
      startAt: start,
      collapsible: true,
      onStep: (index) => {
        step = index;
        saveExampleWalkthrough(EXAMPLE, index, false);
      },
      onEnd: (end: WalkthroughEnd) => {
        if (stopped || end === "replaced") return;
        endSent = true;
        saveExampleWalkthrough(EXAMPLE, step ?? 0, true);
      },
    });
  }

  function evaluate(): void {
    if (stopped || mine()) return;
    const status = exampleStatusOf(EXAMPLE);
    if (status === null || status.folder === null || !sameProjectFolder(status.folder, openDir, os)) return;
    if (status.walkthrough?.closed) {
      endSent = false;
      return;
    }
    if (endSent) return;
    // An agent's walkthrough keeps the screen; this one returns after it.
    if (useWalkthroughStore.getState().current !== null) return;
    // After the dialogs the app opens by itself, the trust prompt among them,
    // so the first step knows whether the user trusted the project there
    // (ADR 0205). The trust prompt holds the queue until its read lands.
    if (!promptsIdle() || useProjectTrust.getState().summary === null) return;
    show(status);
  }

  // Held for the life of the project, so the connection count the first step
  // reads is current rather than whatever the last reader left.
  const releaseConnections = subscribeAgentConnections(() => {});
  const stopStatuses = subscribeExampleStatuses(evaluate);
  const stopPrompts = subscribePromptsIdle(evaluate);
  const stopTrust = useProjectTrust.subscribe((s, prev) => {
    if (prev.summary === null && s.summary !== null) evaluate();
  });
  // LANDMINE: after the store's own update, not inside it. The store clears a
  // walkthrough before calling its `onEnd`, so evaluating here would show this
  // one again before its dismissal is recorded.
  const stopWalkthroughs = useWalkthroughStore.subscribe((s, prev) => {
    if (s.current === null && prev.current !== null) queueMicrotask(evaluate);
  });
  evaluate();

  return () => {
    stopped = true;
    stopWalkthroughs();
    stopStatuses();
    stopPrompts();
    stopTrust();
    releaseConnections();
    if (mine()) dismissWalkthrough();
    shown = null;
  };
}

/// Mounted once in the editor: runs the controller for the project open now.
export function useExampleWalkthrough(): void {
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | null = null;
    void workspaceDir().then((dir) => {
      if (!cancelled && dir !== null) stop = startExampleWalkthrough(dir);
    }, (error: unknown) => console.warn("[examples] open folder", error));
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
}
