// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppFloat } from "./AppFloat";

// jsdom has no PointerEvent; the card's drag reads only coordinates and button.
if (typeof window !== "undefined" && !window.PointerEvent) {
  (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;
}

afterEach(cleanup);

function renderFloat(props: { onClose?: () => void; placeKey?: string; withAnchor?: boolean } = {}) {
  const anchor = document.createElement("div");
  document.body.appendChild(anchor);
  const view = render(
    <>
      <button type="button">Editor</button>
      <AppFloat
        title="Card"
        anchor={props.withAnchor === false ? null : anchor}
        placeKey={props.placeKey}
        onClose={props.onClose}
        data-testid="float"
      >
        <textarea aria-label="Text" />
      </AppFloat>
    </>,
  );
  const card = () => screen.getByTestId("float");
  const rerender = (next: { placeKey?: string }) =>
    view.rerender(
      <>
        <button type="button">Editor</button>
        <AppFloat title="Card" anchor={anchor} placeKey={next.placeKey} onClose={props.onClose} data-testid="float">
          <textarea aria-label="Text" />
        </AppFloat>
      </>,
    );
  return { card, rerender, unmount: view.unmount };
}

function dragBy(target: Element, dx: number, dy: number) {
  fireEvent.pointerDown(target, { button: 0, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(target, { clientX: 100 + dx, clientY: 100 + dy });
  fireEvent.pointerUp(target, { clientX: 100 + dx, clientY: 100 + dy });
}

describe("AppFloat", () => {
  it("is a non-modal dialog that a press outside leaves open", () => {
    const onClose = vi.fn();
    const { card } = renderFloat({ onClose });
    expect(card().getAttribute("role")).toBe("dialog");
    expect(card().getAttribute("aria-modal")).toBe("false");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Editor" }), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Editor" }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("owns Escape only while the focus is inside it", () => {
    const onClose = vi.fn();
    const windowSaw = vi.fn();
    window.addEventListener("keydown", windowSaw);
    try {
      renderFloat({ onClose });
      const editor = screen.getByRole("button", { name: "Editor" });
      editor.focus();
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(windowSaw).toHaveBeenCalledTimes(1);

      const text = screen.getByLabelText("Text");
      text.focus();
      fireEvent.keyDown(text, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(windowSaw).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowSaw);
    }
  });

  it("leaves the Escape that ends an IME composition to the input method", () => {
    const onClose = vi.fn();
    renderFloat({ onClose });
    const text = screen.getByLabelText("Text");
    fireEvent.keyDown(text, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("without onClose has no close button and lets Escape pass", () => {
    const windowSaw = vi.fn();
    window.addEventListener("keydown", windowSaw);
    try {
      renderFloat();
      expect(screen.queryByLabelText("modal.close")).toBeNull();
      fireEvent.keyDown(screen.getByLabelText("Text"), { key: "Escape" });
      expect(windowSaw).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowSaw);
    }
  });

  it("follows its anchor until its bare surface is dragged, then sits where it was dropped", () => {
    const { card } = renderFloat({ onClose: () => {} });
    expect(card().dataset.float).toBe("following");
    dragBy(card(), 40, 30);
    expect(card().dataset.float).toBe("detached");
    // jsdom lays the card out at the origin: it moved by the pointer's travel.
    expect(card().style.left).toBe("40px");
    expect(card().style.top).toBe("30px");
  });

  it("treats a press that barely moves as a click, which focuses the card", () => {
    const { card } = renderFloat({ onClose: () => {} });
    dragBy(card(), 1, 1);
    expect(card().dataset.float).toBe("following");
    expect(document.activeElement).toBe(card());
  });

  it("never drags from a control inside it", () => {
    const { card } = renderFloat({ onClose: () => {} });
    dragBy(screen.getByLabelText("Text"), 40, 30);
    dragBy(screen.getByLabelText("modal.close"), 40, 30);
    expect(card().dataset.float).toBe("following");
  });

  it("keeps Escape in reach after it is handled: re-attached, or dragged while the editor held the focus", () => {
    const onClose = vi.fn();
    const { card } = renderFloat({ onClose });
    const editor = screen.getByRole("button", { name: "Editor" });
    editor.focus();
    dragBy(card(), 40, 30);
    expect(document.activeElement, "a drag from outside hands the focus to the card").toBe(card());

    const reattach = screen.getByRole("button", { name: "float.reattach", hidden: true });
    reattach.focus();
    fireEvent.click(reattach);
    expect(document.activeElement, "the re-attach button leaves, the focus stays in the card").toBe(card());
    fireEvent.keyDown(card(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("names its header buttons in the app's tooltip, which leaves Escape to the card", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const { card } = renderFloat({ onClose });
      const close = screen.getByLabelText("modal.close");
      expect(close.hasAttribute("title"), "no native tooltip beside the app's").toBe(false);
      const box = close.parentElement!;
      fireEvent.pointerEnter(box, { pointerType: "mouse" });
      fireEvent.mouseEnter(box);
      fireEvent.mouseMove(close);
      act(() => { vi.advanceTimersByTime(1000); });
      expect(document.querySelector(".app-tooltip")?.textContent).toBe("modal.close");

      const text = screen.getByLabelText("Text");
      text.focus();
      fireEvent.keyDown(text, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(card()).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the caret where it was when picked up mid-sentence", () => {
    const { card } = renderFloat({ onClose: () => {} });
    const text = screen.getByLabelText("Text");
    text.focus();
    dragBy(card(), 40, 30);
    expect(document.activeElement).toBe(text);
  });

  it("goes back to its anchor from the re-attach button, and when its owner picks a new place", () => {
    const { card, rerender } = renderFloat({ onClose: () => {}, placeKey: "a" });
    dragBy(card(), 40, 30);
    fireEvent.click(screen.getByRole("button", { name: "float.reattach", hidden: true }));
    expect(card().dataset.float).toBe("following");

    dragBy(card(), 40, 30);
    rerender({ placeKey: "b" });
    expect(card().dataset.float).toBe("following");
  });

  it("offers no way back when it has no anchor to go back to", () => {
    const { card } = renderFloat({ onClose: () => {}, withAnchor: false });
    expect(card().dataset.float).toBe("waiting");
    dragBy(card(), 40, 30);
    expect(card().dataset.float).toBe("detached");
    expect(screen.queryByRole("button", { name: "float.reattach", hidden: true })).toBeNull();
  });

  it("moves by arrow keys when the card itself has the focus, never from its text", () => {
    const { card } = renderFloat({ onClose: () => {} });
    fireEvent.keyDown(screen.getByLabelText("Text"), { key: "ArrowRight" });
    expect(card().dataset.float).toBe("following");

    // jsdom has no layout: the card reports the place its style gives it.
    const el = card();
    vi.spyOn(el, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(Number.parseFloat(el.style.left) || 100, Number.parseFloat(el.style.top) || 100, 0, 0),
    );
    el.focus();
    fireEvent.keyDown(el, { key: "ArrowRight" });
    fireEvent.keyDown(el, { key: "ArrowDown", shiftKey: true });
    expect(el.dataset.float).toBe("detached");
    const right = Number.parseFloat(el.style.left) - 100, down = Number.parseFloat(el.style.top) - 100;
    expect(right).toBeGreaterThan(0);
    expect(down, "Shift moves further than a plain arrow").toBeGreaterThan(right);
  });

  it("follows an anchor moved by a scroll it is not inside, and by its own restyle", async () => {
    // A timeline mark: moved by a scroll-driven animation, so neither the
    // scroll nor the move reaches the anchor's own ancestors. The layout-shift
    // observer stays silent here, as it does once the anchor has left the screen.
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
    // jsdom's viewport has no size, which would clamp the card to its corner.
    const html = document.documentElement;
    Object.defineProperty(html, "clientWidth", { value: 1600, configurable: true });
    Object.defineProperty(html, "clientHeight", { value: 900, configurable: true });
    let left = 300;
    const anchor = document.createElement("div");
    anchor.getBoundingClientRect = () => new DOMRect(left, 20, 100, 200);
    const scroller = document.createElement("div");
    document.body.append(anchor, scroller);
    render(<AppFloat title="Card" anchor={anchor} placement="right-start" data-testid="float"><p>x</p></AppFloat>);
    const card = screen.getByTestId("float");
    const x = () => Number(/translate\((-?[\d.]+)px/.exec(card.style.transform)?.[1]);
    await waitFor(() => expect(x()).toBeGreaterThan(400));
    const start = x();

    left = 600;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(x(), "a scroll anywhere re-places the card").toBe(start + 300));

    left = 100;
    anchor.style.left = "100px";
    await waitFor(() => expect(x(), "the anchor's restyle re-places the card").toBe(start - 200));
    anchor.remove();
    scroller.remove();
    Reflect.deleteProperty(html, "clientWidth");
    Reflect.deleteProperty(html, "clientHeight");
    vi.unstubAllGlobals();
  });

  it("hands the focus back to where it was when it closes with the focus inside", () => {
    const editor = document.createElement("button");
    document.body.appendChild(editor);
    editor.focus();
    const { unmount } = render(
      <AppFloat title="Card" anchor={null} onClose={() => {}}>
        <textarea aria-label="Text" autoFocus />
      </AppFloat>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText("Text"));
    unmount();
    expect(document.activeElement).toBe(editor);
    editor.remove();
  });
});
