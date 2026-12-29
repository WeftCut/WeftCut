// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import "../i18n";

import { AppDialog } from "./AppDialog";

afterEach(cleanup);

const backdrop = () => document.querySelector('[data-slot="dialog-overlay"]')!;
const closeButton = () => screen.queryByRole("button", { name: "Close" });

describe("AppDialog closing", () => {
  it("closes on a backdrop click, Escape and ✕ by default", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AppDialog title="T" panelClassName="p" onClose={onClose}>body</AppDialog>);
    await user.click(backdrop());
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
    await user.click(closeButton()!);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("with dismissOnPointerOutside off, only Escape and ✕ close it", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <AppDialog title="T" panelClassName="p" onClose={onClose} dismissOnPointerOutside={false}>body</AppDialog>,
    );
    await user.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(closeButton()!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("without onClose, stays open and draws no ✕", async () => {
    const user = userEvent.setup();
    render(<AppDialog title="T" panelClassName="p">body</AppDialog>);
    await user.click(backdrop());
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "T" })).toBeTruthy();
    expect(closeButton()).toBeNull();
  });
});

describe("AppDialog stacking", () => {
  const overlays = () => document.querySelectorAll('[data-slot="dialog-overlay"]');
  /** The dialog whose portal holds the one backdrop. */
  const dimmed = () => overlays()[0]!.parentElement!.querySelector('[role="dialog"]')!;

  it("draws one backdrop, the last opened dialog's, wherever each is mounted", () => {
    // The first dialog sits deep in its tree; the second opens beside it, not inside it.
    const deep = render(<div><div><AppDialog title="Deep" panelClassName="p" onClose={() => {}}>a</AppDialog></div></div>);
    expect(overlays()).toHaveLength(1);
    const beside = render(<AppDialog title="Beside" panelClassName="p" onClose={() => {}}>b</AppDialog>);
    expect(overlays()).toHaveLength(1);
    expect(dimmed()).toBe(screen.getByRole("dialog", { name: "Beside" }));
    beside.unmount();
    expect(overlays()).toHaveLength(1);
    expect(dimmed()).toBe(screen.getByRole("dialog", { name: "Deep" }));
    deep.unmount();
  });

  it("puts a dialog opened from a dialog on top of it, with one backdrop", async () => {
    function Outer() {
      const [inner, setInner] = useState(false);
      return (
        <AppDialog title="Outer" panelClassName="p" onClose={() => {}}>
          <button type="button" onClick={() => setInner(true)}>more</button>
          {inner && <AppDialog title="Inner" panelClassName="p" onClose={() => setInner(false)}>i</AppDialog>}
        </AppDialog>
      );
    }
    const user = userEvent.setup();
    render(<Outer />);
    await user.click(screen.getByRole("button", { name: "more" }));
    expect(overlays()).toHaveLength(1);
    expect(dimmed()).toBe(screen.getByRole("dialog", { name: "Inner" }));
  });

  it("Escape closes only the top dialog of two opened side by side", () => {
    const under = vi.fn(), top = vi.fn();
    render(<AppDialog title="Under" panelClassName="p" onClose={under}>a</AppDialog>);
    render(<AppDialog title="Top" panelClassName="p" onClose={top}>b</AppDialog>);
    // Pressed with the focus fallen back to the document, where every open
    // dialog's Escape listener hears the key.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(top).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
  });

  it("a click on the top dialog's backdrop closes that dialog alone", async () => {
    const user = userEvent.setup();
    const under = vi.fn(), top = vi.fn();
    render(<AppDialog title="Under" panelClassName="p" onClose={under}>a</AppDialog>);
    render(<AppDialog title="Top" panelClassName="p" onClose={top}>b</AppDialog>);
    await user.click(backdrop());
    expect(top).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
  });
});
