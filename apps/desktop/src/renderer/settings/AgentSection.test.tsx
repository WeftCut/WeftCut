// @vitest-environment jsdom
//
// Covers the Settings "Agent" tab (AgentSection): a single generic setup
// prompt — MCP entry plus skill install, for the agent to carry out itself —
// plus one copyable config snippet per agent host, one tab per entry of the
// host table (shared/agentHosts.ts; the snippet formats are tested there).
// Codex and Claude Code also get a `mcp add` one-liner beside the snippet. With the `weftcut` binary installed (cli_path
// set) the stdio config is the primary snippet — no token in it — and
// HTTP-direct moves behind an "advanced" disclosure; without it (an unpackaged
// run before build:cli) the HTTP snippet renders as primary, token masked until revealed, copy always
// carrying the real token. The shipped agent skill has no section of its own:
// the setup prompt installs it, and a user doing the copy by hand gets its
// folder path in the manual section, copyable and revealable in the OS file
// manager. Its state is reported whatever `skills` says — with no folder the
// prompt drops that half and the fault explains why, because a packaged build
// only reaches that state with something broken.
// Token rotation sits above both layouts: it never puts the secret on screen,
// so unlike Reveal and Copy it has no reason to hide behind the disclosure.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const ipc = vi.hoisted(() => ({
  getMcpInfo: vi.fn(),
  resetMcpToken: vi.fn(),
  reinstallSkills: vi.fn(),
}));

vi.mock("../ipc", async (importActual) => {
  const actual = await importActual<typeof import("../ipc")>();
  return { ...actual, ...ipc };
});

import i18n from "../i18n";
import { AgentSection } from "./AgentSection";
import {
  AGENT_HOSTS,
  claudeExtensionPath,
  dshPluginDir,
  stdioSnippet,
} from "../../shared/agentHosts";

/// No binary installed → the HTTP-primary layout (an unpackaged run before
/// `build:cli`). Its skill state matches: a dev tree before `build:skills`
/// staged one.
const INFO = {
  url: "http://127.0.0.1:4711/mcp",
  bearer_token: "secret-token",
  cli_path: null,
  skills: { state: "unavailable", dir: null, fault: "not_built" },
};

const SKILLS_DIR = "C:\\ud\\skills";

const INFO_CLI = {
  ...INFO,
  cli_path: "C:\\Users\\u\\AppData\\Roaming\\WeftCut\\cli\\weftcut.exe",
  skills: { state: "current", dir: SKILLS_DIR },
};

const clipboard = vi.hoisted(() => ({ writeText: vi.fn() }));
const shell = vi.hoisted(() => ({
  open: vi.fn(async () => {}),
  reveal: vi.fn(async () => {}),
}));

vi.mock("@/bridge/shell", () => shell);

afterEach(cleanup);
beforeEach(async () => {
  await i18n.changeLanguage("en-US");
  ipc.getMcpInfo.mockReset().mockResolvedValue(INFO);
  ipc.resetMcpToken.mockReset();
  ipc.reinstallSkills.mockReset();
  clipboard.writeText.mockReset().mockResolvedValue(undefined);
  shell.open.mockReset().mockResolvedValue(undefined);
  shell.reveal.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
});

/** Rendered snippet text (the first <pre> in the panel). */
async function snippetText(): Promise<string> {
  const pre = await screen.findByRole("tabpanel");
  return pre.querySelector("pre")?.textContent ?? "";
}

/** The CLI one-liner box (the second <pre>), null on tabs that have no CLI. */
async function cliText(): Promise<string | null> {
  const panel = await screen.findByRole("tabpanel");
  return panel.querySelectorAll("pre")[1]?.textContent ?? null;
}

