// The materials example's walkthrough (ADR 0204): trusting the project's
// Motifs, connecting an agent, the one prompt that cuts the whole film, then
// the Agent panel's tabs the user works in while and after the agent cuts.
// The agent's run takes far longer than the walkthrough, so no step waits on
// it. Shown
// while the open project is the recorded materials copy, and kept in that
// copy's record step by step. The one module that knows both the examples
// (`exampleProjectsStore.ts`) and the walkthrough cards
// (`walkthrough/walkthroughStore.ts`); neither knows the other.
import { useEffect } from "react";
import i18n from "../i18n";
import type { AgentPanelTab } from "../agent/activityStore";
import { subscribeAgentConnections, useAgentConnectionsStore } from "../agent/connectionsStore";
import { openAgentTab } from "../agent/openAgentTab";
import { workspaceDir, type ExampleStatus, type ProjectTrustSummary } from "../ipc";
import { openProjectTrustDialog, useProjectTrust } from "../motifs/projectTrust";
import { rendererOS, type RendererOS } from "../platform";
import { requestSettings } from "../settings/settingsRequest";
import {
  dismissWalkthrough,
  rewordWalkthrough,
  showWalkthrough,
  useWalkthroughStore,
  type AppWalkthroughStep,
  type WalkthroughEnd,
} from "../walkthrough/walkthroughStore";
import type { AgentConnectionSnapshot } from "../../shared/agent-activity";
import { exampleStatusOf, saveExampleWalkthrough, subscribeExampleStatuses } from "./exampleProjectsStore";
import promptEn from "./prompts/threads.en.md?raw";
import promptZh from "./prompts/threads.zh.md?raw";
import credits from "./prompts/credits.md?raw";

const EXAMPLE = "threads-materials";
/// Who the card says it is from.
export const WALKTHROUGH_CLIENT = "WeftCut";

/// The steps, in order: trust, connect, the prompt, then one per Agent
/// panel tab.
const TRUST = 0;
const CONNECT = 1;
export const PROMPT_STEP = 2;
const TABS: readonly AgentPanelTab[] = ["activity", "tacks", "changes"];

const PROMPTS = { zh: promptZh, en: promptEn } as const;

/// The prompts are written for one language each; any UI language but
/// Chinese gets the English one.
function promptLanguage(language: string): "zh" | "en" {
  return language.startsWith("zh") ? "zh" : "en";
}

/// What "Copy prompt" puts on the clipboard: the prompt, then the credits
/// the film's end titles list.
export function examplePrompt(language: string): string {
  return `${PROMPTS[promptLanguage(language)].trim()}\n\n${credits.trim()}\n`;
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

// ---- The steps ----

function copy(text: string): void {
  void navigator.clipboard.writeText(text).catch((error: unknown) => console.warn("[examples] copy", error));
}

export function exampleWalkthroughSteps(): AppWalkthroughStep[] {
  const t = i18n.t.bind(i18n);
  const language = () => i18n.resolvedLanguage ?? i18n.language;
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
    {
      anchor: null,
      text: t("examples.walkthrough.prompt"),
      action: {
        label: t("examples.walkthrough.prompt_action"),
        doneLabel: t("examples.walkthrough.copied"),
        run: () => copy(examplePrompt(language())),
      },
      detail: { summary: t("examples.walkthrough.prompt_summary"), body: examplePrompt(language()) },
    },
    ...TABS.map((tab): AppWalkthroughStep => ({
      anchor: { panel: "agent" },
      text: t(`examples.walkthrough.tab_${tab}`),
      onShow: () => openAgentTab(tab),
    })),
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
  /// The user ended it here and main has not yet said so: a status pushed in
  /// between still reads it open.
  let endSent = false;

  const mine = () => shown !== null && useWalkthroughStore.getState().current?.steps === shown;

  function show(status: ExampleStatus): void {
    let start = step ?? status.walkthrough?.step ?? 0;
    if (start === TRUST && trustSettled(useProjectTrust.getState().summary)) start = CONNECT;
    if (start === CONNECT && connectionCount(useAgentConnectionsStore.getState().snapshot) > 0) start = CONNECT + 1;
    const steps = exampleWalkthroughSteps();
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

  // The cards' text is read when they show; a language change rewords them.
  const onLanguage = () => {
    if (!mine()) return;
    shown = exampleWalkthroughSteps();
    rewordWalkthrough(shown);
  };
  i18n.on("languageChanged", onLanguage);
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
    i18n.off("languageChanged", onLanguage);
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
