// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Real i18n (same side-effect import AppMenuBar pulls in): the assertions
// below run against the en-US strings, so a missing help.* key fails here.
import "../i18n";
import { HelpMenu } from "./HelpMenu";
import { ExampleProjectsHost } from "../examples/ExampleProjectsDialog";
import { ReleaseNotesDialog } from "../releaseNotes/ReleaseNotesDialog";
import { releaseHistory } from "../releaseNotes/releaseNotes";
import {
  AUTHOR_URL,
  ISSUES_URL,
  LICENSE_URL,
  RELEASES_URL,
  REPO_URL,
  THIRD_PARTY_NOTICES_URL,
} from "./links";

const VERSIONS = {
  app: "1.2.3",
  electron: "39.0.0",
  chrome: "142.0.0",
  platform: "linux",
  arch: "x64",
};

function stubApi() {
  const open = vi.fn().mockResolvedValue(undefined);
  const versions = vi.fn().mockResolvedValue(VERSIONS);
  const check = vi.fn().mockResolvedValue({ phase: "current" });
  (window as unknown as { api: unknown }).api = {
    shell: { open },
    app: { versions },
    diagnostics: {
      summary: vi.fn().mockResolvedValue({ available: true, environment: 'WeftCut 1.2.3 | linux x64', previousSession: null }),
    },
    updates: { check, status: vi.fn().mockResolvedValue({ phase: "current" }) },
  };
  return { open, versions, check };
}

afterEach(cleanup);

vi.mock("../ipc", async (importActual) => ({
  ...(await importActual<typeof import("../ipc")>()),
  exampleProjectsStatus: vi.fn(async () => []),
  onExampleProjectsChanged: vi.fn(async () => () => {}),
}));

