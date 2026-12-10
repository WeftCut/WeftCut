# PROTOTYPE: tack wake through a host-agnostic inbox command

Throwaway. Lives on the `proto/tack-wake-inbox` branch only.

## Question

Can an agent set up its own host's hook around one host-agnostic command, so
that a tack the user writes wakes or nudges it, with no per-host table kept by
WeftCut?

## What is here

`main.go` is a stand-alone Go program (stdlib only; Linux and Windows). A
state file beside the binary stands in for the app. Every check record and MCP
client record carries the process ancestry (`chain`) of the process that wrote
it.

- `say <text>`: the user writes a tack message.
- `status`: print the whole state.
- `inbox --check | --wait`: the hook primitive. The exit code, stdout and
  stderr are free templates (`{text}`, `{text_json}`, `{count}`), and `--json`
  is for wrapper scripts. A template starting with `@` is read from that
  file, and so is `say @file`. Each message is announced once per key, and each key
  has at most one live waiter, the newest.
- `mcp`: a stdio MCP server with `read_tacks`, `test_wake` and `wake_status`.
  Its instructions describe the command and nothing about any host.

Run it with `go build -o /some/dir/weftcut-proto . && /some/dir/weftcut-proto status`.

## Verdict (Claude Code 2.1.340 Sonnet, agy 1.5.26–1.5.27 Gemini 4 Neon)

Both agents produced a correct setup for their own host from the server's
instructions alone. Each asked the user before writing.

| Host | What the agent built |
|---|---|
| Claude Code | `.claude/settings.local.json`: a Stop hook with `asyncRewake` running `inbox --wait --hook-stdin --max-wait 50m --unread-exit 2 --unread-stderr ...` and `timeout: 3600`. It also added the file to `.git/info/exclude`. |
| agy | `.agents/hooks.json` with three hooks. `SessionStart` injects a system message telling the agent to start a background `inbox --wait` run_command task, keyed by `$ANTIGRAVITY_CONVERSATION_ID`. `PreInvocation` runs `--check` and prints `{"injectSteps":[{"systemMessage":...}]}`, and `Stop` runs `--check` and prints `{"decision":"continue",...}`. The background wait is how agy wakes while idle: its hooks are synchronous. |

On both hosts, test_wake and real unprimed tacks worked.

- **Claude Code:** a tack written while the session was idle woke it within a
  second. The agent called `read_tacks` and answered, and the waiter re-armed
  itself.
- **agy, idle:** the background waiter ended, the session woke, and the agent
  read the tack, answered and restarted the waiter. The `PreInvocation` check
  fired in the same second and found nothing, because the waiter had already
  announced the message to the same key, so there was no duplicate.
- **agy, in a running turn:** a tack written as a six-file task started was
  read in that turn, and the answer applied it (36 s instead of 42 s). The
  tack arrived before the first file read, so a later interruption is
  untested. The background waiter announced it first, so `PreInvocation`
  alone was never exercised.
- **agy, approvals:** every `read_tacks` call and every waiter restart needs
  the user's approval unless it is set to always allow. Until then, a wake
  stops at a prompt.

agy also noted that hooks.json changes apply only to new sessions. They took
effect in the running session anyway.

agy's `injectSteps` is an output format nobody listed beforehand. Free
templates covered it, where an enum would not have.

## Codex 0.175.0 (GPT-6-Luna)

- **Self-setup:** it got this wrong without help. It cited the docs' note that
  project command hooks are unsupported in cloud orchestration, concluded it
  could not hook, and changed nothing. After one sentence ("local Codex loads
  `.codex/hooks.json` in a trusted folder; Stop can return `decision: block`")
  it proposed a correct setup:
  - async `SessionStart` and `UserPromptSubmit` hooks running `inbox --wait`,
    which print `hookSpecificOutput.additionalContext`;
  - a sync `Stop` hook running `--check`, which prints `{"decision":"block",...}`.
- **Loading:** new project hooks load only after the user trusts them in
  `/hooks` and starts a fresh session. Written mid-session, none ran.
- **Session start:** on the first prompt, the `SessionStart` waiter announced a
  pending tack at once, and the agent called `read_tacks`.
- **Mid-turn:** a tack written during a six-file task arrived between tool
  calls, at the async hook's next safe point. It was read and applied (48 s
  instead of 60 s).
- **Idle:** nothing wakes Codex. A tack written while idle sat unread for 60 s.
  It was then delivered with the next unrelated prompt, and answered.
- **Approvals:** `read_tacks` needs MCP tool approval once (always allow).
- **Process tree:** the MCP server is a child of Codex's shared app-server
  daemon, not of the TUI. It outlives the TUI, and every Codex session shares
  that parent. So linking a waiter to an MCP connection through the process
  tree cannot tell two Codex sessions apart, and the hook's `session_id` has to
  serve instead.

Three hosts, three tiers: Claude Code wakes from idle through a hook, agy
through a background command, and Codex only within a turn or on the next
prompt. Models can misjudge their own host. A short, non-binding hint per
known host in the instructions would have saved the Codex round.

## Windows (Codex 0.175.0 GPT-6, agy 1.5.27 Gemini 4 Neon)

Fixed hooks written by hand, not self-setup: each variant has its own key and
prints `MARKER <variant> 变体{count}` in the host's format. The binaries sat
both in a plain folder and in one whose path has spaces.

