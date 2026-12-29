// @vitest-environment jsdom
//
// The prompt queue (ADR 0205): the dialogs the app opens by itself show one at
// a time, in a fixed order, and only when no modal is open and nothing covers
// the window.
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";
import "../i18n";

import { AppDialog } from "../components/AppDialog";
import {
  enqueuePrompt,
  promptsIdle,
  subscribePromptsIdle,
  usePromptHold,
  usePromptsIdle,
  usePromptTurn,
  type PromptHandle,
  type PromptKind,
} from "./promptQueue";

// Every test gives back what it took, so the next starts on an idle queue.
afterEach(() => {
  cleanup();
  expect(promptsIdle()).toBe(true);
});

/** Enqueues `kind`, logging when its turn comes. */
function ask(log: string[], kind: PromptKind, label: string = kind): PromptHandle {
  return enqueuePrompt(kind, () => log.push(label));
}

function Hold({ active = true }: { active?: boolean }) {
  usePromptHold(active);
  return null;
}

describe("order", () => {
  it("shows one prompt at a time: what went wrong, what changed, what the project asks, then an agent's export", () => {
    const log: string[] = [];
    const cover = render(<Hold />);
    const handles = new Map<PromptKind, PromptHandle>();
    for (const kind of ["export-panel", "project-trust", "release-notes", "previous-session"] as const) {
      handles.set(kind, ask(log, kind));
    }
    expect(log).toEqual([]);
    cover.unmount();
    expect(log).toEqual(["previous-session"]);
    handles.get("previous-session")!.done();
    expect(log).toEqual(["previous-session", "release-notes"]);
    handles.get("release-notes")!.done();
    handles.get("project-trust")!.done();
    expect(log).toEqual(["previous-session", "release-notes", "project-trust", "export-panel"]);
    handles.get("export-panel")!.done();
  });

  it("takes prompts of one kind in the order they arrived", () => {
    const log: string[] = [];
    const cover = render(<Hold />);
    const a = ask(log, "export-panel", "first");
    const b = ask(log, "export-panel", "second");
    cover.unmount();
    a.done();
    b.done();
    expect(log).toEqual(["first", "second"]);
  });

  it("never interrupts the prompt on screen, whatever arrives after it", () => {
    const log: string[] = [];
    const trust = ask(log, "project-trust");
    const report = ask(log, "previous-session");
    expect(log).toEqual(["project-trust"]);
    trust.done();
    expect(log).toEqual(["project-trust", "previous-session"]);
    report.done();
  });

  it("drops a prompt withdrawn before its turn", () => {
    const log: string[] = [];
    const report = ask(log, "previous-session");
    const notes = ask(log, "release-notes");
    notes.done();
    report.done();
    expect(log).toEqual(["previous-session"]);
  });
});

describe("holds", () => {
  it("waits while a dialog the user opened is open, and shows once it closes", () => {
    const log: string[] = [];
    const dialog = render(<AppDialog title="Settings" panelClassName="p" onClose={() => {}}>body</AppDialog>);
    const notes = ask(log, "release-notes");
    expect(log).toEqual([]);
    dialog.unmount();
    expect(log).toEqual(["release-notes"]);
    notes.done();
  });

  it("shows the next prompt only once the last one's dialog has closed", () => {
    function Prompt({ kind, title }: { kind: PromptKind; title: string }) {
      const [wanted, setWanted] = useState(true);
      const turn = usePromptTurn(kind, wanted);
      return turn ? <AppDialog title={title} panelClassName="p" onClose={() => setWanted(false)}>body</AppDialog> : null;
    }
    const both = (covered: boolean) => (
      <><Hold active={covered} /><Prompt kind="release-notes" title="Notes" /><Prompt kind="previous-session" title="Report" /></>
    );
    const view = render(both(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(both(false));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Report" })).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Close" }).click());
    expect(screen.queryByRole("dialog", { name: "Report" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Notes" })).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Close" }).click());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("waits while a cover holds, and for every cover", () => {
    const log: string[] = [];
    const splash = render(<Hold />);
    const overlay = render(<Hold />);
    const report = ask(log, "previous-session");
    splash.unmount();
    expect(log).toEqual([]);
    overlay.rerender(<Hold active={false} />);
    expect(log).toEqual(["previous-session"]);
    report.done();
  });
});

describe("usePromptTurn", () => {
  it("gives the turn back when its owner unmounts without closing", () => {
    const log: string[] = [];
    const owner = renderHook(() => usePromptTurn("project-trust", true));
    expect(owner.result.current).toBe(true);
    const next = ask(log, "export-panel");
    expect(log).toEqual([]);
    owner.unmount();
    expect(log).toEqual(["export-panel"]);
    next.done();
  });

  it("is false until the turn comes", () => {
    const report = ask([], "previous-session");
    const notes = renderHook(() => usePromptTurn("release-notes", true));
    expect(notes.result.current).toBe(false);
    act(() => report.done());
    expect(notes.result.current).toBe(true);
  });
});

describe("idle", () => {
  it("is idle only when no prompt shows or waits and nothing holds", () => {
    const seen: boolean[] = [];
    const stop = subscribePromptsIdle((idle) => seen.push(idle));
    const idle = renderHook(() => usePromptsIdle());
    expect(idle.result.current).toBe(true);

    const cover = render(<Hold />);
    expect(idle.result.current).toBe(false);
    const report = ask([], "previous-session");
    act(() => cover.unmount());
    expect(idle.result.current).toBe(false);
    act(() => report.done());
    expect(idle.result.current).toBe(true);

    const dialog = render(<AppDialog title="T" panelClassName="p">body</AppDialog>);
    expect(idle.result.current).toBe(false);
    act(() => dialog.unmount());
    expect(idle.result.current).toBe(true);

    stop();
    expect(seen).toEqual([false, true, false, true]);
  });
});
