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
  tacks read. Its process match skipped every connection of a host one of
  whose connections had named a session; the app skips only the connections
  that named one ("The app itself" ran on the app's rule).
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

## The app itself

The same day, the app built from the branch that carries the inbox, on Linux,
with the `weftcut` binary as both stdio server and hook command:

- **Claude Code 2.1.341.** Three concurrent print-mode sessions: the two with
  the server were each nudged, the third stayed silent. An idle interactive
  session with an `asyncRewake` waiter woke on a new tack, read the tacks and
  waited again; the app listed its connection as listening, and dropped the
  connection when the session closed.
- **Codex 0.175.0, two interactive threads.** Before any tool call each was
  nudged once for a tack the user opened. One thread then read the tacks and
  answered the tack; the user's reply on it nudged that thread and left the
  other silent.
- **agy 1.5.27.** Its hook was matched by process before any tool call. Print
  mode then refused the tool call for want of a permission prompt, so the
  match by session id did not run against the app.
- The command's own tests (a fake app, and the process walk) passed on Linux,
  Windows 11 and macOS 26.5 arm64.

Without a real host, on the same build:

- **Stand-in hosts against the app, Linux and Windows 11.** Three node
  processes each played a host: two started the binary as their stdio server,
  one did not, and each ran the command as its hook (through `sh` on Linux,
  `cmd.exe` and PowerShell on Windows). Both hosts with a server were told once
  of a tack the user opened and the third heard nothing. After one answered,
  the user's reply returned that host's wait and left the other silent; the
  read said `for_you` to that host alone, and only its read marked the reply
  seen. A waiting host was listed as listening, and not after its wait
  returned or was killed. `--all` heard every message.
- **The binary against the app's listener, on macOS 26.5 arm64.** The suite
  `src/cli/inbox.integration.test.ts` starts the listener the app hosts and
  runs the built binary as stdio server and as hook, so the match by process
  comes from the OS's own process table. It passed there, on Linux and on
  Windows 11. The app itself was not started on the Mac.

## Not run

Claude Code on Windows and macOS; a real host against the app on Windows or
macOS; the app itself on macOS; agy's match by session id and its
background-command waiter against the app; a host connected by URL, with no
bridge.

Read from documentation, not measured: tool timeouts (Codex 60 s, agy 180 s);
Claude Code Channels, its messaging socket and its `FileChanged` hook.