describe("HelpMenu", () => {
  it("checks updates inside the app and offers the release page", async () => {
    const { open, check } = stubApi();
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("Check for Updates…"));
    expect(check).toHaveBeenCalledOnce();
    expect(await screen.findByText("You are up to date.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Check for Updates" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View Releases" }));
    expect(open).toHaveBeenCalledWith(RELEASES_URL);
  });

  it("shows a progress bar while an update downloads", async () => {
    stubApi();
    const downloading = { phase: "downloading", version: "1.2.4", percent: 42 };
    const api = (window as unknown as { api: { updates: Record<string, unknown> } }).api;
    api.updates.check = vi.fn().mockResolvedValue(downloading);
    api.updates.status = vi.fn().mockResolvedValue(downloading);
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("Check for Updates…"));
    expect(await screen.findByText("Downloading 1.2.4… 42%")).toBeTruthy();
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
  });

  it("prepares a GitHub draft only after the user opens the report dialog and chooses GitHub", async () => {
    const { open } = stubApi();
    render(<HelpMenu />);
    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("Report an Issue…"));
    expect(open).not.toHaveBeenCalled();
    const button = await screen.findByRole('button', { name: 'Open GitHub Issue' });
    expect(screen.getByRole("dialog", { name: "Report an Issue" })).toBeTruthy();
    await screen.findByText('WeftCut 1.2.3 | linux x64');
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe(`${ISSUES_URL}/new`);
    expect(url.searchParams.get('template')).toBe('bug_report.yml');
    expect(url.searchParams.get('version')).toContain('WeftCut 1.2.3');
  });

  it("shows the main-process version identity in the About dialog", async () => {
    const { versions } = stubApi();
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("About WeftCut"));

    expect(versions).toHaveBeenCalledOnce();
    expect(await screen.findByText("Version 1.2.3")).toBeTruthy();
  });

  it("links the author card, licenses, and support action in the About dialog", async () => {
    const { open } = stubApi();
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("About WeftCut"));

    expect(await screen.findByText("UncleChair")).toBeTruthy();
    expect(screen.getByText("Directed & Coded by")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
    expect(open).toHaveBeenCalledWith(AUTHOR_URL);

    fireEvent.click(screen.getByRole("button", { name: "MIT" }));
    expect(open).toHaveBeenCalledWith(LICENSE_URL);

    fireEvent.click(
      screen.getByRole("button", { name: "THIRD-PARTY-NOTICES.md" }),
    );
    expect(open).toHaveBeenCalledWith(THIRD_PARTY_NOTICES_URL);

    fireEvent.click(screen.getByRole("button", { name: "Support on GitHub" }));
    expect(open).toHaveBeenCalledWith(REPO_URL);
  });

  it("opens this version's release notes from What's New", async () => {
    const { versions, open } = stubApi();
    versions.mockResolvedValue({ ...VERSIONS, app: "0.9.0" });
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    const item = await screen.findByText("What's New…");
    await vi.waitFor(() => expect(item.closest("[aria-disabled='true'],[data-disabled]")).toBeNull());
    fireEvent.click(item);
    expect(await screen.findByRole("dialog", { name: "What's New in WeftCut 0.9.0" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Full Release Notes" }));
    expect(open).toHaveBeenCalledWith(`${RELEASES_URL}/tag/v0.9.0`);
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps each version's advice inside its card in history and opens the chosen release page", async () => {
    const { versions, open } = stubApi();
    versions.mockResolvedValue({ ...VERSIONS, app: "0.9.2" });
    render(<HelpMenu />);
    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    const item = await screen.findByText("What's New…");
    await vi.waitFor(() => expect(item.closest("[aria-disabled='true'],[data-disabled]")).toBeNull());
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: "What's New in WeftCut" });
    const sections = [...dialog.querySelectorAll("details")];
    expect(sections.map(s => s.querySelector("summary strong")?.textContent)).toEqual(["0.9.2", "0.9.1", "0.9.0"]);
    expect(sections.filter(s => s.open)).toEqual([sections[0]]);
    // History view has no upgrade range strip; each version keeps its advice inside its own card.
    expect(dialog.querySelector(".release-upgrade-strip")).toBeNull();
    expect(screen.getByText(/Still using 0.8/).closest("details")).toBe(sections[2]);
    const older = sections[1]!;
    fireEvent.click(older.querySelector("summary")!);
    expect(older.open).toBe(true);
    fireEvent.click(older.querySelector("button")!);
    expect(open).toHaveBeenCalledWith(`${RELEASES_URL}/tag/v0.9.1`);
  });

  it("shows the upgrade range and flags collapsed versions with advice on multi-version upgrade", () => {
    stubApi();
    const notes = releaseHistory("0.9.2");
    render(<ReleaseNotesDialog notes={notes} fromVersion="0.8.1" onClose={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "What's New in WeftCut" });
    expect(dialog.textContent).toContain("0.8.1 → 0.9.2");
    expect(dialog.textContent).toContain("3 releases included");
    const sections = [...dialog.querySelectorAll("details")];
    expect(sections[0]!.querySelector(".release-badge--notice")).toBeNull();
    expect(sections[1]!.querySelector(".release-badge--notice")).not.toBeNull();
    expect(sections[2]!.querySelector(".release-badge--notice")).not.toBeNull();
  });

  it("shows the upgrade range pill in the header for a single-version upgrade", () => {
    stubApi();
    const notes = releaseHistory("0.9.2").slice(0, 1);
    render(<ReleaseNotesDialog notes={notes} fromVersion="0.9.1" onClose={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "What's New in WeftCut 0.9.2" });
    expect(dialog.querySelector("header .release-range-pill")?.textContent).toBe("0.9.1 → 0.9.2");
    expect(dialog.querySelector(".release-upgrade-strip")).toBeNull();
  });

  it("offers What's New only for a version that has release notes", async () => {
    const { versions } = stubApi();
    // Older than every bundled note: any later version shows the newest notes at or below it.
    versions.mockResolvedValue({ ...VERSIONS, app: "0.0.1" });
    render(<HelpMenu />);
    // The item is disabled until the version is known too: let main's reply
    // land first, so only the missing notes can keep it disabled.
    await act(async () => { await versions.mock.results[0]!.value; });

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    const item = await screen.findByText("What's New…");
    expect(item.closest("[aria-disabled='true'],[data-disabled]")).not.toBeNull();
  });

  it("opens the interactive Keyboard Shortcuts reference from Help", async () => {
    stubApi();
    render(<HelpMenu />);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("Keyboard Shortcuts…"));

    const dialog = screen.getByRole("dialog", { name: "Keyboard Shortcuts" });
    expect(dialog.querySelector('[data-kbd-key="q"]')?.classList.contains("is-bound")).toBe(true);
  });

  it("opens the example projects dialog", async () => {
    stubApi();
    // The dialog follows the pack runs; nothing runs here.
    (window as unknown as { api: Record<string, unknown> }).api.on = vi.fn(() => () => {});
    render(<><HelpMenu /><ExampleProjectsHost /></>);

    fireEvent.click(screen.getByRole("button", { name: /Help/ }));
    fireEvent.click(await screen.findByText("Example Project: Threads…"));

    expect(await screen.findByRole("dialog", { name: "Example project: Threads" })).toBeTruthy();
  });
});
