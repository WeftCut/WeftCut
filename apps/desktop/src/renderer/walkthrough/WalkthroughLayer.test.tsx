// @vitest-environment jsdom
// The editor's half of `show_walkthrough` and `project://ui`: what it answers
// main, and how the user moves through the steps.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
  answers: [] as Array<Record<string, unknown>>,
}));
vi.mock("../bridge/events", () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    mocks.listeners.set(name, fn);
    return () => { mocks.listeners.delete(name); };
  }),
}));
vi.mock("../bridge/ipc", () => ({
  invokeRaw: vi.fn(async (_cmd: string, args: Record<string, unknown>) => { mocks.answers.push(args); return null; }),
  // The activity log a dispatched command writes to.
  invoke: vi.fn(async () => null),
}));

import { EDITOR_UI_ASK_EVENT, type EditorUiAsk, type EditorUiReport, type WalkthroughStep } from "../../shared/editorUi";
import { PANEL_KINDS } from "../../shared/panelKinds";
import i18n from "../i18n";
import type { ProjectSummary } from "../ipc";
import { runCommandWithLogging } from "../shortcuts/useShortcuts";
import { useProjectStore } from "../state/projectStore";
import { COMMAND_IDS } from "./anchors";
import { WalkthroughLayer } from "./WalkthroughLayer";
import { useWalkthroughStore, walkthroughStatus } from "./walkthroughStore";

const summary = { compositions: {} } as unknown as ProjectSummary;
/// The words the app shows, whichever language the suite runs in.
const t = (key: string, args: Record<string, unknown> = {}) => i18n.t(key, args);

const STEPS: WalkthroughStep[] = [
  { anchor: { command: "splitAtPlayhead" }, text: "Cut the clip here." },
  { anchor: { panel: "effect" }, text: "Pick an effect." },
];

/// Main's ask, and the editor's answer to it.
async function ask(a: EditorUiAsk): Promise<Record<string, unknown>> {
  await act(async () => { mocks.listeners.get(EDITOR_UI_ASK_EVENT)!({ payload: { request_id: "r1", ask: a } }); });
  return mocks.answers.at(-1)!;
}
const show = (steps: WalkthroughStep[] = STEPS) => ask({ kind: "walkthrough", client: "claude-code", steps });

async function mount(openPanel = vi.fn()) {
  await act(async () => { render(<WalkthroughLayer view="editor" onOpenPanel={openPanel} />); });
  return openPanel;
}

