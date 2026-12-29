// @vitest-environment jsdom
//
// The examples dialog: what each card offers for where its pack and its copy
// stand, what a running open shows, and the one line a failure gets.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ExampleOpenResult, ExampleStatus } from "../ipc";

const ipc = vi.hoisted(() => ({
  exampleProjectsStatus: vi.fn(),
  exampleProjectsOpen: vi.fn(),
  exampleProjectsCancel: vi.fn(async () => {}),
  exampleProjectsRemoveDownload: vi.fn(async () => {}),
  exampleProjectsWalkthrough: vi.fn(async () => {}),
  onExampleProjectsChanged: vi.fn(),
}));
vi.mock("../ipc", async (importActual) => ({ ...(await importActual<typeof import("../ipc")>()), ...ipc }));
vi.mock("@/bridge/events", () => ({ listen: vi.fn(async () => () => {}) }));

import "../i18n";
import { ExampleProjectsDialog } from "./ExampleProjectsDialog";
import { exampleFilm } from "./exampleFilms";
import { useExampleProjectsStore } from "./exampleProjectsStore";
import { useProjectOpenOverlayStore, resetProjectOpenOverlay } from "../startup/projectOpenOverlayStore";
import { CONTENT_CATALOG } from "../../shared/content-catalog";

/// The finished pack's pinned size: what the dialog reads from main's status.
const PACK_SIZE_BYTES = Object.values(CONTENT_CATALOG.find((i) => i.id === "threads-finished")!.platforms)[0]!.bytes;

function status(id: ExampleStatus["id"], more: Partial<ExampleStatus> = {}): ExampleStatus {
  return { id, bytes: PACK_SIZE_BYTES, pack: { state: "absent" }, folder: null, walkthrough: null, ...more };
}

/// main's push, captured from the subscription the dialog makes.
let push: (statuses: ExampleStatus[]) => void = () => {};

function renderDialog(statuses: ExampleStatus[]) {
  ipc.exampleProjectsStatus.mockResolvedValue(statuses);
  render(<ExampleProjectsDialog film={exampleFilm("threads")} onClose={() => {}} />);
}

const card = (title: string) => screen.getByRole("region", { name: title });
const finished = () => card("Full project");
const materials = () => card("Start from the materials");
const downloadLabel = `Download and open · ${Math.round(PACK_SIZE_BYTES / 1e6)} MB`;

