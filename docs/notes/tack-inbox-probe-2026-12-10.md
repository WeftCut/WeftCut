# Tack inbox: what a hook command can do in each host

Probe, 2026-12-08 to 2026-12-10. Question: can a command an agent host runs as
a hook tell that host's session a tack is new, on every host and OS, without
WeftCut knowing the host? **Answer:** yes, with one command whose exit code and
output the caller shapes, asking the app. How soon the agent learns is the
host's limit. ADR 0193 is the decision.

## Probe and environment

- A stand-alone Go program (branch `proto/tack-wake-inbox`, `8a83ea746`) that
  plays the app, the stdio bridge and the `inbox` command. The app side is Go,
  not the app's Node listener; its one tool, `read_tacks`, stands for the
  tacks read.
- Hosts: Claude Code 2.1.341 (Linux only), Codex 0.175.0 (Linux) and 0.174.0
  (Windows), agy 1.5.27 (Antigravity's CLI; Linux, Windows).
- Systems: Linux x86-64, Windows 11, macOS 26.5 arm64. On macOS only fake
  hosts ran: a script that starts a bridge and runs the hook commands itself.

## What each host does with a hook

| Host | Idle session | During or between turns |
|---|---|---|
| Claude Code | wakes: an `asyncRewake` Stop hook that exits 2 starts a turn with its stderr | `UserPromptSubmit` and `Stop` hooks |
| agy | wakes when a background `run_command` ends | `PreInvocation` returns `injectSteps`; `Stop` returns `decision: continue` |
| Codex | never wakes | an async hook's `additionalContext` joins the running turn; `Stop` returns `decision: block` |

A woken Claude Code session read the tack with `read_tacks` and started its
waiter again by itself.

Windows: Codex runs hooks through `pwsh`, agy through `cmd.exe`. A quoted first
token and JSON with `\"` failed under `pwsh`; `&` forms failed under `cmd`. A
plain path plus a template read from a file worked under both. A hook's stdout
was captured the same from a console and a GUI-subsystem binary. A Codex async
hook was gone within 5 s of `codex exec` exiting.

## Which session is asking

A hook is not the agent's MCP connection. What a hook and a bridge share:

| Host | In the hook's stdin | In `tools/call` `_meta` | Process tree |
|---|---|---|---|
| Codex 0.175 | `session_id` | `sessionId`, equal | hooks and bridges of every thread are children of one daemon |
| agy 1.5.27 | `conversationId` | `antigravity.google/conversation_id`, equal | hook and bridge under the same `agy` |
| Claude Code 2.1.341 | `session_id` | `claudecode/toolUseId`, `progressToken` only | hook and bridge under the same `claude` |

- The bridge's environment has `CLAUDE_CODE_SESSION_ID`, but it is set at
  spawn (it does not follow `/clear`) and child shells inherit it: an agy
  bridge started from a Claude Code session carried that session's id.
- Three concurrent Claude Code sessions, two with the bridge: each of the two
  paired with its own bridge by ancestry, the third with none.
- Two Codex threads: by ancestry each paired with both bridges. After one
  called `read_tacks`, a new tack reached that thread by session id and not
  the other. A Codex bridge starts lazily (absent at one thread's first
  prompt) and outlives its thread. Whether threads share a bridge was not
  determined.
- Claude Code kills its bridge without closing stdin; agy closes stdin.

## Where the "what was told" state lives

Three shapes ran against the same hosts:

| Shape | Wake after a tack | Found |
|---|---|---|
| Signal file the app writes, command polls at 250 ms | 80–165 ms | one-way: no test nudge, no view of who listens; a hard-killed app leaves the file |
| The same on Windows, file replaced by rename | — | no torn or backward reads; readers must open with share-delete (else ~30 % sharing violations at 4 readers); tight reader loops made the writer give up 22 of 600 writes (29 of 359 with share-delete) |
| Inbox on the app's listener | 10 ms Linux, 22 ms Windows, 30 ms macOS | below |

With the inbox, on all three systems:

- each host was nudged once for its own connection; a process with no
  connection stayed silent;
- a newer wait replaced the older one for the same listener;
- the app counted one listener while a wait was open and none a second after
  the waiting command was killed;
- a test nudge reached the host that asked for it and no other;
- a nudge never acknowledged was silent for 5 s, then handed out again;
- the app killed hard and back on another port: a check stayed silent, the
  waiter retried each second, found the new port and woke on the next tack;
- a listener with no agent session (`--all`) heard each tack once.

## Not run

Claude Code on Windows and macOS; real agy and Codex bridges on Windows with
the inbox shape; agy's background-command waiter with the inbox shape; a host
connected by URL, with no bridge; the app's own listener.

Read from documentation, not measured: tool timeouts (Codex 60 s, agy 180 s);
Claude Code Channels, its messaging socket and its `FileChanged` hook.
