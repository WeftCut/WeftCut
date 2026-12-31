// A walkthrough the app shows itself: where it starts, what it tells its
// caller, and the steps that move on by themselves.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissWalkthrough,
  nextWalkthroughStep,
  previousWalkthroughStep,
  rewordWalkthrough,
  setWalkthroughCollapsed,
  SETTLED_MS,
  showWalkthrough,
  useWalkthroughStore,
  walkthroughStatus,
  type AppWalkthroughStep,
} from "./walkthroughStore";

const step = (text: string, more: Partial<AppWalkthroughStep> = {}): AppWalkthroughStep => ({ anchor: null, text, ...more });
const THREE = [step("one"), step("two"), step("three")];

/// An `advanceWhen` the test fires by hand, recording its subscriptions.
function trigger() {
  let advance: (() => void) | null = null;
  const subscribed = vi.fn();
  const unsubscribed = vi.fn();
  const advanceWhen = (next: () => void) => {
    subscribed();
    advance = next;
    return () => {
      unsubscribed();
    };
  };
  return { advanceWhen, subscribed, unsubscribed, fire: () => advance?.() };
}

afterEach(() => {
  vi.useRealTimers();
  dismissWalkthrough();
  useWalkthroughStore.setState({ current: null, ended: null });
});

describe("where it starts and what it tells its caller", () => {
  it("starts at the step asked for, and reports each step as it shows", () => {
    const onStep = vi.fn();
    showWalkthrough("WeftCut", THREE, { startAt: 1, onStep });
    expect(walkthroughStatus()).toMatchObject({ state: "showing", step: 2 });
    nextWalkthroughStep();
    previousWalkthroughStep();
    expect(onStep.mock.calls.map(([i]) => i)).toEqual([1, 2, 1]);
  });

  it("keeps a start past either end on the steps there are", () => {
    showWalkthrough("WeftCut", THREE, { startAt: 7 });
    expect(walkthroughStatus()).toMatchObject({ step: 3 });
    showWalkthrough("WeftCut", THREE, { startAt: -2 });
    expect(walkthroughStatus()).toMatchObject({ step: 1 });
  });

  it("says how it ended: completed past the last step, dismissed by the user", () => {
    const completed = vi.fn();
    showWalkthrough("WeftCut", THREE, { startAt: 2, onEnd: completed });
    nextWalkthroughStep();
    expect(completed).toHaveBeenCalledExactlyOnceWith("completed");

    const dismissed = vi.fn();
    showWalkthrough("WeftCut", THREE, { onEnd: dismissed });
    dismissWalkthrough();
    dismissWalkthrough();
    expect(dismissed).toHaveBeenCalledExactlyOnceWith("dismissed");
  });

  it("says it was replaced when another walkthrough takes its place, and the new one reports for itself", () => {
    const first = vi.fn();
    showWalkthrough("WeftCut", THREE, { onEnd: first });
    showWalkthrough("claude-code", [step("agent")]);
    expect(first).toHaveBeenCalledExactlyOnceWith("replaced");
    expect(walkthroughStatus()).toEqual({ state: "showing", step: 1, steps: 1, client: "claude-code" });
    dismissWalkthrough();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for no steps", () => {
    showWalkthrough("WeftCut", []);
    expect(walkthroughStatus()).toBeNull();
  });
});

describe("a step that moves on by itself", () => {
  it("is watched only while it shows, and moves on when its condition fires", () => {
    const t = trigger();
    showWalkthrough("WeftCut", [step("one"), step("wait", { advanceWhen: t.advanceWhen }), step("three")]);
    expect(t.subscribed).not.toHaveBeenCalled();
    nextWalkthroughStep();
    expect(t.subscribed).toHaveBeenCalledTimes(1);
    t.fire();
    expect(walkthroughStatus()).toMatchObject({ step: 3 });
    expect(t.unsubscribed).toHaveBeenCalledTimes(1);
  });

  it("is let go when the user leaves it either way or the walkthrough ends, and a late fire moves nothing", () => {
    const t = trigger();
    showWalkthrough("WeftCut", [step("one"), step("wait", { advanceWhen: t.advanceWhen }), step("three")], { startAt: 1 });
    previousWalkthroughStep();
    expect(t.unsubscribed).toHaveBeenCalledTimes(1);
    t.fire();
    expect(walkthroughStatus()).toMatchObject({ step: 1 });

    nextWalkthroughStep();
    nextWalkthroughStep();
    expect(t.unsubscribed).toHaveBeenCalledTimes(2);

    previousWalkthroughStep();
    dismissWalkthrough();
    expect(t.subscribed).toHaveBeenCalledTimes(3);
    expect(t.unsubscribed).toHaveBeenCalledTimes(3);
  });

  it("is let go when another walkthrough replaces it", () => {
    const t = trigger();
    showWalkthrough("WeftCut", [step("wait", { advanceWhen: t.advanceWhen }), step("two")]);
    showWalkthrough("claude-code", [step("agent")]);
    expect(t.unsubscribed).toHaveBeenCalledTimes(1);
    t.fire();
    expect(walkthroughStatus()).toEqual({ state: "showing", step: 1, steps: 1, client: "claude-code" });
  });

  it("whose condition already holds moves on at once, and is let go", () => {
    const unsubscribed = vi.fn();
    const already: AppWalkthroughStep["advanceWhen"] = (advance) => {
      advance();
      return unsubscribed;
    };
    showWalkthrough("WeftCut", [step("one", { advanceWhen: already }), step("two")]);
    expect(walkthroughStatus()).toMatchObject({ step: 2 });
    expect(unsubscribed).toHaveBeenCalledTimes(1);
  });
});