beforeEach(() => {
  ipc.onExampleProjectsChanged.mockImplementation(async (cb: (s: ExampleStatus[]) => void) => {
    push = cb;
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  useExampleProjectsStore.setState({ statuses: null, opening: {}, latest: null, problems: {} });
  resetProjectOpenOverlay();
  for (const fn of Object.values(ipc)) fn.mockClear();
});

describe("what each card offers", () => {
  it("offers a download with its size when nothing is on this machine", async () => {
    renderDialog([status("threads-finished"), status("threads-materials")]);
    expect(await within(finished()).findByRole("button", { name: downloadLabel })).toBeTruthy();
    expect(within(materials()).getByRole("button", { name: downloadLabel })).toBeTruthy();
    expect(within(finished()).getByText(/Not downloaded/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove download" })).toBeNull();
  });

  it("opens a downloaded pack without offering the download again, and offers removing it", async () => {
    const user = userEvent.setup();
    renderDialog([status("threads-finished", { pack: { state: "cached" } }), status("threads-materials")]);
    const open = await within(finished()).findByRole("button", { name: "Open" });
    expect(within(finished()).getByText(/Downloaded/)).toBeTruthy();
    await user.click(within(finished()).getByRole("button", { name: "Remove download" }));
    expect(ipc.exampleProjectsRemoveDownload).toHaveBeenCalledWith("threads-finished");
    expect(within(materials()).queryByRole("button", { name: "Remove download" })).toBeNull();
    ipc.exampleProjectsOpen.mockResolvedValue({ outcome: "opened", dir: "/home/u/Documents/Threads" });
    await user.click(open);
    expect(ipc.exampleProjectsOpen).toHaveBeenCalledWith("threads-finished", false);
  });

  it("offers Continue and Start over for a materials copy; Continue brings its walkthrough back first", async () => {
    const user = userEvent.setup();
    const folder = "/home/u/Documents/Threads materials";
    renderDialog([
      status("threads-finished", { folder: "/home/u/Documents/Threads" }),
      status("threads-materials", { folder, walkthrough: { step: 2, closed: true } }),
    ]);
    expect(await within(finished()).findByRole("button", { name: "Open" })).toBeTruthy();
    const calls: string[] = [];
    ipc.exampleProjectsWalkthrough.mockImplementation(async (...args: unknown[]) => { calls.push(`walkthrough ${JSON.stringify(args)}`); });
    ipc.exampleProjectsOpen.mockImplementation(async (...args: unknown[]) => {
      calls.push(`open ${JSON.stringify(args)}`);
      return { outcome: "opened", dir: folder };
    });
    await user.click(within(materials()).getByRole("button", { name: "Continue" }));
    expect(calls).toEqual([`walkthrough ["threads-materials",2,false]`, `open ["threads-materials",false]`]);

    await user.click(within(materials()).getByRole("button", { name: "Start over" }));
    expect(ipc.exampleProjectsOpen).toHaveBeenLastCalledWith("threads-materials", true);
    expect(ipc.exampleProjectsWalkthrough).toHaveBeenCalledOnce();
  });

  it("covers a recorded copy's open as a Recent open does, and lifts the cover when nothing new opened", async () => {
    const user = userEvent.setup();
    renderDialog([status("threads-finished", { folder: "/home/u/Documents/Threads" }), status("threads-materials")]);
    let settle: (r: ExampleOpenResult) => void = () => {};
    ipc.exampleProjectsOpen.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await user.click(await within(finished()).findByRole("button", { name: "Open" }));
    expect(useProjectOpenOverlayStore.getState()).toMatchObject({ phase: "opening", projectName: "Threads" });
    // The copy was the project already open: main announces nothing.
    await act(async () => settle({ outcome: "opened", dir: "/home/u/Documents/Threads" }));
    expect(useProjectOpenOverlayStore.getState().phase).toBe("idle");
  });
});

describe("a running open", () => {
  it("shows the download's percent, a Cancel, and that it opens by itself", async () => {
    const user = userEvent.setup();
    renderDialog([status("threads-finished"), status("threads-materials")]);
    ipc.exampleProjectsOpen.mockReturnValue(new Promise(() => {}));
    await user.click(await within(finished()).findByRole("button", { name: downloadLabel }));
    act(() => push([
      status("threads-finished", { pack: { state: "downloading", received: PACK_SIZE_BYTES * 0.42, total: PACK_SIZE_BYTES } }),
      status("threads-materials"),
    ]));
    const bar = within(finished()).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(within(finished()).getByText("Opens by itself when the download finishes")).toBeTruthy();
    expect(within(finished()).queryByRole("button", { name: downloadLabel })).toBeNull();
    // The keyboard stays in the card: the button pressed is gone, Cancel has the focus.
    expect(document.activeElement).toBe(within(finished()).getByRole("button", { name: "Cancel" }));
    await user.click(within(finished()).getByRole("button", { name: "Cancel" }));
    expect(ipc.exampleProjectsCancel).toHaveBeenCalledWith("threads-finished");
  });

  it("does not offer removing a pack while its open runs", async () => {
    const user = userEvent.setup();
    renderDialog([status("threads-finished", { pack: { state: "cached" } }), status("threads-materials")]);
    ipc.exampleProjectsOpen.mockReturnValue(new Promise(() => {}));
    await user.click(await within(finished()).findByRole("button", { name: "Open" }));
    expect(within(finished()).queryByRole("button", { name: "Remove download" })).toBeNull();
    expect(within(finished()).getByText("Opening…")).toBeTruthy();
  });

  it("does not promise to open a download main resumed on its own, and offers to open it once done", async () => {
    const user = userEvent.setup();
    renderDialog([
      status("threads-finished"),
      status("threads-materials", { pack: { state: "downloading", received: 0, total: PACK_SIZE_BYTES } }),
    ]);
    const open = await within(materials()).findByRole("button", { name: "Open when downloaded" });
    expect(within(materials()).queryByText("Opens by itself when the download finishes")).toBeNull();
    ipc.exampleProjectsOpen.mockReturnValue(new Promise(() => {}));
    await user.click(open);
    expect(ipc.exampleProjectsOpen).toHaveBeenCalledWith("threads-materials", false);
    expect(within(materials()).getByText("Opens by itself when the download finishes")).toBeTruthy();
  });
});

describe("a failure gets one line", () => {
  async function failWith(result: ExampleOpenResult): Promise<string> {
    const user = userEvent.setup();
    renderDialog([status("threads-finished"), status("threads-materials")]);
    ipc.exampleProjectsOpen.mockResolvedValue(result);
    await user.click(await within(finished()).findByRole("button", { name: downloadLabel }));
    return within(finished()).getByRole("alert").textContent ?? "";
  }

  it("says a pack that failed its check twice did not match", async () => {
    expect(await failWith({ outcome: "failed", reason: { kind: "verify" } })).toBe("The download did not match. Try again.");
  });

  it("gives the sizes when the drive is too full", async () => {
    const text = await failWith({ outcome: "failed", reason: { kind: "unpack", refusal: { refusal: "NotEnoughSpace", needed: 400 * 1024 ** 2, available: 100 * 1024 ** 2 } } });
    expect(text).toContain("400.0 MB");
    expect(text).toContain("100.0 MB");
  });

  it("says another pack is running", async () => {
    expect(await failWith({ outcome: "failed", reason: { kind: "unpack", refusal: { refusal: "PackBusy" } } }))
      .toBe("Another pack or unpack is running. Try again when it finishes.");
  });

  it("passes the downloader's message on, and offers the download again", async () => {
    expect(await failWith({ outcome: "failed", reason: { kind: "download", message: "HTTP 404" } })).toContain("HTTP 404");
    expect(within(finished()).getByRole("button", { name: downloadLabel })).toBeTruthy();
  });

  it("shows a download the queue failed on its own", async () => {
    renderDialog([status("threads-finished", { pack: { state: "error", message: "connection reset" } }), status("threads-materials")]);
    expect((await within(finished()).findByRole("alert")).textContent).toContain("connection reset");
  });
});
