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

## Verdict (Claude Code 2.1.340 Sonnet, agy 1.5.26 Gemini 4 Neon)

Both agents produced a correct setup for their own host from the server's
instructions alone. Each asked the user before writing.

| Host | What the agent built |
|---|---|
| Claude Code | `.claude/settings.local.json`: a Stop hook with `asyncRewake` running `inbox --wait --hook-stdin --max-wait 50m --unread-exit 2 --unread-stderr ...` and `timeout: 3600`. It also added the file to `.git/info/exclude`. |
| agy | `.agents/hooks.json`, proposed but not applied. `PreInvocation` runs `--check` and prints `{"injectSteps":[{"systemMessage":...}]}`, and `Stop` runs `--check` and prints `{"decision":"continue",...}`. For idle wake it would run a background `inbox --wait`, because agy hooks are synchronous. |

On Claude Code, test_wake and a real unprimed tack both worked. A tack written
while the session was idle woke it within a second. The agent called
`read_tacks` and answered, and the waiter re-armed itself.

agy's `injectSteps` is an output format nobody listed beforehand. Free
templates covered it, where an enum would not have.

Open, not answered here:

- how the real command reaches the app without counting as a connected agent;
- clearing a waiter record whose host session has ended;
- an agy run end to end;
- hook files written inside a project folder, which travels in a pack.
