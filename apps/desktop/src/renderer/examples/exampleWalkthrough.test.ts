// @vitest-environment jsdom
//
// The materials' walkthrough: it shows for the recorded copy only, over the
// app's own dialogs, starts where the record says, keeps its place there,
// speaks the UI's language, and every step moves on when something changes,
// never on what already holds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExampleStatus, ProjectTrustSummary } from "../ipc";
import type { AgentActivitySnapshot, AgentConnection, TackView } from "../../shared/agent-activity";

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
import { useAgentActivity } from "../agent/activityStore";
import { useAgentConnectionsStore } from "../agent/connectionsStore";
import { useReview } from "../agent/reviewStore";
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
  onChangesApproved,
  onProjectTrusted,
  onUserReply,
  onWorkSessionEnded,
  sameProjectFolder,
  SEGMENT_STEPS,
  startExampleWalkthrough,
  WALKTHROUGH_CLIENT,
} from "./exampleWalkthrough";
import { exampleFilm } from "./exampleFilms";
import cutEn from "./prompts/threads-1.en.md?raw";
import cutZh from "./prompts/threads-1.zh.md?raw";
import finishEn from "./prompts/threads-4.en.md?raw";
import credits from "./prompts/credits.md?raw";
import type { ReviewView } from "../../shared/review";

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

function snapshot(more: Partial<AgentActivitySnapshot> = {}): AgentActivitySnapshot {
  return {
    workspace_id: "w1", revision: 1, session: null, sessions: [], activities: [], evicted: 0,
    lock_reason: null, checkpoints: [], tacks: [], ...more,
  };
}
const session = (id: string, ended = false) => ({
  id, connection_id: "c1", client: "Agent", reason: "", started_at: "",
  ended_at: ended ? "t" : null, end_reason: ended ? "agent" as const : null, checkpoint_id: "",
});
const tack = (id: string, author: "agent" | "user", replies: Array<"agent" | "user"> = []) => ({
  id, author, replies: replies.map((a) => ({ author: a, body: "", at: "", client: null, seen_at: null })),
}) as unknown as TackView;
const activity = (more: Partial<AgentActivitySnapshot>) => useAgentActivity.setState({ snapshot: snapshot(more) });

const trust = (over: Partial<ProjectTrustSummary> = {}) => useProjectTrust.setState({
  summary: {
    project: "Threads materials", trusted: true, dismissed: false, prompt: false,
    motifs: [{ motif_id: "weft-loom", name: null, revision: "c".repeat(64) }], ...over,
  },
});

/// The review view main sent, at this session and baseline.
const review = (session: number, baseline: number) => useReview.setState({
  view: { version: { session, revision: 1, baseline_revision: baseline } } as ReviewView,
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
  useAgentActivity.setState({ snapshot: null });
});

