// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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
