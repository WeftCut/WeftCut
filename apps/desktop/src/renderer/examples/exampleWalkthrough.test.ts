// @vitest-environment jsdom
//
// The materials' walkthrough: it shows for the recorded copy only, over the
// app's own dialogs, starts where the record says, keeps its place there,
// speaks the UI's language, never waits on the agent's run, and a step that
// waits moves on when something changes, never on what already holds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExampleStatus, ProjectTrustSummary } from "../ipc";
import type { AgentConnection } from "../../shared/agent-activity";

const ipc = vi.hoisted(() => ({
  exampleProjectsStatus: vi.fn(),
  exampleProjectsOpen: vi.fn(),
  exampleProjectsWalkthrough: vi.fn(async () => {}),
  onExampleProjectsChanged: vi.fn(async () => () => {}),
}));
vi.mock("../ipc", async (importActual) => ({ ...(await importActual<typeof import("../ipc")>()), ...ipc }));
// The connection store's own fetch never answers: the tests set what main said.
vi.mock("@/bridge/events", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/bridge/ipc", () => ({ invoke: vi.fn(() => new Promise(() => {})), invokeRaw: vi.fn(() => new Promise(() => {})) }));
const agentTab = vi.hoisted(() => ({ openAgentTab: vi.fn() }));
vi.mock("../agent/openAgentTab", () => agentTab);

import i18n from "../i18n";
import { useAgentConnectionsStore } from "../agent/connectionsStore";
import { useSettingsRequest } from "../settings/settingsRequest";
import {
  dismissWalkthrough,
  nextWalkthroughStep,
  previousWalkthroughStep,
  SETTLED_MS,
  showWalkthrough,
  useWalkthroughStore,
} from "../walkthrough/walkthroughStore";
import { useProjectTrust } from "../motifs/projectTrust";
import { holdPrompts } from "../prompts/promptQueue";
import { useExampleProjectsStore } from "./exampleProjectsStore";
import {
  examplePrompt,
  exampleWalkthroughSteps,
  onAgentConnected,
  onProjectTrusted,
  PROMPT_STEP,
  sameProjectFolder,
  startExampleWalkthrough,
  WALKTHROUGH_CLIENT,
} from "./exampleWalkthrough";
import { exampleFilm } from "./exampleFilms";
import promptEn from "./prompts/threads.en.md?raw";
import promptZh from "./prompts/threads.zh.md?raw";
import credits from "./prompts/credits.md?raw";

const FOLDER = "/home/u/Documents/Threads materials";

function statuses(materials: Partial<ExampleStatus> = {}): ExampleStatus[] {
  return [
    { id: "threads-finished", bytes: 1, pack: { state: "absent" }, folder: null, walkthrough: null },
    { id: "threads-materials", bytes: 1, pack: { state: "cached" }, folder: FOLDER, walkthrough: null, ...materials },
  ];
}

/// Main's status now, as fetched and as pushed.
function mainSays(list: ExampleStatus[]): void {
  ipc.exampleProjectsStatus.mockResolvedValue(list);
  useExampleProjectsStore.setState({ statuses: list });
}

const connection: AgentConnection = { id: "c1", client: "Agent", version: "1", connected_at: "", last_activity_at: "" };
const connected = (n: number) => useAgentConnectionsStore.setState({
  snapshot: { available: true, url: "", connections: Array.from({ length: n }, (_, i) => ({ ...connection, id: `c${i}` })) },
});

const trust = (over: Partial<ProjectTrustSummary> = {}) => useProjectTrust.setState({
  summary: {
    project: "Threads materials", trusted: true, dismissed: false, prompt: false,
    motifs: [{ motif_id: "weft-loom", name: null, revision: "c".repeat(64) }], ...over,
  },
});

const shown = () => useWalkthroughStore.getState().current;
const savedSteps = () => ipc.exampleProjectsWalkthrough.mock.calls.map((c) => c as unknown[]);

let stop: (() => void) | null = null;
function start(dir = FOLDER, os: Parameters<typeof startExampleWalkthrough>[1] = "linux"): void {
  stop = startExampleWalkthrough(dir, os);
}

let clipboard: string[] = [];
beforeEach(() => {
  clipboard = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => { clipboard.push(text); }) },
  });
  connected(0);
  trust();
});

afterEach(async () => {
  stop?.();
  stop = null;
  dismissWalkthrough();
  useWalkthroughStore.setState({ current: null, ended: null });
  useExampleProjectsStore.setState({ statuses: null, opening: {}, latest: null, problems: {} });
  useAgentConnectionsStore.setState({ snapshot: null });
  useProjectTrust.setState({ summary: null, open: false });
  vi.useRealTimers();
  for (const fn of Object.values(ipc)) fn.mockClear();
  agentTab.openAgentTab.mockClear();
  await i18n.changeLanguage("en-US");
});