afterEach(async () => {
  stop?.();
  stop = null;
  dismissWalkthrough();
  useWalkthroughStore.setState({ current: null, ended: null });
  useExampleProjectsStore.setState({ statuses: null, opening: {}, latest: null, problems: {} });
  useAgentConnectionsStore.setState({ snapshot: null });
  useProjectTrust.setState({ summary: null, open: false });
  useReview.setState({ view: null });
  vi.useRealTimers();
  for (const fn of Object.values(ipc)) fn.mockClear();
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
    mainSays(statuses({ walkthrough: { step: 4, closed: true } }));
    start();
    expect(shown()).toBeNull();
    mainSays(statuses({ walkthrough: { step: 4, closed: false } }));
    expect(shown()?.index).toBe(4);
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
    mainSays(statuses({ walkthrough: { step: 4, closed: false } }));
    start();
    expect(shown()?.index).toBe(4);
  });

  it("skips connecting when an agent is already connected", () => {
    connected(1);
    mainSays(statuses());
    start();
    expect(shown()?.index).toBe(2);
  });

  it("stores each step it shows, and closed once the user dismisses it", async () => {
    mainSays(statuses({ walkthrough: { step: 4, closed: false } }));
    start();
    nextWalkthroughStep();
    dismissWalkthrough();
    await Promise.resolve();
    expect(shown()).toBeNull();
    expect(savedSteps()).toEqual([
      ["threads-materials", 4, false],
      ["threads-materials", 5, false],
      ["threads-materials", 5, true],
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
    expect(exampleWalkthroughSteps({ restored: false })).toHaveLength(exampleFilm("threads").walkthroughSteps);
    expect(exampleWalkthroughSteps({ restored: true })).toHaveLength(exampleFilm("threads").walkthroughSteps);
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

  it("copies each segment's prompt in the UI's language, the credits after the last one only", async () => {
    mainSays(statuses({ walkthrough: { step: SEGMENT_STEPS[0], closed: false } }));
    start();
    const steps = shown()!.steps;
    steps[SEGMENT_STEPS[0]]!.action!.run();
    steps[SEGMENT_STEPS[3]]!.action!.run();
    await i18n.changeLanguage("zh-CN");
    steps[SEGMENT_STEPS[0]]!.action!.run();
    await vi.waitFor(() => expect(clipboard).toHaveLength(3));
    expect(clipboard).toEqual([
      `${cutEn.trim()}\n`,
      `${finishEn.trim()}\n\n${credits.trim()}\n`,
      `${cutZh.trim()}\n`,
    ]);
    expect(examplePrompt("en-US", 0)).toBe(clipboard[0]);
    expect(steps[SEGMENT_STEPS[0]]!.detail?.body).toBe(clipboard[0]);
  });

  it("starts every prompt with picking up the cut only on a copy reopened past the first one", async () => {
    mainSays(statuses({ walkthrough: { step: SEGMENT_STEPS[0], closed: false } }));
    start();
    shown()!.steps[SEGMENT_STEPS[1]]!.action!.run();
    stop!();
    mainSays(statuses({ walkthrough: { step: SEGMENT_STEPS[0] + 1, closed: false } }));
    start();
    shown()!.steps[SEGMENT_STEPS[1]]!.action!.run();
    await vi.waitFor(() => expect(clipboard).toHaveLength(2));
    expect(clipboard[1]!.endsWith(clipboard[0]!)).toBe(true);
    expect(clipboard[1]!.length).toBeGreaterThan(clipboard[0]!.length);
  });

  it("opens the Changes tab", () => {
    mainSays(statuses({ walkthrough: { step: 3, closed: false } }));
    start();
    shown()!.steps[3]!.action!.run();
    expect(agentTab.openAgentTab).toHaveBeenCalledWith("changes");
  });

  it("opens the Tacks tab", () => {
    mainSays(statuses({ walkthrough: { step: 5, closed: false } }));
    start();
    shown()!.steps[5]!.action!.run();
    expect(agentTab.openAgentTab).toHaveBeenCalledWith("tacks");
  });

  it("opens the finished film to compare", () => {
    const last = exampleFilm("threads").walkthroughSteps - 1;
    mainSays(statuses({ walkthrough: { step: last, closed: false } }));
    ipc.exampleProjectsOpen.mockReturnValue(new Promise(() => {}));
    start();
    shown()!.steps[last]!.action!.run();
    expect(ipc.exampleProjectsOpen).toHaveBeenCalledWith("threads-finished", false);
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

  it("prompt: a work session ending, not one running, one ended already, nor another project's", () => {
    const advance = vi.fn();
    activity({ session: session("s1"), sessions: [session("s0", true), session("s1")] });
    const off = onWorkSessionEnded(advance);
    activity({ revision: 2, session: session("s1"), sessions: [session("s0", true), session("s1")] });
    activity({ workspace_id: "w2", revision: 3, sessions: [session("s9", true)] });
    expect(advance).not.toHaveBeenCalled();
    activity({ workspace_id: "w2", revision: 4, sessions: [session("s9", true), session("s10", true)] });
    expect(advance).toHaveBeenCalledOnce();
    off();
  });

  it("review: the baseline moving on, not the view arriving nor a later session's", () => {
    const advance = vi.fn();
    const off = onChangesApproved(advance);
    review(1, 3);
    review(2, 0);
    expect(advance).not.toHaveBeenCalled();
    review(2, 1);
    expect(advance).toHaveBeenCalledOnce();
    off();
  });

  it("reply: the user answering an agent's tack, not the agent answering nor a reply already there", () => {
    const advance = vi.fn();
    activity({ tacks: [tack("t1", "agent", ["user"])] });
    const off = onUserReply(advance);
    activity({ revision: 2, tacks: [tack("t1", "agent", ["user", "agent"])] });
    expect(advance).not.toHaveBeenCalled();
    activity({ revision: 3, tacks: [tack("t1", "agent", ["user", "agent", "user"])] });
    expect(advance).toHaveBeenCalledOnce();
    off();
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