describe("AgentSection", () => {
  it("shows the Codex TOML snippet first, with the token masked", async () => {
    render(<AgentSection />);
    const text = await snippetText();
    expect(text).toContain('[mcp_servers.weftcut]');
    expect(text).toContain(`url = "${INFO.url}"`);
    expect(text).toContain("Bearer •••");
    expect(text).not.toContain(INFO.bearer_token);
  });

  it("copies the real token even while masked", async () => {
    render(<AgentSection />);
    const copy = await screen.findByRole("button", { name: "Copy config" });
    await userEvent.click(copy);
    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining(INFO.bearer_token),
    );
  });

  it("copies a generic English setup prompt with the connection details", async () => {
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy setup prompt" }),
    );

    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringMatching(
        /Configure the WeftCut MCP server for me[\s\S]*URL: http:\/\/127\.0\.0\.1:4711\/mcp[\s\S]*Bearer secret-token[\s\S]*preserve all other settings/,
      ),
    );
  });

  it("drops the skill half of the prompt when there is no folder to install", async () => {
    // This INFO is a dev tree before build:skills. Asking an agent to copy a
    // folder that is not there would have it report a failure the user cannot
    // act on — the fault note beside the button already says what to run.
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy setup prompt" }),
    );
    const prompt = clipboard.writeText.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("Configure the WeftCut MCP server");
    expect(prompt).not.toContain("Skill");
  });

  it("copies the setup prompt in the displayed language", async () => {
    await i18n.changeLanguage("zh-CN");
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "复制设置提示词" }),
    );

    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringMatching(
        /请为我配置 WeftCut MCP 服务[\s\S]*Bearer secret-token[\s\S]*保留所有其他设置和 MCP 服务/,
      ),
    );
  });

  it("switches snippet format per client tab", async () => {
    render(<AgentSection />);
    await snippetText();

    await userEvent.click(screen.getByRole("tab", { name: "Claude Code" }));
    const claude = JSON.parse((await snippetText()).trim());
    expect(claude.mcpServers.weftcut.type).toBe("http");
    expect(claude.mcpServers.weftcut.url).toBe(INFO.url);

    await userEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    const cursor = JSON.parse((await snippetText()).trim());
    expect(cursor.mcpServers.weftcut.url).toBe(INFO.url);
    expect(cursor.mcpServers.weftcut.type).toBeUndefined();

    await userEvent.click(screen.getByRole("tab", { name: "Generic" }));
    const generic = await snippetText();
    expect(generic).not.toContain("mcpServers");
    expect(generic).toMatch(/^transport:\s+streamable HTTP$/m);
    expect(generic).toMatch(/^url:\s+/m);
    expect(generic).toContain(INFO.url);
    expect(generic).toMatch(/^header:\s+Authorization: Bearer /m);
  });

  it("offers no CLI one-liner where the client has none", async () => {
    render(<AgentSection />);
    await snippetText();
    // Claude Code can set a literal header; Codex's `mcp add --url` cannot,
    // and Cursor/Generic have no MCP CLI at all.
    expect(await cliText()).toBeNull();

    await userEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    expect(await cliText()).toBeNull();

    await userEvent.click(screen.getByRole("tab", { name: "Generic" }));
    expect(await cliText()).toBeNull();
  });

  it("gives Claude an HTTP `mcp add` one-liner, token masked until revealed", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Claude Code" }));
    const masked = (await cliText())!;
    expect(masked.startsWith(
      "claude mcp remove weftcut -s user; " +
        `claude mcp add -s user -t http weftcut ${INFO.url} ` +
        "-H 'Authorization: Bearer ",
    )).toBe(true);
    expect(masked).toMatch(/Bearer •+'$/);
    expect(masked).not.toContain(INFO.bearer_token);

    await userEvent.click(screen.getByRole("button", { name: "Reveal token" }));
    expect(await cliText()).toContain(
      `-H 'Authorization: Bearer ${INFO.bearer_token}'`,
    );
  });

  it("points at what the app writes instead of an HTTP snippet for a host that connects through it", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Claude Desktop" }));
    const panel = await screen.findByRole("tabpanel");
    expect(panel.querySelector("pre")).toBeNull();
    expect(panel.textContent).toContain("Claude Desktop connects through the extension above");
    expect(screen.queryByRole("button", { name: "Copy config" })).toBeNull();
  });

  it("reveals the token in the snippet on demand", async () => {
    render(<AgentSection />);
    const reveal = await screen.findByRole("button", { name: "Reveal token" });
    await userEvent.click(reveal);
    expect(await snippetText()).toContain(INFO.bearer_token);
  });

  it("says why there is no skill to hand out, beside the prompt that lost it", async () => {
    render(<AgentSection />);
    // A shipped build cannot reach this state without both build gates having
    // failed, so the fault is reported rather than quietly swallowed — and it
    // sits in the setup section, which is where the missing half went.
    const heading = await screen.findByRole("heading", {
      name: "Let your agent set itself up",
    });
    const setup = heading.closest("section") as HTMLElement;
    expect(setup.textContent).toMatch(/npm run build:skills/);
    // No folder means nothing to copy or open either.
    expect(screen.queryByRole("button", { name: "Copy path" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Browse…" })).toBeNull();
    expect(screen.getByText(/No Skill folder to open/)).toBeTruthy();
  });

  it("a packaged build with no bundle reads as broken, not as a dev tree", async () => {
    ipc.getMcpInfo.mockResolvedValue({
      ...INFO,
      skills: { state: "unavailable", dir: null, fault: "bundle_missing" },
    });
    render(<AgentSection />);
    expect(
      await screen.findByText(/No Skill shipped with this installation/),
    ).toBeTruthy();
    expect(screen.queryByText(/npm run build:skills/)).toBeNull();
  });

  it("retrying re-runs the install and takes up the folder it finds", async () => {
    // The recovery that costs no app restart: whatever cleared the fault (a
    // freed disk, a finished build:skills) only shows up by installing again.
    ipc.reinstallSkills.mockResolvedValue({
      state: "current",
      dir: SKILLS_DIR,
    });
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Try again" }),
    );
    expect(ipc.reinstallSkills).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole("textbox", { name: "WeftCut's Skill copy" }),
    ).toBeTruthy();
    expect(screen.queryByText(/npm run build:skills/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The half the fault had cost is back in the prompt.
    await userEvent.click(
      screen.getByRole("button", { name: "Copy setup prompt" }),
    );
    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining(`"${SKILLS_DIR}\\weftcut"`),
    );
  });

  it("a retry that changes nothing leaves the fault and the button in place", async () => {
    ipc.reinstallSkills.mockResolvedValue({
      state: "unavailable",
      dir: null,
      fault: "not_built",
    });
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Try again" }),
    );
    expect(ipc.reinstallSkills).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.getByText(/npm run build:skills/)).toBeTruthy();
  });

  it("a retry that throws is not mistaken for a recovery", async () => {
    ipc.reinstallSkills.mockRejectedValue(new Error("EACCES"));
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Try again" }),
    );
    expect(ipc.reinstallSkills).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.getByText(/npm run build:skills/)).toBeTruthy();
  });
});