describe("a step that says it is done", () => {
  it("says so for a moment when its condition fires, no longer watched, then moves on", () => {
    vi.useFakeTimers();
    const t = trigger();
    showWalkthrough("WeftCut", [step("one", { advanceWhen: t.advanceWhen, doneText: "Done" }), step("two")]);
    t.fire();
    expect(useWalkthroughStore.getState().current).toMatchObject({ index: 0, settled: true });
    expect(t.unsubscribed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SETTLED_MS);
    expect(useWalkthroughStore.getState().current).toMatchObject({ index: 1, settled: false });
  });

  it("gives way to the user: Next moves on once, Back and a close stop the moment", () => {
    vi.useFakeTimers();
    const t = trigger();
    const three = [step("one"), step("two", { advanceWhen: t.advanceWhen, doneText: "Done" }), step("three"), step("four")];
    showWalkthrough("WeftCut", three, { startAt: 1 });
    t.fire();
    nextWalkthroughStep();
    vi.advanceTimersByTime(SETTLED_MS);
    expect(walkthroughStatus()).toMatchObject({ step: 3 });

    showWalkthrough("WeftCut", three, { startAt: 1 });
    t.fire();
    previousWalkthroughStep();
    vi.advanceTimersByTime(SETTLED_MS);
    expect(useWalkthroughStore.getState().current).toMatchObject({ index: 0, settled: false });

    showWalkthrough("WeftCut", three, { startAt: 1 });
    t.fire();
    dismissWalkthrough();
    vi.advanceTimersByTime(SETTLED_MS);
    expect(walkthroughStatus()).toMatchObject({ state: "dismissed", step: 2 });
  });
});

describe("a step that puts something on screen", () => {
  it("runs its show each time it shows, the first step and Back included, and not for the steps around it", () => {
    const shows: string[] = [];
    const steps = THREE.map((s) => ({ ...s, onShow: () => shows.push(s.text) }));
    showWalkthrough("Agent", steps);
    nextWalkthroughStep();
    previousWalkthroughStep();
    expect(shows).toEqual(["one", "two", "one"]);
  });
});

describe("rewording", () => {
  it("swaps the text in place: same walkthrough, step and fold, the step not shown again", () => {
    const onStep = vi.fn();
    const onShow = vi.fn();
    showWalkthrough("Agent", THREE.map((s) => ({ ...s, onShow })), { startAt: 1, collapsible: true, collapsed: true, onStep });
    const before = useWalkthroughStore.getState().current!;
    rewordWalkthrough([step("eins"), step("zwei"), step("drei")]);
    const after = useWalkthroughStore.getState().current!;
    expect(after).toMatchObject({ serial: before.serial, index: 1, collapsed: true });
    expect(after.steps[1]!.text).toBe("zwei");
    expect(onStep).toHaveBeenCalledOnce();
    expect(onShow).toHaveBeenCalledOnce();
  });

  it("changes nothing for a different count of steps, or with none showing", () => {
    showWalkthrough("Agent", THREE);
    rewordWalkthrough([step("eins")]);
    expect(useWalkthroughStore.getState().current!.steps).toBe(THREE);
    dismissWalkthrough();
    rewordWalkthrough(THREE);
    expect(useWalkthroughStore.getState().current).toBeNull();
  });
});

describe("folding", () => {
  it("folds and unfolds a collapsible walkthrough, telling the caller each time", () => {
    const onCollapse = vi.fn();
    showWalkthrough("WeftCut", THREE, { collapsible: true, onCollapse });
    setWalkthroughCollapsed(true);
    setWalkthroughCollapsed(true);
    expect(useWalkthroughStore.getState().current?.collapsed).toBe(true);
    setWalkthroughCollapsed(false);
    expect(onCollapse.mock.calls.map(([c]) => c)).toEqual([true, false]);
  });

  it("starts folded when asked, and only when it is collapsible", () => {
    showWalkthrough("WeftCut", THREE, { collapsible: true, collapsed: true });
    expect(useWalkthroughStore.getState().current?.collapsed).toBe(true);
    showWalkthrough("WeftCut", THREE, { collapsed: true });
    expect(useWalkthroughStore.getState().current?.collapsed).toBe(false);
  });

  it("never folds a walkthrough shown without collapsible", () => {
    showWalkthrough("claude-code", THREE);
    setWalkthroughCollapsed(true);
    expect(useWalkthroughStore.getState().current?.collapsed).toBe(false);
  });
});