describe("where it shows", () => {
  it("shows for the recorded materials copy only", () => {
    mainSays(statuses());
    start("/home/u/Documents/Other project");
    expect(shown()).toBeNull();
    stop!();
    start();
    expect(shown()?.client).toBe(WALKTHROUGH_CLIENT);
    expect(shown()?.collapsible).toBe(true);
  });

  it("finds the copy however Windows spells its folder, and keeps case apart on Linux", () => {
    expect(sameProjectFolder("C:\\Users\\u\\Documents\\Threads materials\\", "c:/users/u/documents/threads materials", "windows")).toBe(true);
    expect(sameProjectFolder("/home/u/Threads materials/", "/home/u/Threads materials", "linux")).toBe(true);
    expect(sameProjectFolder("/home/u/threads materials", "/home/u/Threads materials", "linux")).toBe(false);
    expect(sameProjectFolder("/home/u/a\\b", "/home/u/a/b", "linux")).toBe(false);
  });

  it("stays away once the user closed it, and comes back when the record opens it again", () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: true } }));
    start();
    expect(shown()).toBeNull();
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    expect(shown()?.index).toBe(2);
  });

  it("waits while an agent's walkthrough shows, and comes back at its step after it", async () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    nextWalkthroughStep();
    showWalkthrough("Agent", [{ anchor: null, text: "agent step" }]);
    mainSays(statuses({ walkthrough: { step: 3, closed: false } }));
    expect(shown()?.client).toBe("Agent");
    dismissWalkthrough();
    await Promise.resolve();
    expect(shown()).toMatchObject({ client: WALKTHROUGH_CLIENT, index: 3 });
  });
});

describe("over the app's own dialogs", () => {
  it("waits only for the trust state, then shows while the trust prompt and the rest of the queue wait", () => {
    useProjectTrust.setState({ summary: null });
    const release = holdPrompts();
    mainSays(statuses());
    start();
    expect(shown()).toBeNull();
    trust({ trusted: false, prompt: true });
    expect(shown()?.index).toBe(0);
    release();
  });
});

describe("where it starts and what it keeps", () => {
  it("starts at trusting while the project's Motifs wait, and skips it once trusted or with none", () => {
    trust({ trusted: false, dismissed: true });
    mainSays(statuses());
    start();
    expect(shown()?.index).toBe(0);
    stop!();
    trust({ trusted: false, motifs: [] });
    start();
    expect(shown()?.index).toBe(1);
  });

  it("says the project is trusted when it becomes so, from any surface, then moves on", () => {
    vi.useFakeTimers();
    trust({ trusted: false, dismissed: true });
    mainSays(statuses());
    start();
    trust({ trusted: true });
    expect(shown()).toMatchObject({ index: 0, settled: true });
    vi.advanceTimersByTime(SETTLED_MS);
    expect(shown()).toMatchObject({ index: 1, settled: false });
  });

  it("starts at the stored step", () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    expect(shown()?.index).toBe(2);
  });

  it("skips connecting when an agent is already connected", () => {
    connected(1);
    mainSays(statuses());
    start();
    expect(shown()?.index).toBe(2);
  });

  it("stores each step it shows, and closed once the user dismisses it", async () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    nextWalkthroughStep();
    dismissWalkthrough();
    await Promise.resolve();
    expect(shown()).toBeNull();
    expect(savedSteps()).toEqual([
      ["threads-materials", 2, false],
      ["threads-materials", 3, false],
      ["threads-materials", 3, true],
    ]);
  });

  it("stores nothing more when another walkthrough replaces it or the project leaves", async () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    showWalkthrough("Agent", [{ anchor: null, text: "agent step" }]);
    dismissWalkthrough();
    await Promise.resolve();
    stop!();
    stop = null;
    expect(shown()).toBeNull();
    expect(savedSteps().some(([, , closed]) => closed === true)).toBe(false);
  });
});

