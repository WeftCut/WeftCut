---
status: accepted
---

# A listener learns of a new tack from the inbox, an interface beside MCP

Date: 2026-12-10

## Context

A tack waited until the user told the agent to look (ADR 0185). Only a host
starts an agent's turn, but hosts let a command do it, each in its own way
(measured, `docs/notes/tack-inbox-probe-2026-12-10.md`):

- Claude Code wakes an idle session when a hook command exits 2.
- agy (Antigravity's CLI) wakes when a background command ends, and takes a
  hook's output at a turn's start or end.
- Codex never wakes an idle session; a hook's output joins the running turn
  or blocks its end.

The three hosts took five output formats between them, and each keeps its own
hook file. A table of them kept by WeftCut goes stale with every host release.

The command a hook runs has to learn "something is new for this session". MCP
has no place for that: waiting is not a tool call, a tool that blocks meets
the host's timeout (documented defaults: Codex 60 s, agy 180 s), and a waiting
MCP session would be a connection that is no agent. Nor is a hook the agent's
MCP connection: it is another process, started by the host.

## Decision

- **The app has an inbox beside MCP**, on the listener the MCP server uses,
  behind the same token, and it goes where that listener goes: what may reach
  `/mcp` may ask the inbox with the same credential. It says whether something
  is new and for whom, never what: a tack's text comes from the tacks read,
  which stamps `seen_at` (ADR 0185).
- **`weftcut inbox` asks it, and anything may run that command.** `--check`
  answers at once; `--wait` blocks until something is new. The exit code,
  stdout and stderr are templates the caller writes, so one command fits any
  host's hook without WeftCut knowing the host. A script of the user's own
  listens the same way (`--all`: every new tack, no agent session) and
  triggers what it likes.
- **An agent sets up its own host.** The skill describes the command; the
  `initialize` instructions are capped at ten lines and point at the skill.
  The agent writes the hook into its host's user-level configuration after the
  user agrees, never into the project folder, which travels (ADR 0178).
  `weftcut inbox test` sends a nudge that proves the hook.
- **The app matches a hook to an MCP connection by the host's session id**,
  which the connection's tool calls carry in `_meta` (Codex, agy). Until a
  call has named it, and for a host that sends none (Claude Code), the match
  is by process on the app's machine: the bridge's parent is an ancestor of
  the hook, among the connections no other session has claimed. An unmatched
  hook stays silent: a user-level hook also runs in sessions that never
  touched WeftCut.
- **A message is for one connection once it can be.** The user's reply is for
  the connection whose tack it answers; a tack the user opened is for every
  connection until one replies. A connection that closed hands its tacks to
  its client's other connections. A read shows every tack and says which are
  the reader's (`for_you`): a match by process can nudge more than one
  session, and the read is where each tells its own.
- **A nudge is handed out once.** The app holds what each listener was told
  and hands an unacknowledged nudge out again. One wait per listener, the
  newest; an open wait is what the panel shows as listening.

## Consequences

- How soon an agent learns depends on its host: idle Claude Code and agy
  sessions wake; Codex learns within a turn or at its next prompt; a host
  without hooks still waits for the user to ask.
- Until a Codex thread's first WeftCut tool call the app cannot tell Codex
  threads apart: a tack written then nudges every thread whose host runs a
  bridge.
- The hook file belongs to the host and the user. A host release can break
  it; the fix is the agent setting it up again, not a WeftCut release.
- A hook names the command by its path under `<userData>/cli/` (ADR 0165),
  since `PATH` is not reliable (ADR 0167). On Windows Codex runs hooks through
  PowerShell and agy through cmd, so a template holding JSON goes in a file
  (`@file`), not on the command line.
- The command's flags are a contract with every hook and script written
  against them. What the command sends the app is not: it changes with the
  binary, which the app writes.
- A connection with no bridge and no session id in its calls, Claude Code
  connected by URL, gets no nudge.

Rejected: a tool that waits (host timeouts, and it holds the session); the
inbox as an MCP method (a connection that is no agent); a signal file the app
writes (measured working, but one-way: the app cannot see who listens or send
a test, and Windows readers must allow the rename); relaying through the
agent's own bridge (Claude Code kills its bridge on exit; Codex starts one
late and keeps it past the session); a per-host hook table in WeftCut; Claude
Code Channels (a preview, one host); a nudge that carries the tack's text
(the read is what stamps seen).
