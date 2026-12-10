# PROTOTYPE: tack wake through a host-agnostic inbox command

Throwaway. Lives on the `proto/tack-wake-inbox` branch only.

## Question

Can an agent set up its own host's hook around one host-agnostic command, so
that a tack the user writes wakes or nudges it, with no per-host table kept by
WeftCut?

## What is here

`main.go` is a stand-alone Go program (stdlib only, Linux only). A state file
beside the binary stands in for the app.

- `say <text>`: the user writes a tack message.
- `status`: print the whole state.
- `inbox --check | --wait`: the hook primitive. The exit code, stdout and
  stderr are free templates (`{text}`, `{text_json}`, `{count}`), and `--json`
  is for wrapper scripts. Each message is announced once per key, and each key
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

Open, not answered here:

- how the real command reaches the app without counting as a connected agent;
- clearing a waiter record whose host session has ended;
- how a waiter whose host never re-arms it (Claude Code past `--max-wait`)
  gets restarted;
- hook files written inside a project folder, which travels in a pack;
- every Windows question: hook output from a GUI-subsystem binary, quoting
  of JSON templates, process ancestry, waiter lifetime.
