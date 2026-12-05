// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppNumberField } from "./AppNumberField";
import "../i18n";

afterEach(cleanup);

// Call sites like font_size / speed mirror the typed value into `value` via
// onValueChange (so the controlled input follows typing). The debounced
// auto-commit must still fire for them — the dedup guard must not mistake the
// mirrored value for an already-committed one.
function Mirrored({ onCommit }: { onCommit: (n: number) => void }) {
  const [v, setV] = useState(0);
  return <AppNumberField value={v} onValueChange={setV} onCommit={onCommit} ariaLabel="x" />;
}

describe("AppNumberField", () => {
  it("emits live numeric changes via onValueChange", async () => {
    const onValueChange = vi.fn();
    render(<AppNumberField value={0} onValueChange={onValueChange} ariaLabel="x" />);
    await userEvent.type(screen.getByLabelText("x"), "5");
    expect(onValueChange).toHaveBeenLastCalledWith(5);
  });

  it("fires onCommit on blur, not on every keystroke", async () => {
    const onCommit = vi.fn();
    render(<AppNumberField value={0} onValueChange={() => {}} onCommit={onCommit} ariaLabel="x" />);
    const el = screen.getByLabelText("x");
    await userEvent.type(el, "12");
    expect(onCommit).not.toHaveBeenCalled();
    // Click outside to blur through the full event chain (more faithful than
    // a raw el.blur()): exercises Base UI's inputBlur commit path.
    await userEvent.click(document.body);
    expect(onCommit).toHaveBeenCalledWith(12);
  });

  it("commits the typed value on Enter at once, and neither the debounce nor the blur after it commits again", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const onCommit = vi.fn();
      const onBlur = vi.fn();
      render(<AppNumberField value={0} onValueChange={() => {}} onCommit={onCommit} onBlur={onBlur} ariaLabel="x" />);
      const input = screen.getByLabelText("x") as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: "12" } });
      expect(onCommit).not.toHaveBeenCalled();

      fireEvent.keyDown(input, { key: "Enter" });
      expect(onCommit).toHaveBeenCalledWith(12);

      act(() => { vi.runOnlyPendingTimers(); });
      act(() => { input.blur(); });
      // The blur reached the input's handlers, Base UI's commit among them.
      expect(onBlur).toHaveBeenCalled();
      expect(onCommit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits nothing on Enter when nothing was typed", () => {
    const onCommit = vi.fn();
    // A stored value finer than the displayed text: committing the text would
    // round it.
    render(<AppNumberField value={10.373737373737374} onValueChange={() => {}} onCommit={onCommit} ariaLabel="x" />);
    const input = screen.getByLabelText("x");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
  });

  // Real timers wherever userEvent drives the blur: its click does not run on
  // a fake clock (a direct `blur()` does, as the Enter test above shows). The
  // debounce's length is tuning; these tests wait for its commit.
  const committed = (onCommit: ReturnType<typeof vi.fn>, value: number) =>
    vi.waitFor(() => expect(onCommit).toHaveBeenCalledWith(value), { timeout: 10_000 });

  it("auto-commits the typed value after the debounce window, not before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const onCommit = vi.fn();
      render(<AppNumberField value={0} onValueChange={() => {}} onCommit={onCommit} ariaLabel="x" />);
      const input = screen.getByLabelText("x");
      fireEvent.change(input, { target: { value: "1" } });
      fireEvent.change(input, { target: { value: "12" } });
      // No keystroke commits by itself; the debounce does, once, with the whole value.
      expect(onCommit).not.toHaveBeenCalled();
      act(() => { vi.runOnlyPendingTimers(); });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-commits when the call site mirrors the value via onValueChange", async () => {
    const onCommit = vi.fn();
    render(<Mirrored onCommit={onCommit} />);
    await userEvent.type(screen.getByLabelText("x"), "7");
    await committed(onCommit, 7);
  }, 20_000);

  it("does not re-commit on blur after a debounced commit (dedup guard)", async () => {
    const onCommit = vi.fn();
    render(<AppNumberField value={0} onValueChange={() => {}} onCommit={onCommit} ariaLabel="x" />);
    await userEvent.type(screen.getByLabelText("x"), "12");
    await committed(onCommit, 12);
    expect(onCommit).toHaveBeenCalledTimes(1);
    // Blur through the full event chain → Base UI's inputBlur commit fires
    // onValueCommitted(12) again; the dedup guard must suppress the duplicate.
    await userEvent.click(document.body);
    expect(onCommit).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("never blocks the submit of a form it sits in, even off its step grid", () => {
    // 5 is off the grid 0.5, 1.5, … that min 0.5 and step 1 describe.
    render(
      <form aria-label="f">
        <AppNumberField value={5} min={0.5} step={1} onValueChange={() => {}} ariaLabel="x" />
      </form>,
    );
    expect((screen.getByRole("form", { name: "f" }) as HTMLFormElement).checkValidity()).toBe(true);
  });

  it("says the range under the field while the typed text is outside it, and clamps on blur", async () => {
    const onCommit = vi.fn();
    function Field() {
      const [v, setV] = useState(5);
      return <AppNumberField value={v} min={0.5} max={600} rangeHint onValueChange={setV} onCommit={onCommit} ariaLabel="x" />;
    }
    render(<Field />);
    const input = screen.getByLabelText("x") as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, "700");
    const hint = screen.getByText("Range 0.5–600");
    expect(input.getAttribute("aria-describedby")).toBe(hint.id);
    await userEvent.click(document.body);
    expect(screen.queryByText("Range 0.5–600")).toBeNull();
    expect(input.value).toBe("600");
    expect(onCommit).toHaveBeenLastCalledWith(600);
  });

  it("says nothing for in-range text, or without rangeHint", async () => {
    render(<>
      <AppNumberField value={5} min={0.5} max={600} rangeHint onValueChange={() => {}} ariaLabel="a" />
      <AppNumberField value={5} min={0.5} max={600} onValueChange={() => {}} ariaLabel="b" />
    </>);
    await userEvent.type(screen.getByLabelText("a"), "0");
    expect(screen.queryByText(/Range/)).toBeNull();
    // Out of range, so only the missing rangeHint keeps it quiet.
    const b = screen.getByLabelText("b");
    await userEvent.clear(b);
    await userEvent.type(b, "700");
    expect(screen.queryByText(/Range/)).toBeNull();
  });

  it("disables the input", () => {
    render(<AppNumberField value={1} onValueChange={() => {}} disabled ariaLabel="x" />);
    expect((screen.getByLabelText("x") as HTMLInputElement).disabled).toBe(true);
  });

  it("renders an empty field when value is null", () => {
    render(<AppNumberField value={null} onValueChange={() => {}} ariaLabel="x" />);
    expect((screen.getByLabelText("x") as HTMLInputElement).value).toBe("");
  });

  it("calls onClear (not onValueChange) when an optional field is cleared", async () => {
    const onValueChange = vi.fn();
    const onClear = vi.fn();
    render(
      <AppNumberField value={5} onValueChange={onValueChange} onClear={onClear} ariaLabel="x" />,
    );
    await userEvent.clear(screen.getByLabelText("x"));
    expect(onClear).toHaveBeenCalled();
    expect(onValueChange).not.toHaveBeenCalledWith(null);
  });
});
