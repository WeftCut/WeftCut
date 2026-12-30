// The materials example's walkthrough (ADR 0204): trusting the project's
// Motifs, connecting an agent, then the cut in four prompts with the user's
// turns between them (reviewing the changes, answering a tack, tuning the
// line). Shown while the open project is the recorded materials copy, and kept
// in that copy's record step by step. The one module that knows
// both the examples (`exampleProjectsStore.ts`) and the walkthrough cards
// (`walkthrough/walkthroughStore.ts`); neither knows the other.
import { useEffect } from "react";
import i18n from "../i18n";
import { useAgentActivity } from "../agent/activityStore";
import { subscribeAgentConnections, useAgentConnectionsStore } from "../agent/connectionsStore";
import { openAgentTab } from "../agent/openAgentTab";
import { workspaceDir, type ExampleStatus, type ProjectTrustSummary } from "../ipc";
import { acquireReview, useReview } from "../agent/reviewStore";
import { openProjectTrustDialog, useProjectTrust } from "../motifs/projectTrust";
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
import cutEn from "./prompts/threads-1.en.md?raw";
import cutZh from "./prompts/threads-1.zh.md?raw";
import textEn from "./prompts/threads-2.en.md?raw";
import textZh from "./prompts/threads-2.zh.md?raw";
import lineEn from "./prompts/threads-3.en.md?raw";
import lineZh from "./prompts/threads-3.zh.md?raw";
import finishEn from "./prompts/threads-4.en.md?raw";
import finishZh from "./prompts/threads-4.zh.md?raw";
import credits from "./prompts/credits.md?raw";

const EXAMPLE = "threads-materials";
/// Who the card says it is from.
export const WALKTHROUGH_CLIENT = "WeftCut";

/// The steps, in order; the four prompts go out at `SEGMENT_STEPS`.
const TRUST = 0;
const CONNECT = 1;
export const SEGMENT_STEPS = [2, 4, 6, 8] as const;

/// A copy reopened past the first prompt had an agent cutting it before, and
/// the agent asked next may not know: every prompt then starts by saying so.
const RESUME_FROM = SEGMENT_STEPS[0] + 1;

const RESUME_LINE = {
  zh: "接着剪《Threads》：先看看时间线上已经做了什么，别重做。",
  en: "We're continuing the cut of \"Threads\": look at what's already on the timeline first and don't redo it.",
} as const;

const SEGMENTS = {
  zh: [cutZh, textZh, lineZh, finishZh],
  en: [cutEn, textEn, lineEn, finishEn],
} as const;

/// The prompts are written for one language each; any UI language but
/// Chinese gets the English one.
function promptLanguage(language: string): "zh" | "en" {
  return language.startsWith("zh") ? "zh" : "en";
}