describe("AgentSection with the weftcut binary installed", () => {
  beforeEach(() => {
    ipc.getMcpInfo.mockReset().mockResolvedValue(INFO_CLI);
  });

  it("renders the stdio config as the primary snippet, with no token in it", async () => {
    render(<AgentSection />);
    const text = await snippetText();
    expect(text.split("\n")).toEqual([
      "[mcp_servers.weftcut]",
      `command = ${JSON.stringify(INFO_CLI.cli_path)}`,
      'args = ["mcp"]',
    ]);
    expect(text).not.toContain(INFO.url);
    expect(text).not.toContain(INFO.bearer_token);
  });

  it("the JSON snippets are the binary and its mcp subcommand, with no env", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    const cursor = JSON.parse((await snippetText()).trim());
    expect(cursor.mcpServers.weftcut).toEqual({
      command: INFO_CLI.cli_path,
      args: ["mcp"],
    });

    await userEvent.click(screen.getByRole("tab", { name: "Claude Code" }));
    const claude = JSON.parse((await snippetText()).trim());
    expect(claude.mcpServers.weftcut).toEqual({
      type: "stdio",
      command: INFO_CLI.cli_path,
      args: ["mcp"],
    });
  });

  it("has a tab for every host in the table, in its order", async () => {
    render(<AgentSection />);
    await snippetText();
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabs).toEqual(AGENT_HOSTS.map((h) => h.name));
  });

  it("each tab's snippet is the table's, under a hint naming the host's file", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    const panel = await screen.findByRole("tabpanel");
    const host = AGENT_HOSTS.find((h) => h.name === "Cursor")!;
    expect(panel.querySelector("pre")?.textContent).toBe(
      stdioSnippet(host, { command: INFO_CLI.cli_path, args: ["mcp"] }),
    );
    expect(panel.textContent).toContain("Paste into ~/.cursor/mcp.json");
    // No terminal command writes a Cursor entry.
    expect(await cliText()).toBeNull();
  });

  it("the DeepSeek Harness tab hands over the plugin folder the app writes, and the command that adds it", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "DeepSeek Harness" }));
    const panel = await screen.findByRole("tabpanel");
    const dir = dshPluginDir(INFO_CLI.cli_path);
    expect(panel.querySelector("pre")?.textContent).toBe(dir);
    expect(panel.textContent).toContain("Plugins → Add plugin");
    expect(await cliText()).toContain(`dsh plugin --profile web add`);
    expect(await cliText()).toContain(dir);
  });

  it("the Claude Desktop tab hands over the extension the app writes, opened with the OS, and no config to paste", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Claude Desktop" }));
    const panel = await screen.findByRole("tabpanel");
    const file = claudeExtensionPath(INFO_CLI.cli_path);
    expect(panel.querySelector("pre")).toBeNull();
    expect(panel.textContent).not.toContain("mcpServers");
    const field = screen.getByRole("textbox", {
      name: "Claude Desktop extension",
    }) as HTMLInputElement;
    expect(field.value).toBe(file);
    expect(field.readOnly).toBe(true);

    await userEvent.click(
      screen.getByRole("button", { name: "Open in Claude Desktop" }),
    );
    // Opened, not revealed: the OS hands a .mcpb to Claude's install preview.
    expect(shell.open).toHaveBeenCalledWith(file);
    expect(shell.reveal).not.toHaveBeenCalled();
    // A pasted entry would take the extension's place; the tab says to remove it.
    expect(panel.textContent).toContain("claude_desktop_config.json");
  });

  it("the Generic tab shows the command and its argument with no config wrapper", async () => {
    render(<AgentSection />);
    await snippetText();
    await userEvent.click(screen.getByRole("tab", { name: "Generic" }));
    const text = await snippetText();
    expect(text).not.toContain("mcpServers");
    expect(text.split("\n").map((row) => row.split(/:\s+/))).toEqual([
      ["transport", "stdio"],
      ["command", INFO_CLI.cli_path],
      ["arg", "mcp"],
    ]);
  });

  it("gives Codex and Claude an `mcp add` one-liner with the path quoted, Claude's replacing an existing entry", async () => {
    render(<AgentSection />);
    // Quoted for a backslash: unquoted, a POSIX shell would eat the Windows
    // separators (C:\Users → C:Users) in Git Bash. Single quotes: neither
    // shell expands inside them.
    const launch = `'${INFO_CLI.cli_path}' mcp`;

    expect(await cliText()).toBe(`codex mcp add weftcut -- ${launch}`);

    await userEvent.click(screen.getByRole("tab", { name: "Claude Code" }));
    // `claude mcp add` refuses a name the scope holds; the remove may fail
    // on nothing to remove, so `;` and not `&&` joins them.
    expect(await cliText()).toBe(
      `claude mcp remove weftcut -s user; claude mcp add weftcut -s user -- ${launch}`,
    );
  });

  it("leaves a path without spaces or backslashes unquoted in the one-liner", async () => {
    const cli_path = "/home/u/.config/WeftCut/cli/weftcut";
    ipc.getMcpInfo.mockResolvedValue({ ...INFO_CLI, cli_path });
    render(<AgentSection />);
    expect(await cliText()).toBe(`codex mcp add weftcut -- ${cli_path} mcp`);
  });

  it("copies the one-liner from its own button, not the snippet's", async () => {
    render(<AgentSection />);
    const cli = await cliText();
    await userEvent.click(
      screen.getByRole("button", { name: "Copy command" }),
    );
    expect(clipboard.writeText).toHaveBeenCalledWith(cli);
  });

  it("one prompt carries the stdio transport and the skill, leaking no token", async () => {
    // The merge is the point: connecting the server and installing the skill
    // are one paste into one agent, so one button produces both halves.
    render(<AgentSection />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy setup prompt" }),
    );
    const prompt = clipboard.writeText.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("Transport: stdio");
    expect(prompt).toContain(`- Command: ${INFO_CLI.cli_path}\n- Args: mcp\n`);
    // The entry is the command alone: nothing for a client to put in `env`.
    expect(prompt).not.toMatch(/^- Env/m);
    expect(prompt).toContain(`"${SKILLS_DIR}\\weftcut"`);
    expect(prompt).toContain("~/.claude/skills/weftcut");
    // An older copy is replaced, never merged into: overwriting would keep
    // the files a release removed.
    expect(prompt).toContain("Delete any copy already there first");
    expect(prompt).not.toContain(INFO.bearer_token);
    // The skill has no second button of its own to press.
    expect(screen.queryByRole("button", { name: /Skill prompt/ })).toBeNull();
  });

  it("names the staged skill folder in the manual section, copyable and openable", async () => {
    render(<AgentSection />);
    const path = `${SKILLS_DIR}\\weftcut`;
    // The prompt above hands the folder to an agent; a user installing it by
    // hand needs the same path on screen, and a way into the file manager.
    const field = (await screen.findByRole("textbox", {
      name: "WeftCut's Skill copy",
    })) as HTMLInputElement;
    expect(field.value).toBe(path);
    expect(field.readOnly).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Copy path" }));
    expect(clipboard.writeText).toHaveBeenCalledWith(path);

    await userEvent.click(screen.getByRole("button", { name: "Browse…" }));
    // The folder itself, not its parent: reveal selects what it is given.
    expect(shell.reveal).toHaveBeenCalledWith(path);
    // The app's copy is the only one the panel sees; it says the agent's own
    // copy has to be replaced after an upgrade instead of calling it installed.
    expect(screen.getByText(/replace it after each WeftCut upgrade/)).toBeTruthy();
    expect(screen.queryByText(/installed/i)).toBeNull();
  });

  it("a folder an earlier launch left behind is still offered, but flagged", async () => {
    ipc.getMcpInfo.mockResolvedValue({
      ...INFO_CLI,
      skills: { state: "stale", dir: SKILLS_DIR, fault: "copy_failed" },
    });
    render(<AgentSection />);
    // Usable, so the prompt still hands it over — it just is not this version's
    // copy, and the fault says what to fix.
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy setup prompt" }),
    );
    expect(clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining(`"${SKILLS_DIR}\\weftcut"`),
    );
    expect(screen.getByText(/may be older than this version/)).toBeTruthy();
    expect(screen.getByText(/free disk space/)).toBeTruthy();
  });

  it("HTTP direct moves behind the advanced disclosure, token still masked", async () => {
    render(<AgentSection />);
    await snippetText();
    expect(screen.queryByRole("button", { name: "Reveal token" })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: /HTTP direct/ }),
    );
    const panels = screen.getAllByRole("tabpanel");
    const http = panels[panels.length - 1]?.querySelector("pre")?.textContent ?? "";
    expect(http).toContain(`url = "${INFO.url}"`);
    expect(http).toContain("Bearer •••");
    expect(http).not.toContain(INFO.bearer_token);
    expect(screen.getByRole("button", { name: "Reveal token" })).toBeTruthy();
  });

  it("keeps Refresh token reachable while HTTP direct stays collapsed", async () => {
    ipc.resetMcpToken.mockResolvedValue("rotated-token");
    const confirmed = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<AgentSection />);
      // The pairing IS the assertion: with the binary installed — the recommended
      // path — Reveal is correctly out of reach, and rotation must not be, or a
      // user whose token leaked has to find an "advanced" disclosure to
      // invalidate it.
      const refresh = await screen.findByRole("button", {
        name: "Refresh token",
      });
      expect(screen.queryByRole("button", { name: "Reveal token" })).toBeNull();

      await userEvent.click(refresh);
      expect(ipc.resetMcpToken).toHaveBeenCalledTimes(1);
    } finally {
      confirmed.mockRestore();
    }
  });
});