beforeEach(() => {
  // jsdom has none; the mark follows its subject through Floating UI, which
  // watches for layout shifts with one.
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  mocks.answers.length = 0;
  useWalkthroughStore.setState({ current: null, ended: null });
  useProjectStore.setState({ summary });
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe("answering main", () => {
  it("shows the walkthrough and says how each step was shown", async () => {
    await mount();
    const answer = await show();
    expect(answer).toMatchObject({ request_id: "r1", result: { steps: [{ shown_on: "card", label: t("actions.split_at_playhead") }, { shown_on: "card", label: t("dock_workspace.panels.effect") }] } });
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Cut the clip here.");
    expect(walkthroughStatus()).toEqual({ state: "showing", step: 1, steps: 2, client: "claude-code" });
  });

  it("refuses a walkthrough with an anchor it does not have, and shows none of it", async () => {
    await mount();
    const answer = await show([STEPS[0]!, { anchor: { command: "nope" }, text: "?" }]);
    expect(answer).toMatchObject({ refusal: { variant: "UnknownCommand", data: { field: "steps[1].anchor" } } });
    expect(screen.queryByTestId("walkthrough-card")).toBeNull();
    expect(walkthroughStatus()).toBeNull();
  });

  it("refuses while the editor holds no project", async () => {
    useProjectStore.setState({ summary: null });
    await mount();
    expect(await show()).toMatchObject({ refusal: { variant: "EditorNotReady" } });
    expect(await ask({ kind: "read" })).toMatchObject({ refusal: { variant: "EditorNotReady" } });
  });

  it("reports every command and panel, the layout and the walkthrough's state", async () => {
    await mount();
    await show();
    const report = (await ask({ kind: "read" })).result as EditorUiReport;
    expect(report.view).toBe("editor");
    expect(report.commands.map((c) => c.command)).toEqual([...COMMAND_IDS]);
    expect(report.panels.map((p) => p.panel)).toEqual([...PANEL_KINDS]);
    expect(report.commands.find((c) => c.command === "save")).toMatchObject({ label: t("actions.save"), menu: t("menu.file"), button: false });
    expect(report.commands.find((c) => c.command === "selectAll")).toMatchObject({ panels: ["timeline"] });
    expect(report.commands.find((c) => c.command === "openProject")).toMatchObject({ keys: null });
    expect(report.walkthrough).toEqual({ state: "showing", step: 1, steps: 2, client: "claude-code" });
  });
});

describe("moving through the steps", () => {
  it("moves on when the user runs the command the step points at, and on no other", async () => {
    await mount();
    await show();
    act(() => { runCommandWithLogging("save", "actions.save", () => {}); });
    expect(walkthroughStatus()).toMatchObject({ step: 1 });
    act(() => { runCommandWithLogging("splitAtPlayhead", "actions.split_at_playhead", () => {}); });
    expect(walkthroughStatus()).toMatchObject({ state: "showing", step: 2 });
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Pick an effect.");
  });

  it("steps back and forward, and is completed past the last step", async () => {
    await mount();
    await show();
    fireEvent.click(screen.getByTestId("walkthrough-next"));
    fireEvent.click(screen.getByRole("button", { name: t("walkthrough.back") }));
    expect(walkthroughStatus()).toMatchObject({ step: 1 });
    fireEvent.click(screen.getByTestId("walkthrough-next"));
    fireEvent.click(screen.getByTestId("walkthrough-next"));
    expect(screen.queryByTestId("walkthrough-card")).toBeNull();
    expect(walkthroughStatus()).toEqual({ state: "completed", step: 2, steps: 2, client: "claude-code" });
  });

  it("is dismissed by the card's close, at the step the user was on", async () => {
    await mount();
    await show();
    fireEvent.click(screen.getByTestId("walkthrough-next"));
    fireEvent.click(screen.getByRole("button", { name: t("modal.close") }));
    expect(walkthroughStatus()).toEqual({ state: "dismissed", step: 2, steps: 2, client: "claude-code" });
  });

  it("is replaced by a new walkthrough, which starts at its first step", async () => {
    await mount();
    await show();
    fireEvent.click(screen.getByTestId("walkthrough-next"));
    await show([{ anchor: { panel: "media" }, text: "Drop files here." }]);
    expect(walkthroughStatus()).toEqual({ state: "showing", step: 1, steps: 1, client: "claude-code" });
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Drop files here.");
  });
});

describe("pointing", () => {
  it("shows a step that points at nothing as its card alone: no mark, no panel to open", async () => {
    const button = document.createElement("button");
    button.dataset.quickAction = "splitAtPlayhead";
    button.getClientRects = () => [new DOMRect(40, 60, 24, 24)] as unknown as DOMRectList;
    document.body.append(button);
    await mount();
    const answer = await show([{ anchor: null, text: "Pick a preset, then press Export." }]);
    expect(answer).toMatchObject({ result: { steps: [{ shown_on: "card" }] } });
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Pick a preset, then press Export.");
    expect(screen.queryByTestId("walkthrough-mark")).toBeNull();
    expect(screen.queryByRole("button", { name: /panel/i })).toBeNull();
  });

  it("offers to open the closed panel a step points at, and never opens it by itself", async () => {
    const openPanel = await mount();
    await show([STEPS[1]!]);
    expect(openPanel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("walkthrough.open_panel", { panel: t("dock_workspace.panels.effect") }) }));
    expect(openPanel).toHaveBeenCalledWith("effect");
  });

  it("marks the step's subject without taking it out of the user's reach", async () => {
    const ran = vi.fn();
    const button = document.createElement("button");
    button.dataset.quickAction = "splitAtPlayhead";
    button.getClientRects = () => [new DOMRect(40, 60, 24, 24)] as unknown as DOMRectList;
    button.getBoundingClientRect = () => new DOMRect(40, 60, 24, 24);
    button.addEventListener("click", ran);
    document.body.append(button);
    await mount();
    const answer = await show();
    expect(answer).toMatchObject({ result: { steps: [{ shown_on: "button" }, { shown_on: "card" }] } });
    const mark = screen.getByTestId("walkthrough-mark");
    // Around the subject's own box, on every side.
    const box = { left: parseFloat(mark.style.left), top: parseFloat(mark.style.top), width: parseFloat(mark.style.width), height: parseFloat(mark.style.height) };
    expect(box.left).toBeLessThan(40);
    expect(box.top).toBeLessThan(60);
    expect(box.left + box.width).toBeGreaterThan(64);
    expect(box.top + box.height).toBeGreaterThan(84);
    expect(mark.contains(button)).toBe(false);
    fireEvent.click(button);
    expect(ran).toHaveBeenCalledTimes(1);
  });
});