/// What a segment's "Copy prompt" puts on the clipboard: the prompt (0 to 3),
/// after the resume line on a reopened copy. The last one ends with the
/// credits the film's end titles list.
export function examplePrompt(language: string, segment: number, restored = false): string {
  const lang = promptLanguage(language);
  const parts = [SEGMENTS[lang][segment]!.trim()];
  if (restored) parts.unshift(RESUME_LINE[lang]);
  if (segment === SEGMENTS[lang].length - 1) parts.push(credits.trim());
  return `${parts.join("\n\n")}\n`;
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

/// An agent connecting that was not connected when the step showed, whatever
/// else stays connected. The first snapshot known is the baseline.
export function onAgentConnected(advance: () => void): () => void {
  const ids = (snapshot: AgentConnectionSnapshot) => new Set(snapshot.connections.map((c) => c.id));
  const first = useAgentConnectionsStore.getState().snapshot;
  let before = first ? ids(first) : null;
  return subscribeAgentConnections((snapshot) => {
    if (snapshot === null) return;
    const now = ids(snapshot);
    if (before !== null && hasNew(before, now)) {
      advance();
      return;
    }
    before = now;
  });
}

const hasNew = (before: ReadonlySet<string>, now: ReadonlySet<string>) => [...now].some((id) => !before.has(id));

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

/// An agent work session ending: the agent finished what the prompt asked and
/// stopped for the user.
export function onWorkSessionEnded(advance: () => void): () => void {
  return onActivity(
    (s) => new Set([...s.sessions, ...(s.session ? [s.session] : [])].filter((x) => x.ended_at !== null).map((x) => x.id)),
    hasNew,
    advance,
  );
}

/// The user replying on a tack an agent opened.
export function onUserReply(advance: () => void): () => void {
  return onActivity(
    (s) => new Map(s.tacks.filter((x) => x.author === "agent").map((x) => [x.id, x.replies.filter((r) => r.author === "user").length])),
    (before, now) => [...now].some(([id, replies]) => replies > (before.get(id) ?? 0)),
    advance,
  );
}

/// The user approving changes: the review baseline moving on (ADR 0197). A
/// revert leaves it where it was. Holds the review view while the step shows.
export function onChangesApproved(advance: () => void): () => void {
  const release = acquireReview();
  let base = useReview.getState().view?.version ?? null;
  const stop = useReview.subscribe((s) => {
    const now = s.view?.version ?? null;
    if (now === null) return;
    if (base !== null && now.session === base.session && now.baseline_revision > base.baseline_revision) {
      advance();
      return;
    }
    base = now;
  });
  return () => {
    stop();
    release();
  };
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
  /// The copy was reopened past the first prompt: the prompts say to pick up
  /// the cut already there.
  restored: boolean;
}

export function exampleWalkthroughSteps({ restored }: ExampleWalkthroughContext): AppWalkthroughStep[] {
  const t = i18n.t.bind(i18n);
  const language = () => i18n.resolvedLanguage ?? i18n.language;
  const segment = (index: number): AppWalkthroughStep => {
    const n = index + 1;
    return {
      anchor: null,
      text: t(`examples.walkthrough.segment_${n}`),
      action: {
        label: t("examples.walkthrough.prompt_action", { n }),
        doneLabel: t("examples.walkthrough.copied"),
        run: () => copy(examplePrompt(language(), index, restored)),
      },
      detail: { summary: t("examples.walkthrough.prompt_summary"), body: examplePrompt(language(), index, restored) },
      advanceWhen: onWorkSessionEnded,
      doneText: t(`examples.walkthrough.segment_${n}_done`),
    };
  };
  return [
    {
      anchor: null,
      text: t("examples.walkthrough.trust"),
      action: { label: t("examples.walkthrough.trust_action"), run: openProjectTrustDialog },
      advanceWhen: onProjectTrusted,
      doneText: t("examples.walkthrough.trust_done"),
    },
    {
      anchor: null,
      text: t("examples.walkthrough.connect"),
      action: { label: t("examples.walkthrough.connect_action"), run: () => requestSettings("agent") },
      advanceWhen: onAgentConnected,
      doneText: t("examples.walkthrough.connect_done"),
    },
    segment(0),
    {
      anchor: { panel: "agent" },
      text: t("examples.walkthrough.review"),
      action: { label: t("examples.walkthrough.review_action"), run: () => openAgentTab("changes") },
      advanceWhen: onChangesApproved,
      doneText: t("examples.walkthrough.review_done"),
    },
    segment(1),
    {
      anchor: { panel: "agent" },
      text: t("examples.walkthrough.reply"),
      action: { label: t("examples.walkthrough.reply_action"), run: () => openAgentTab("tacks") },
      advanceWhen: onUserReply,
      doneText: t("examples.walkthrough.reply_done"),
    },
    segment(2),
    {
      anchor: null,
      text: t("examples.walkthrough.tune"),
    },
    segment(3),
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
    // Over the dialogs, the trust prompt among them (ADR 0205), once the
    // project's trust is read: the first step shows only while it is undecided.
    if (useProjectTrust.getState().summary === null) return;
    show(status);
  }

  // Held for the life of the project, so the connection count the first step
  // reads is current rather than whatever the last reader left.
  const releaseConnections = subscribeAgentConnections(() => {});
  const stopStatuses = subscribeExampleStatuses(evaluate);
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