- **Shell:** Codex runs hook commands through `pwsh`, agy through `cmd.exe`.
  No single command line with a quoted path works in both. In pwsh a quoted
  first token is a string, not a call (`& "..."` is needed), and `\"` inside
  inline JSON breaks the parse. In cmd `&` is a separator. What worked:
  - both hosts: an unquoted path without spaces, with an `@file` template;
  - Codex: `& 'C:\Users\u\a b\x.exe' ... '@C:\Users\u\a b\t.json'`, and
    inline JSON in single quotes;
  - agy: `"C:\Users\u\a b\x.exe" ... "@C:\Users\u\a b\t.json"`.

  So the real command should be invoked by a bare name on PATH (the app
  already registers it), with templates in `@file`s. That removes the shell
  from the question.
- **GUI-subsystem binary:** a `-H=windowsgui` build's stdout reached both
  hosts exactly like a console build's. The hosts hand the hook pipes.
- **CJK:** `变体` arrived intact in both hosts' context, from `@file`
  templates and from a tack written with `say @file`. Garbled text seen along
  the way was always PowerShell 5.1 re-encoding a capture (`σÅÿΣ╜ô` is the
  UTF-8 of `变体` read as code page 437), never the command.
- **Ancestry:** under `codex exec`, the MCP server and every hook share one
  `codex.exe` parent (hooks go through `pwsh.exe` first). agy hooks run as
  `agy.exe → cmd.exe → hook`. Creation times caught no pid reuse here. The
  Linux finding stands: interactive Codex can share one daemon across sessions,
  so `session_id` is the key.
- **Waiter lifetime:** when `codex exec` exited, its async `--wait` hook was
  gone within 5 s with no `wait-end` record: terminated, not timed out. A
  later tack found no orphan.
- **Model behaviour:** asked to "list every line in your context that begins
  with MARKER", Codex refused ("I can't disclose hidden system or developer
  context") although all five markers were in its transcript. Saying the
  lines were injected on purpose by a test harness made agy quote them. The
  real instructions should name the hook's output as the user's tack notice,
  not leave it looking like hidden context.

## Pairing a hook with its bridge (Claude Code 2.1.341, agy 1.5.27, Codex 0.175.0; Linux)

Design under test: the hook's command reaches the app only through the
agent's own running `weftcut` bridge, found by process ancestry. The `mcp`
stand-in registers itself with its parent (the host process) as
`pid:name:start`. Every check records the live bridges whose host appears in
its own chain, as `pairs`.

- **Claude Code:** three concurrent `claude -p` runs, A and A2 each with a
  bridge, B without. A's hooks paired with A's bridge only, A2's with A2's,
  and B's with none. The bridge is up before the first `UserPromptSubmit`.
  Interactive, the `asyncRewake` Stop waiter paired with its own bridge at
  `wait-start` and `wait-end`, and a tack written while idle woke the session.
  Claude Code kills its bridge on exit without closing stdin, so the bridge
  never deregisters; the start-time liveness check discarded the stale
  entries.
- **agy:** two concurrent `agy -p` runs. Each conversation's hooks paired with
  its own bridge (`hook < sh < agy`, the bridge a child of the same `agy`).
  agy closes stdin on exit, so its bridges deregistered. With the project
  hooks moved aside, a hook in the user-level `~/.gemini/config/hooks.json`
  ran and paired the same way. Print mode only: the idle-wake path, a
  background `run_command` waiter, was not traced.
- **Codex, interactive:** hooks run as direct children of the shared
  `codex app-server` daemon, and so do the bridges. Ancestry pairs every Codex
  hook with every Codex bridge. In the round with tool calls, two sessions
  started one bridge each; in a round without tool calls only the first
  session started one, so whether threads ever share a bridge is
  undetermined. A bridge outlives the sessions that used it. Bridges start
  lazily: the first `UserPromptSubmit` of a fresh session found none.

  Codex does identify the thread on every tool call:
  `tools/call` params carry `_meta.sessionId` / `_meta.threadId` (also inside
  `x-codex-turn-metadata`), equal to the `session_id` its hooks receive on
  stdin. So for Codex the hook's `session_id`, matched against the
  `_meta.sessionId` the bridge forwards, identifies the thread exactly, and the
  bridge only has to exist. The real bridge forwards `_meta` untouched (it
  only adds its own `progressToken`), and the app's MCP SDK hands `_meta` to
  tool handlers.

  For Codex, a bridge's presence can be neither the gate nor the route: the
  first prompt's async waiter starts before any bridge, and a thread in an
  unrelated folder still pairs with another thread's bridge. The gate has to
  be "the app has seen a tool call carrying this `session_id`", and a waiter
  that finds no bridge has to wait for one.

Result: the identity of a waiting hook is the pair (bridge found by ancestry,
host session id when the host sends one). Claude Code and agy are told apart
by ancestry; Codex by the session id in `_meta`.

Not tested: the relay itself. Pairing here went through a shared state file;
the hook-to-bridge local channel (a per-bridge socket or pipe, which is a new
local surface) and the app-to-bridge notification over the stream (no replay
after a reconnect) are unproven. Claude Code kills its bridge without closing
stdin, so a socket's cleanup cannot rely on an orderly exit. Windows pairing
was not run.

Open, not answered here:

- clearing a waiter record whose host session has ended;
- how a waiter whose host never re-arms it (Claude Code past `--max-wait`)
  gets restarted;
- whether Claude Code and agy send a session id in `_meta` (not needed for
  pairing, but would make the rule one shape);
- Claude Code on Windows (not run there).
