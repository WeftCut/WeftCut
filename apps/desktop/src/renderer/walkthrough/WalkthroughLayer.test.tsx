// @vitest-environment jsdom
// The editor's half of `show_walkthrough` and `project://ui`: what it answers
// main, and how the user moves through the steps.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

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
import { dismissWalkthrough, showWalkthrough, useWalkthroughStore, walkthroughStatus, type AppWalkthroughStep } from "./walkthroughStore";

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
  dismissWalkthrough();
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

describe("an agent's walkthrough", () => {
  it("draws as it always has: no fold, no extra button, no detail", async () => {
    await mount();
    await show();
    const card = screen.getByTestId("walkthrough-card");
    expect(screen.queryByTestId("walkthrough-collapse")).toBeNull();
    expect(screen.queryByTestId("walkthrough-action")).toBeNull();
    expect(card.querySelector("details")).toBeNull();
    expect(card.className).not.toContain("walkthrough-card-collapsible");
  });
});

describe("a walkthrough the app shows", () => {
  /// Shown the way the app's own callers do: straight to the store, no ask.
  async function showOwn(steps: AppWalkthroughStep[], opts: Parameters<typeof showWalkthrough>[2] = {}) {
    await mount();
    act(() => { showWalkthrough("WeftCut", steps, opts); });
  }

  it("offers the step's own button, which runs only when pressed", async () => {
    const run = vi.fn();
    await showOwn([{ anchor: null, text: "Copy the prompt.", action: { label: "Copy prompt", run } }]);
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(walkthroughStatus()).toMatchObject({ state: "showing", step: 1 });
  });

  it("says the button's done label for a moment after it runs, then its own label again", async () => {
    const run = vi.fn();
    await showOwn([{ anchor: null, text: "Copy the prompt.", action: { label: "Copy prompt", doneLabel: "Copied", run } }]);
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
      expect(run).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("walkthrough-action").textContent).toBe("Copied");
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(screen.getByTestId("walkthrough-action").textContent).toBe("Copy prompt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds the step's detail under its summary until the user opens it", async () => {
    const body = "line one\n  line two, indented\nline three";
    await showOwn([{ anchor: null, text: "Paste this.", detail: { summary: "The prompt", body } }]);
    const details = screen.getByTestId("walkthrough-card").querySelector("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText("The prompt").tagName).toBe("SUMMARY");
    // Kept as written: line breaks and indents survive.
    expect(details.querySelector("pre")!.textContent).toBe(body);
    fireEvent.click(within(details).getByText("The prompt"));
    expect(details.open).toBe(true);
  });

  it("folds to a pill saying where the user is and whose it is, and unfolds from it", async () => {
    const onCollapse = vi.fn();
    const button = document.createElement("button");
    button.dataset.quickAction = "splitAtPlayhead";
    button.getClientRects = () => [new DOMRect(40, 60, 24, 24)] as unknown as DOMRectList;
    button.getBoundingClientRect = () => new DOMRect(40, 60, 24, 24);
    document.body.append(button);
    await showOwn([...STEPS, { anchor: null, text: "Done." }], { collapsible: true, startAt: 0, onCollapse });
    expect(screen.getByTestId("walkthrough-mark")).toBeTruthy();

    // By test id: a card following its anchor stays hidden until Floating UI
    // places it, which jsdom never lets it do.
    fireEvent.click(screen.getByTestId("walkthrough-collapse"));
    const pill = screen.getByTestId("walkthrough-pill");
    expect(pill.textContent).toContain("1/3");
    expect(pill.textContent).toContain("WeftCut");
    // Folded, nothing is dimmed or marked.
    expect(screen.queryByTestId("walkthrough-card")).toBeNull();
    expect(screen.queryByTestId("walkthrough-mark")).toBeNull();
    expect(onCollapse).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: t("walkthrough.expand", { step: 1, steps: 3 }) }));
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Cut the clip here.");
    expect(screen.queryByTestId("walkthrough-pill")).toBeNull();
    expect(onCollapse).toHaveBeenLastCalledWith(false);
  });

  it("starts folded when asked to, and still moves on when the user does the step", async () => {
    await showOwn(STEPS, { collapsible: true, collapsed: true });
    expect(screen.queryByTestId("walkthrough-card")).toBeNull();
    act(() => { runCommandWithLogging("splitAtPlayhead", "actions.split_at_playhead", () => {}); });
    expect(walkthroughStatus()).toMatchObject({ state: "showing", step: 2 });
    expect(screen.getByTestId("walkthrough-pill").textContent).toContain("2/2");
  });

  it("says a step is done in place of its button while the moment lasts", async () => {
    let advance = () => {};
    const advanceWhen = (next: () => void) => { advance = next; return () => {}; };
    await showOwn([
      { anchor: null, text: "Trust it.", action: { label: "Trust", run: () => {} }, advanceWhen, doneText: "Trusted" },
      { anchor: null, text: "Connect an agent." },
    ]);
    expect(screen.queryByTestId("walkthrough-settled")).toBeNull();
    act(() => { advance(); });
    expect(screen.getByTestId("walkthrough-settled").textContent).toBe("Trusted");
    expect(screen.queryByTestId("walkthrough-action")).toBeNull();
  });

  it("moves on by itself when a step's condition fires, folded or not", async () => {
    let advance = () => {};
    const advanceWhen = (next: () => void) => { advance = next; return () => {}; };
    const waits = (text: string): AppWalkthroughStep => ({ anchor: null, text, advanceWhen });
    await showOwn([waits("Connect an agent."), waits("Send the prompt."), { anchor: null, text: "Watch it work." }], { collapsible: true });
    act(() => { advance(); });
    expect(screen.getByTestId("walkthrough-card").textContent).toContain("Send the prompt.");
    fireEvent.click(screen.getByRole("button", { name: t("walkthrough.collapse") }));
    act(() => { advance(); });
    expect(screen.getByTestId("walkthrough-pill").textContent).toContain("3/3");
  });
});
