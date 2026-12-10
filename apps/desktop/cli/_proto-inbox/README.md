# PROTOTYPE: tack wake through a host-agnostic inbox command

Throwaway. Lives on the `proto/tack-wake-inbox` branch only.

## Question

Can an agent set up its own host's hook around one host-agnostic command, so
that a tack the user writes wakes or nudges it, with no per-host table kept by
WeftCut?

## What is here

`main.go` is a stand-alone Go program (stdlib only; Linux, macOS, Windows).
It is the fourth shape of this prototype: the command asks the app's inbox,
an interface beside MCP. The sections below up to "Signal file" ran on earlier
shapes (one shared state file with `test_wake` as an MCP tool; then a signal
file the app wrote and the command polled).

- `app`: the app stand-in. One loopback listener with two paths: `/` stands
  for `/mcp` (the bridge's way in), `/inbox` is the inbox. The app
  keeps all state: connections, what each key was told, who is waiting.
- `mcp`: the bridge stand-in, a stdio MCP server with `read_tacks`. It tells
  the app its host process when it connects and forwards a call's session id.
- `say [--to ID] <text>`: the user writes a tack.
- `inbox --check | --wait`: the hook primitive. It keeps nothing itself: it
  sends the hook's session id and its process ancestry to `/inbox`. The exit
  code, stdout and stderr are free templates (`{text}`, `{text_json}`,
  `{count}`; `@file` reads one from a file). One announcement per key, one
  open wait per key. With `--all` it listens as the user, not as an agent
  session: every new tack, for a script of the user's own.
- `inbox test`: a test nudge through the app.
- `status`: what the app's panel would show.

Run it with `go build -o /some/dir/weftcut-proto .`, then `weftcut-proto app`.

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

The relay through a per-bridge socket was not built: the signal file below
made it unnecessary.

## Signal file instead of a channel

The bridge already finds the app through a file the app writes (port and
token, read at every connect). A signal file is the same kind of thing: the
app writes, the command reads, and the app gains no new entry point.

**Who a waiting hook is.** In order: the host session id, when a connection
has reported it; else the connections whose host process is one of the hook's
ancestors. A host any of whose connections report session ids is matched by
session id only. No match: the command stays silent, and `--wait` keeps
looking.

| Host | Session id in `tools/call` `_meta` | Equals the hook's stdin id |
|---|---|---|
| Codex 0.175 | `sessionId` (also `threadId`) | yes |
| agy 1.5.27 | `antigravity.google/conversation_id` | yes |
| Claude Code 2.1.341 | none (`claudecode/toolUseId` only) | — |

Claude Code sets `CLAUDE_CODE_SESSION_ID` in the bridge's environment, but it
is fixed at spawn (stale after `/clear`) and inherited by anything started
from a Claude Code shell: an agy bridge started that way carried it. So Claude
Code is paired by ancestry.

**Results.**

- **Windows file replace** (Node 24 writer, temp + rename flat out, against Go
  readers): no torn or stale read in any run. With three readers in a tight
  loop the rename mostly failed (`EPERM`; 22 of 600 writes gave up after
  100 ms). With four readers at 250 ms: about 9,400 writes, 99.2 % first
  try, none lost, longest 187 ms. Readers that open with `FILE_SHARE_DELETE`
  had no failed read; with the default open about three in ten failed. So:
  the reader opens with `FILE_SHARE_DELETE`, the writer retries the rename.
- **Fake hosts** (a shell that spawns a bridge and runs the hook itself), on
  Linux, macOS (ancestry from one `ps` run) and Windows (hook through `cmd`):
  each host was nudged once for its own connection, a second check was
  silent, an outsider was silent, and a tack woke both waiters.
- **Wake latency** at a 250 ms poll: 80 ms (Windows), 155–165 ms (Linux),
  144 ms into an idle interactive Claude Code session, which then called
  `read_tacks` and re-armed its waiter.
- **App killed hard:** `signal.json` stays behind; the command sees the app's
  `pid:name:start` is gone and stays silent, and a waiter keeps waiting. After
  the app returned and the bridge reconnected, a tack woke that waiter. An
  orderly exit removes the file.
- **Claude Code** (three concurrent `-p` runs): A and A2 paired by ancestry
  and were nudged; B, without a bridge, was silent.
- **Codex, interactive** (two sessions in one folder, sync check hooks): before
  any tool call both paired by ancestry with both bridges. After session X
  called `read_tacks`, a new tack nudged X by session id and left Y, which
  never called a tool, silent.
- **Codex ordering** (fake daemon): a waiter started before any bridge stayed
  unpaired, became paired when a tool call carried its session id, and woke
  on the next tack. A second waiter that never made a call ended silent.
- **agy** (`-p`, user-level hook): paired by ancestry before its first tool
  call and by session id after it.

**For the real thing.**

- The bridge reports its host process (pid and start time) when it opens the
  app session; the app reads the session id from the two `_meta` keys above.
- macOS: every poll that checks the app is alive costs a `ps` run (33 ms per
  check measured). Check liveness only when the file changed, or read the
  process table by `sysctl`.
- A Codex bridge that exists before any tool call pairs with every Codex
  thread on the machine: a tack written then nudges threads in other folders.
- Two writers can race on one `inbox/<key>.json` (a check and a waiter of the
  same key); the prototype lets the later write win.
- The panel's watcher indicator would read `inbox/*.json`; not built.

Not run: Claude Code on Windows and macOS; agy's and Codex's bridges on
Windows (agy's bridge parent there is unknown, but its session id does not
need it); agy's background `run_command` waiter; Claude Code's `FileChanged`
hook and MCP-task idle wake as replacements for the waiter.

Open, not answered here:

- clearing a key file whose host session has ended;
- how a waiter whose host never re-arms it (Claude Code past `--max-wait`)
  gets restarted.

## An inbox beside MCP (the shape proposed for the real thing)

Listening for mail is not a tool call, so it is not an MCP method. The app
offers an inbox on the listener the bridge already uses: same port, same
token, same rendezvous file, read at every call. The command is the supported
way to ask it, and the interface is open: an agent's hook listens through the
command, and so can a script of the user's own that triggers something else.
A process that can reach `/inbox` could already reach `/mcp`, and `/inbox`
answers with counts, never with tack text.

What moved into the app, compared with the signal file:

- **who is asking:** the same rule (session id when a connection reported it,
  else ancestry), now applied by the app to what the command sends;
- **told once:** a nudge handed out is leased for 5 s and settled by an
  acknowledgement the command sends after printing. Unacknowledged, it is
  handed out again; within the lease a second asker of the same key gets
  nothing, so a waiter and a turn-start hook do not both announce it;
- **one wait per key:** a newer wait makes the app answer the older one
  "replaced";
- **who is listening:** an open wait. The app sees it close when the host
  kills the command.

**Results.**

- **Fake hosts on Linux, macOS and Windows:** each host nudged once for its own
  connection, an outsider silent; a newer wait replaced the older; the app
  showed one watcher while a wait was open and none one second after the
  waiter was killed; `inbox test` run by one host reached that host's waiter
  and not another's; an unacknowledged nudge was silent within the lease and
  handed out again after it.
- **Wake latency:** about 10 ms (Linux), 22 ms (Windows), 30 ms (macOS), and
  10 ms into an idle interactive Claude Code session, against 80–165 ms for
  the polled file.
- **App killed hard mid-wait, back on another port:** a check was silent; the
  waiter retried once a second, found the new port through the rendezvous
  file, and woke on the next tack. All three systems.
- **Claude Code:** three concurrent `-p` runs, A and A2 paired by ancestry and
  nudged, B silent. Interactive: woken, read the tack, re-armed; the app's
  watcher count went 1 → 0 when the session closed.
- **Codex, interactive:** before any tool call both sessions paired by
  ancestry; after X called `read_tacks`, a new tack nudged X by session id and
  left Y silent.
- **agy:** ancestry before its first tool call, session id after.
- **The user's own listener** (`--all`, no bridge, no agent session): silent
  without the flag; with it, a `--wait` returned on the first tack and the
  script's own action ran; each later tack was told once.

Gone with the file: the Windows rename-while-open handling, the stale file
after a crash, the per-poll `ps` run on macOS, and both CLI-owned state files.
Unchanged: Claude Code is still told apart by ancestry, and a Codex bridge
with no tool call yet still pairs with every Codex thread on the machine.

Not run: Claude Code on Windows and macOS; agy and Codex bridges on Windows;
agy's background `run_command` waiter on this shape; the real app's listener
(this stand-in is Go, the app is Node).
