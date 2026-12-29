// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../i18n";

const ipc = vi.hoisted(() => ({ appSettingsSet: vi.fn() }));
vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  ...ipc,
}));

import { APP_SETTINGS_DEFAULTS } from "../../shared/app-settings";
import { HelpMenu } from "../app/HelpMenu";
import { useAppSettingsStore } from "../settings/appSettingsStore";
import { LaunchReleaseNotes } from "./ReleaseNotesDialog";
import { enqueuePrompt, promptsIdle } from "../prompts/promptQueue";

const DIALOG = { name: "What's New in WeftCut 0.9.0" };
const backdrop = () => document.querySelector('[data-slot="dialog-overlay"]')!;

beforeEach(() => {
  // The launch dialog never opens by itself in dev and E2E builds.
  vi.stubEnv("DEV", false);
  vi.stubEnv("VITE_WEFTCUT_E2E", "");
  ipc.appSettingsSet.mockReset().mockResolvedValue(APP_SETTINGS_DEFAULTS);
  useAppSettingsStore.setState({ settings: APP_SETTINGS_DEFAULTS, loaded: true });
  (window as unknown as { api: unknown }).api = {
    app: { versions: vi.fn().mockResolvedValue({ app: "0.9.0", electron: "", chrome: "", platform: "linux", arch: "x64" }) },
  };
});
afterEach(() => {
  cleanup();
  expect(promptsIdle()).toBe(true);
  vi.unstubAllEnvs();
  useAppSettingsStore.setState({ settings: APP_SETTINGS_DEFAULTS, loaded: false });
});

describe("release notes closing", () => {
  it("at launch, a backdrop click neither closes the notes nor marks them seen", async () => {
    const user = userEvent.setup();
    render(<LaunchReleaseNotes />);
    await screen.findByRole("dialog", DIALOG);

    await user.click(backdrop());
    expect(screen.getByRole("dialog", DIALOG)).toBeTruthy();
    expect(ipc.appSettingsSet).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ipc.appSettingsSet).toHaveBeenCalledWith({ release_notes_seen_version: "0.9.0" });
  });

  it("from Help, a backdrop click closes them", async () => {
    const user = userEvent.setup();
    render(<HelpMenu />);
    await user.click(screen.getByRole("button", { name: /Help/ }));
    const item = await screen.findByText("What's New…");
    await vi.waitFor(() => expect(item.closest("[aria-disabled='true'],[data-disabled]")).toBeNull());
    await user.click(item);
    await screen.findByRole("dialog", DIALOG);

    await user.click(backdrop());
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("release notes in the prompt queue", () => {
  it("at launch, wait for the previous-session report to close", async () => {
    const report = enqueuePrompt("previous-session", () => {});
    render(<LaunchReleaseNotes />);
    // The versions read is the witness that the notes know they have something to show.
    await vi.waitFor(() => expect(window.api.app.versions).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("dialog", DIALOG)).toBeNull();
    act(() => report.done());
    expect(await screen.findByRole("dialog", DIALOG)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Got it" }));
  });

  it("from Help, show at once while a launch dialog holds the queue", async () => {
    const report = enqueuePrompt("previous-session", () => {});
    const user = userEvent.setup();
    render(<HelpMenu />);
    await user.click(screen.getByRole("button", { name: /Help/ }));
    const item = await screen.findByText("What's New…");
    await vi.waitFor(() => expect(item.closest("[aria-disabled='true'],[data-disabled]")).toBeNull());
    await user.click(item);
    expect(await screen.findByRole("dialog", DIALOG)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Got it" }));
    report.done();
  });
});
