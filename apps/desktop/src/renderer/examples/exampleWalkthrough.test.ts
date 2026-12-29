// @vitest-environment jsdom
//
// The materials' walkthrough: it shows for the recorded copy only, starts
// where the record says, keeps its place there, speaks the UI's language,
// and every step moves on when something changes, never on what already holds.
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
import { useSettingsRequest } from "../settings/settingsRequest";
import {
  dismissWalkthrough,
  nextWalkthroughStep,
  previousWalkthroughStep,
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
  onAgentTack,
  onProjectTrusted,
  onUserReply,
  onWorkSessionStarted,
  resumePrompt,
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

function snapshot(more: Partial<AgentActivitySnapshot> = {}): AgentActivitySnapshot {
  return {
    workspace_id: "w1", revision: 1, session: null, sessions: [], activities: [], evicted: 0,
    lock_reason: null, checkpoints: [], tacks: [], ...more,
  };
}
const session = (id: string) => ({
  id, connection_id: "c1", client: "Agent", reason: "", started_at: "", ended_at: null, end_reason: null, checkpoint_id: "",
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

describe("after the app's own dialogs", () => {
  it("waits until the trust state is read and no dialog the app opened shows or waits", () => {
    useProjectTrust.setState({ summary: null });
    const release = holdPrompts();
    mainSays(statuses());
    start();
    expect(shown()).toBeNull();
    trust();
    expect(shown()).toBeNull();
    release();
    expect(shown()?.index).toBe(1);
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

  it("moves past trusting when the project becomes trusted, from any surface", () => {
    trust({ trusted: false, dismissed: true });
    mainSays(statuses());
    start();
    trust({ trusted: true });
    expect(shown()?.index).toBe(1);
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
    mainSays(statuses({ walkthrough: { step: 5, closed: false } }));
    start();
    nextWalkthroughStep();
    await Promise.resolve();
    expect(shown()).toBeNull();
    expect(savedSteps().at(-1)).toEqual(["threads-materials", 5, true]);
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

  it("copies the prompt in the UI's language, with the credits after a blank line", async () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    shown()!.steps[2]!.action!.run();
    await i18n.changeLanguage("zh-CN");
    shown()!.steps[2]!.action!.run();
    await vi.waitFor(() => expect(clipboard).toHaveLength(2));
    expect(clipboard[0]).toBe(`${promptEn.trim()}\n\n${credits.trim()}\n`);
    expect(clipboard[1]).toBe(`${promptZh.trim()}\n\n${credits.trim()}\n`);
    expect(examplePrompt("en-US")).toBe(clipboard[0]);
    expect(shown()!.steps[2]!.detail?.body).toBe(clipboard[0]);
  });

  it("offers the resume prompt only to a copy reopened past the prompt", async () => {
    mainSays(statuses({ walkthrough: { step: 2, closed: false } }));
    start();
    nextWalkthroughStep();
    expect(shown()!.steps[3]!.action).toBeUndefined();
    stop!();

    mainSays(statuses({ walkthrough: { step: 3, closed: false } }));
    start();
    shown()!.steps[3]!.action!.run();
    await vi.waitFor(() => expect(clipboard).toEqual([resumePrompt("en-US")]));
  });

  it("opens the Tacks tab", () => {
    mainSays(statuses({ walkthrough: { step: 4, closed: false } }));
    start();
    shown()!.steps[4]!.action!.run();
    expect(agentTab.openAgentTab).toHaveBeenCalledWith("tacks");
  });

  it("opens the finished film to compare", () => {
    mainSays(statuses({ walkthrough: { step: 5, closed: false } }));
    ipc.exampleProjectsOpen.mockReturnValue(new Promise(() => {}));
    start();
    shown()!.steps[5]!.action!.run();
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

  it("connect: the first connection, not one already there", () => {
    const advance = vi.fn();
    connected(1);
    const off = onAgentConnected(advance);
    connected(2);
    expect(advance).not.toHaveBeenCalled();
    connected(0);
    connected(1);
    expect(advance).toHaveBeenCalledOnce();
    off();
  });

  it("prompt: a work session starting, not one already running nor another project's", () => {
    const advance = vi.fn();
    activity({ session: session("s1"), sessions: [session("s1")] });
    const off = onWorkSessionStarted(advance);
    activity({ revision: 2, session: session("s1"), sessions: [session("s1")] });
    activity({ workspace_id: "w2", revision: 3, session: session("s9"), sessions: [session("s9")] });
    expect(advance).not.toHaveBeenCalled();
    activity({ workspace_id: "w2", revision: 4, session: session("s10"), sessions: [session("s9"), session("s10")] });
    expect(advance).toHaveBeenCalledOnce();
    off();
  });

  it("watch: a tack the agent opens, not the user's nor one already there", () => {
    const advance = vi.fn();
    activity({ tacks: [tack("t1", "agent")] });
    const off = onAgentTack(advance);
    activity({ revision: 2, tacks: [tack("t1", "agent"), tack("u1", "user")] });
    expect(advance).not.toHaveBeenCalled();
    activity({ revision: 3, tacks: [tack("t1", "agent"), tack("u1", "user"), tack("t2", "agent")] });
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
    connected(0);
    mainSays(statuses());
    start();
    connected(1);
    expect(shown()?.index).toBe(2);
    previousWalkthroughStep();
    expect(shown()?.index).toBe(1);
  });
});