describe("its end", () => {
  it("has as many steps as the start screen's row counts", () => {
    expect(exampleWalkthroughSteps()).toHaveLength(exampleFilm("threads").walkthroughSteps);
  });

  it("waits on nothing the agent does: after connecting, only the user moves it on", () => {
    const steps = exampleWalkthroughSteps();
    const connect = steps.findIndex((step) => step.advanceWhen === onAgentConnected);
    expect(connect).toBeGreaterThanOrEqual(0);
    expect(steps.slice(connect + 1).every((step) => step.advanceWhen === undefined)).toBe(true);
  });

  it("stores closed when the user completes it, and does not come back", async () => {
    const last = exampleFilm("threads").walkthroughSteps - 1;
    mainSays(statuses({ walkthrough: { step: last, closed: false } }));
    start();
    nextWalkthroughStep();
    await Promise.resolve();
    expect(shown()).toBeNull();
    expect(savedSteps().at(-1)).toEqual(["threads-materials", last, true]);
  });
});

describe("what its buttons do", () => {
  it("opens the trust dialog", () => {
    trust({ trusted: false, dismissed: true });
    mainSays(statuses());
    start();
    shown()!.steps[0]!.action!.run();
    expect(useProjectTrust.getState().open).toBe(true);
  });

  it("opens the agent connection settings", () => {
    mainSays(statuses());
    start();
    shown()!.steps[1]!.action!.run();
    expect(useSettingsRequest.getState().request?.category).toBe("agent");
  });

  it("copies the one prompt in the UI's language, the credits after it", async () => {
    mainSays(statuses({ walkthrough: { step: PROMPT_STEP, closed: false } }));
    start();
    const step = shown()!.steps[PROMPT_STEP]!;
    step.action!.run();
    await i18n.changeLanguage("zh-CN");
    step.action!.run();
    await vi.waitFor(() => expect(clipboard).toHaveLength(2));
    expect(clipboard).toEqual([
      `${promptEn.trim()}\n\n${credits.trim()}\n`,
      `${promptZh.trim()}\n\n${credits.trim()}\n`,
    ]);
    expect(examplePrompt("en-US")).toBe(clipboard[0]);
    expect(step.detail?.body).toBe(clipboard[0]);
  });
});

describe("the Agent panel's tabs", () => {
  it("each step after the prompt shows its tab as it shows, Back included", () => {
    mainSays(statuses({ walkthrough: { step: PROMPT_STEP + 1, closed: false } }));
    start();
    nextWalkthroughStep();
    nextWalkthroughStep();
    previousWalkthroughStep();
    expect(agentTab.openAgentTab.mock.calls.map(([tab]) => tab)).toEqual(["activity", "tacks", "changes", "tacks"]);
    expect(shown()!.steps.slice(PROMPT_STEP + 1).every((step) => step.anchor !== null && "panel" in step.anchor && step.anchor.panel === "agent")).toBe(true);
  });
});

describe("the UI's language", () => {
  it("rewords the card showing when the language changes, on the same step and without storing it again", async () => {
    mainSays(statuses({ walkthrough: { step: PROMPT_STEP + 1, closed: false } }));
    start();
    const before = shown()!;
    await i18n.changeLanguage("zh-CN");
    expect(shown()).toMatchObject({ serial: before.serial, index: PROMPT_STEP + 1 });
    expect(shown()!.steps[PROMPT_STEP + 1]!.text).toBe(i18n.t("examples.walkthrough.tab_activity"));
    expect(shown()!.steps[PROMPT_STEP + 1]!.text).not.toBe(before.steps[PROMPT_STEP + 1]!.text);
    expect(savedSteps()).toHaveLength(1);
    expect(agentTab.openAgentTab).toHaveBeenCalledOnce();
  });

});

describe("each step moves on at a change, not at what already holds", () => {
  it("trust: the project becoming trusted, not trusted already", () => {
    const advance = vi.fn();
    const off = onProjectTrusted(advance);
    trust({ motifs: [] });
    expect(advance).not.toHaveBeenCalled();
    trust({ trusted: false });
    trust({ trusted: true });
    expect(advance).toHaveBeenCalledOnce();
    off();
  });

  it("connect: an agent connecting, even beside one already there, and not before the first snapshot", () => {
    const advance = vi.fn();
    useAgentConnectionsStore.setState({ snapshot: null });
    const off = onAgentConnected(advance);
    connected(1);
    expect(advance).not.toHaveBeenCalled();
    connected(0);
    connected(1);
    expect(advance).toHaveBeenCalledOnce();
    off();

    const again = vi.fn();
    const off2 = onAgentConnected(again);
    connected(2);
    expect(again).toHaveBeenCalledOnce();
    off2();
  });

  it("Back to a step whose condition holds stays there", () => {
    vi.useFakeTimers();
    connected(0);
    mainSays(statuses());
    start();
    connected(1);
    vi.advanceTimersByTime(SETTLED_MS);
    expect(shown()?.index).toBe(2);
    previousWalkthroughStep();
    expect(shown()?.index).toBe(1);
  });
});
