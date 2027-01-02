# MCP Server & Agent UX

WeftCut is an MCP server. External agents (ChatGPT / Codex, Claude Code,
Claude Desktop, DeepSeek Harness, Cursor, custom clients) edit the open project through a structured tool
surface, over **stdio through the `weftcut` binary** (recommended) or **HTTP-direct**.
Per-tool arguments, return shapes and refusals live in the advertised catalog
(tool descriptions and schemas) — that is the contract agents read. This doc
holds what the catalog cannot: transport, conventions, cross-tool rules, and
the agent-facing UX. Agent guidance ships as one skill (ADR 0046).

## Transport & deployment

- **Streamable HTTP on `127.0.0.1:<port>/mcp`**, hosted in the Electron main
  process (`express` + the SDK's `StreamableHTTPServerTransport`,
  `main/mcp/index.ts`). Each `initialize` mints a session (`Mcp-Session-Id`);
  in-protocol notifications (progress, list changes) ride the same connection.
- **The Rust core is transport-free**: it provides its tools, resources,
  prompts and wire types over napi (`mcpCatalog`, `mcpCallTool`,
  `mcpReadResource`, `mcpListPrompts`, `mcpGetPrompt`); main forwards its output
  verbatim. The advertised catalog is the union of the Rust catalog and the TS
  tables (`MCP_TOOL_DEFS`, `MOTIF_TOOL_DEFS`, the export tools), deduplicated by
  name with TS winning (`main/mcp/mcpCatalog.ts`).
- **`weftcut mcp` is the stdio server**: a Go binary (`apps/desktop/cli/`,
  standard library only, built by `scripts/build-weftcut-cli.mjs`;
  [ADR 0165](adr/0165-the-stdio-mcp-entry-is-a-native-weftcut-binary.md)) that
  passes messages between a client's stdio and the endpoint above. It reads a
  message's envelope (`id`, `method`) and forwards the rest untouched in both
  directions, so a method the app learns to answer needs nothing from it; the
  parity gate in `src/cli/integration.test.ts` sends every client request the
  SDK defines both ways and compares. It opens its app session after the
  client's `initialize`, under that client's name, version, capabilities and
  protocol version.
- **The app installs it into the profile.** The binary ships in
  `resources/cli/`; at every start the app copies it to
  `<userData>/cli/weftcut[.exe]` and writes `launch.json` beside it: what
  starts this app again on this profile (`main/mcp/cliInstall.ts`). Client
  configs name that copy, the only path stable across upgrades on all three
  OSes (an AppImage mounts at a random point). The copy is replaced by rename,
  never written in place: a session may be running it. `<userData>` is
  `<appData>/WeftCut`, named from package.json's `productName`, which must stay
  set: electron-builder's `productName` is not written into the packaged
  package.json.
- **The binary finds the profile and the app itself.** The profile is
  `WEFTCUT_USERDATA`, else the binary's own place under a profile's `cli/`,
  else the platform default. It re-reads `mcp_auth.json` on every (re)connect,
  so port re-picks and token rotations self-heal and a config carries no URL,
  token or environment. The app to start is `WEFTCUT_APP`, else `launch.json`,
  else the app it is packaged inside; macOS starts a bundle through
  LaunchServices.
- **Its catalog = synthetic ∪ (app reachable ? real catalog : ∅).** Always
  present: `weftcut_status` (endpoint state, next steps, a `Project:` line;
  read-only) and `launch_weftcut` (detached GUI start, bounded wait;
  idempotent; an app no longer where it was recorded, uninstalled or moved,
  is answered at once, in the same words on every OS; on macOS that is
  `open -b` finding no bundle with the app's id). `tools/list_changed` fires whenever the app comes up or goes
  away, so one session upgrades when the app starts and degrades when it
  closes. While the app is up, what it sends (notifications, and requests to
  the client) is forwarded verbatim. Subcommands beside `mcp`: `info` (exit 3
  when the app is down), `print-config`, `list-tools`, `inbox`
  ([§ The inbox](#the-inbox)), `help`, `--version`; with no argument it
  prints its help and serves nothing.
- **A packaged app does not run as Node.** Electron's RunAsNode fuse is off
  (`electron-builder.yml` `electronFuses`), so `ELECTRON_RUN_AS_NODE` is
  ignored; `scripts/check-packaged-cli.mjs` reads the fuse back from the
  packaged app in CI. An unpackaged run keeps Electron's defaults.
- **A config that starts the app on `<userData>/cli/weftcut-mcp.cjs` is
  refused.** That is the shape of a config written for the JS shim of 0.7.x
  and earlier. Started that way the app writes one line to stderr, naming the
  binary the new config runs and where to copy that config from, opens no
  window, takes no profile lock, starts no MCP host and exits non-zero
  (`main/entry.ts`, `main/mcp/legacyConfig.ts`). The same CI check starts the
  packaged app this way.
- **The app's names have one home**, `apps/desktop/cli/identity.json`: the
  macOS bundle id, the product name, the package name and the binary's name.
  The binary embeds it; main and the build scripts read it;
  `scripts/cli-identity.test.mjs` holds `electron-builder.yml` and
  `package.json`, which cannot read it, to it.
- Port and bearer token persist in `<userData>/mcp_auth.json`; an occupied
  saved port falls back to a fresh one and rewrites the file. One server per
  running instance. Localhost only; remote access is out of scope.

## Authentication & security

- 32-byte random hex bearer, written `0600` (POSIX only; Windows maps it to
  read-only). It cannot be encrypted: the `weftcut` binary, a separate program,
  reads it.
- Enforced on every `/mcp` request by main's middleware (`401` otherwise),
  constant-time compare. DNS-rebinding protection: `allowedHosts` is the
  loopback bind only; `Origin` is left unrestricted for non-browser clients.
  The bind is loopback-hardcoded.
- The token stays hidden until the user opens **Connect agent**; *Refresh*
  rotates it in place (same port). A stdio config carries no token. The HTTP
  snippet with the token is printed to stdout only in unpackaged dev / e2e
  runs. Cloud API keys live in the OS keyring (`safeStorage`), never in
  project files.

## Connection UX

**Settings → Agent → Connect agent**:
- **Primary: stdio config**, one tab per agent host, drawn from the host table
  (`shared/agentHosts.ts`, [ADR 0167](adr/0167-the-app-registers-the-server-and-a-plugin-carries-content.md);
  [below](#agent-hosts)), plus a self-configuration prompt. The entry is the
  profile's copy of the binary with the one argument `mcp`, and no
  environment (`stdioEntry`, which `weftcut print-config` matches). The
  `Generic` tab prints the connection facts unwrapped,
  because MCP standardises the protocol, not the config file. An `mcp add`
  one-liner accompanies a snippet where the host's CLI can express the whole
  entry (Codex and Claude Code for stdio; Claude Code alone for HTTP —
  `codex mcp add --url` takes only an env-var name for the bearer). Claude
  Code's one-liner removes an existing `weftcut` entry first, joined with `;`:
  `claude mcp add` refuses a name the scope already holds, an entry written
  for 0.7.x included. Windows paths are double-quoted for Git Bash and
  PowerShell.
- **Advanced: HTTP-direct** — URL, masked token, the same snippets in URL +
  header form, for each host whose config can name one; breaks when the app is closed and goes stale when port or
  token change. Until the binary is installed (an unpackaged run before
  `npm run build:cli`) HTTP renders as primary; "starting…" shows until the port is bound.
- **`initialize` carries `instructions` on both transports**: the session
  etiquette in ten lines (`main/mcp/instructions.ts`). The app's server sends
  it, and so does `weftcut mcp`, which answers `initialize` itself and embeds
  the same text (`apps/desktop/cli/instructions.json`), so a stdio and an
  HTTP-direct client read identical text. The
  etiquette is pinned equal to the head of the shipped skill; the last line
  names the app version and the served skill, so an agent whose skill copy
  carries another `metadata.version` knows to read that instead. `serverInfo`
  is `weftcut` (`weftcut-mcp` over stdio) at the app version (a bare dev
  `electron out/main/index.js` reports Electron's).
- **The skill**: `skills/weftcut/` staged with its required docs by
  `scripts/build-skills.mjs`, its SKILL.md stamped with the app version as
  `metadata.version`, shipped as an extraResource, and mirrored to
  `<userData>/skills/` at startup (`main/mcp/skillsInstall.ts`): that folder
  is the app's and holds exactly the bundle, so a file a release removed is
  deleted. The panel shows an install prompt pointing at that folder, plus
  the path, an open-folder button and a note that the agent's own copy does
  not update itself. The state describes the app's copy only: `current`,
  `stale` or `unavailable` with its fault; the panel shows the fault with
  *Try again* (no restart), and a packaged build that is not `current` raises
  a startup notice that main retracts by re-broadcasting `app:notices`.
- **The served skill**: the same bundle over MCP, on SEP-2640's resource
  mapping (`main/mcp/skillResources.ts`): `skill://weftcut/SKILL.md` is listed,
  the files beside it read by their relative paths
  (`skill://weftcut/{+path}`). It is the running version's, needs no copy and
  no open project; a client without resources reads the same files with
  `read_project { view: "skill", path? }`. The
  `io.modelcontextprotocol/skills` extension is not declared (no `skills/list`
  or `skills/get`), because hosts have barely adopted it; the URIs conform, so
  declaring it later is additive.

### Agent hosts

What differs between hosts is data in one table, `shared/agentHosts.ts`: the
config format and file, whether that file takes an HTTP entry, and the preview
surface the host's desktop app offers beside the chat (a view in its side
panel, a loopback page in its side browser, or none; a terminal session of
the same host has none). Nothing reads the surface yet. The block below is
rendered from the table; `main/mcp/agentHosts.test.ts` fails when it differs,
and its expected side is the text to paste.

<!-- agent-hosts:begin -->

| Host | Config file | HTTP direct | Preview surface |
|---|---|---|---|
| ChatGPT / Codex | `~/.codex/config.toml` | yes | side panel |
| Claude Code | `~/.claude.json`; project: `.mcp.json` | yes | side browser |
| Claude Desktop | none: an extension WeftCut writes | no | none |
| DeepSeek Harness | none: a plugin WeftCut writes | no | side browser |
| Cursor | `~/.cursor/mcp.json`; project: `.cursor/mcp.json` | yes | side browser |
| Generic | the client's own docs | yes | none |

The stdio entry per host, `<userData>/cli/weftcut` standing for the
profile's copy of the binary:

**ChatGPT / Codex**

```toml
[mcp_servers.weftcut]
command = "<userData>/cli/weftcut"
args = ["mcp"]
```

Or in a terminal: `codex mcp add weftcut -- '<userData>/cli/weftcut' mcp`

**Claude Code**

```json
{
  "mcpServers": {
    "weftcut": {
      "type": "stdio",
      "command": "<userData>/cli/weftcut",
      "args": [
        "mcp"
      ]
    }
  }
}
```

Or in a terminal: `claude mcp remove weftcut -s user; claude mcp add weftcut -s user -- '<userData>/cli/weftcut' mcp`

**Claude Desktop**

The extension file, whose manifest carries the stdio entry; open it in Claude Desktop:

```text
<userData>/claude-desktop/weftcut.mcpb
```

**DeepSeek Harness**

The plugin folder, whose patch carries the stdio entry:

```text
<userData>/dsh-plugin
```

Or in a terminal: `dsh plugin --profile web add '<userData>/dsh-plugin'`

**Cursor**

```json
{
  "mcpServers": {
    "weftcut": {
      "command": "<userData>/cli/weftcut",
      "args": [
        "mcp"
      ]
    }
  }
}
```

**Generic**

```text
transport: stdio
command:   <userData>/cli/weftcut
arg:       mcp
```

<!-- agent-hosts:end -->

**The content plugin** (`plugins/weftcut/`) carries a Claude manifest
(`.claude-plugin/plugin.json`), an Agent Plugins manifest (`plugin.json`) and
one small skill with no version in it. The skill sends the agent to the
served skill (`skill://weftcut/SKILL.md`) before its first tool call and, when
the `weftcut` tools are missing, sends the user to Settings → Agent. The plugin
declares no MCP server, hook or executable: the app registers the server
(ADR 0167). Its catalog lives in a separate repository whose one entry is a
`git-subdir` source pointing here. `main/mcp/contentPlugin.test.ts` holds the
two manifests' name, version and description equal, and fails when the
plugin's files change while `version` does not: `content.lock.json` maps each
version to a hash of the files, and a change needs a new version and entry.

**The DeepSeek Harness plugin** (ADR 0183) is what the DeepSeek Harness tab
hands over instead of a config entry. At every start the app writes it to
`<userData>/dsh-plugin/` (`main/mcp/dshPluginInstall.ts`), rewriting only the
files whose content changed: a generated `package.json` at the app's version, a
generated `cordis.patch.yml`, and plain JS the Harness loads as it is from
`apps/desktop/dsh-plugin/`, bundled into main at build time. The user adds the
folder once (`dsh plugin --profile <profile> add <folder>`, or Plugins → Add
plugin); the Harness links it, so later starts update it in place. A running
Harness serves a rewritten browser half at its page's next load and runs a
rewritten Host half from its next start; neither restarts the server.

- **The server.** The patch's `weftcut-mcp` row is the stdio entry, `serverName:
  weftcut`, running the profile's binary. Where the pasted `mcp-weftcut` row
  from older versions is still in the home patch, the plugin's row takes the
  name and the pasted one fails with "already in use", which the Harness logs
  and boots past.
- **The tab.** A right-sidebar page tab frames the companion page, sandboxed to
  scripts only (see Sandboxed frames below), and only while the tab is in
  view: the Harness keeps a collapsed sidebar's tabs mounted. The link is kept
  in the Harness page's local storage, since a tab's parameters do not survive
  a reload. Each time the tab comes into view, or opens again, it first asks
  the link's `/companion` (no-cors): a link whose app is closed or moved to
  another port gets the Open WeftCut panel instead of a dead frame. The tab is
  on the sidebar's new-tab page as WeftCut side preview.
- **Opening it.** A fresh result of `mcp__weftcut__open_side_preview` opens the
  tab, and its row keeps an Open button. With no link known, the tab shows
  Open WeftCut, which runs `/weftcut`: the plugin's Host half calls
  `open_side_preview` through the Harness's tool registry, with no model turn
  and no approval;
  when the app is closed it calls `launch_weftcut` and retries until the app's
  tools arrive (30 s bound). The command answers `WeftCut side preview: <link>`,
  which the tab, and a `/weftcut` typed in the composer, open.
- `main/mcp/dshPluginInstall.test.ts` holds the folder, the patch's command,
  rewrite-only-on-change, the names the tool row and command call the tools
  by, the link pattern, and the manifest dsh validates.

**The Claude Desktop extension** (ADR 0187) is what the Claude Desktop tab
hands over instead of a `claude_desktop_config.json` entry. At every start the
app writes `<userData>/claude-desktop/weftcut.mcpb`
(`main/mcp/claudeExtensionInstall.ts`), rewriting it only when its bytes
change: a zip of a generated `manifest.json` and the icon from
`apps/desktop/claude-extension/`, nothing executable. The tab's Open in Claude
Desktop button opens the file with the OS, which starts Claude's install
preview; once installed, the extension connects without a restart. Claude
installs a copy, so a rewritten bundle reaches it only when the user opens the
file again.

- **The server.** The manifest's `server.mcp_config` is the stdio entry: the
  profile's binary and `mcp`, which is also its `entry_point`. Its `name` is
  `weftcut` and it has no `display_name`, since Claude keys the server by
  `display_name || name`. A pasted `weftcut` entry in
  `claude_desktop_config.json` therefore takes the extension's slot rather
  than running a second server, and the extension does nothing until that
  entry is removed; the tab says so.
- **The id and version.** Claude knows the extension as
  `local.mcpb.<author.name>.<name>` (`WeftCut`, `weftcut`), and offers Update
  for a bundle with the same id and another version. The version is
  `1.0.0-c` and 12 hex digits of a hash over the manifest without its version
  and the icon, so it changes with the content and never with an app release
  alone. The zip has fixed timestamps and entry order, so equal content is
  equal bytes.
- `main/mcp/claudeExtensionInstall.test.ts` holds the name, author, command,
  version rule, the bundle's two files, and rewrite-only-on-change.

### Companion page

The side preview: a page beside the chat, for a desktop host's built-in browser: the project's
name, on request a live picture of the preview (copied as an image or popped
out picture-in-picture from the page), play / pause, frame steps and either
end with the editor's timecode and player keys, a small timeline to seek on,
export progress and outcome, and the agent calls seen since the page opened.
It reads the project and drives the player; it never edits. A terminal host
has nowhere to show it. Why a page and not a card in the chat: ADR 0168.

- **`open_side_preview {}`** answers `{ url }`:
  `http://127.0.0.1:<port>/companion#k=<page key>`. It carries no UI resource,
  so calling it draws nothing in the chat; the agent opens the link in the
  host's browser or gives it to the user. It answers with or without a project
  open, and the same over `weftcut mcp` as over HTTP. The name and description
  start from what the user says ("open the preview") and rule out opening the
  app: a host that found no match started another WeftCut install on its own.
  With the app closed only the binary's two tools are listed; `launch_weftcut`
  brings this one in through `tools/list_changed`.
- **Served by the app** on the MCP listener (`main/companion/`). The page's
  files are plain ES modules in `apps/desktop/cli/companion/`, with no build
  step of their own; the app bundles them at build time. The `weftcut` binary
  does not serve them (ADR 0168).
- **The page key** is 32 random bytes, hex, in `<userData>/companion_key.json`
  (`0600` on POSIX), apart from the MCP bearer: neither opens the other's
  routes. It is made once and never rotated by itself, and *Refresh* in
  Connect agent leaves it alone. With the port reused (the stored port is the
  first one tried), a page left open finds the app again after a restart.
- **Routes.** `GET /companion` and `/companion/ui/*` need no key: they hold no
  project data, and the key travels in the fragment, which a browser never
  sends. `/companion/state`, `/companion/events` (server-sent events read
  over fetch), `/companion/video` (the picture) and `POST /companion/control`
  (`play`, `pause`, `seek` with `t_us`, `focus`) need
  `Authorization: Bearer <page key>`. A missing or wrong
  key, the MCP bearer included, is `401` and a `Companion request rejected`
  row (never the header); a `Host` other than the loopback bind is `403`. Both
  checks come before any body is read; a control body over 1 KB is `413`. A
  control while no editor is attached is `409 editor_not_ready`. The event
  stream writes a comment every 15 s, and drops a page with more than
  256 KB unsent, which reconnects and reads the state again. The page's
  CSP admits only its own files, images included, and origin, with no inline script or style.
- **Sandboxed frames.** A host that frames the page with
  `sandbox="allow-scripts"` gives it an opaque origin; its requests arrive
  with `Origin: null`, which alone gets `Access-Control-Allow-Origin: null`.
  The key, not the origin, authorizes. No cookie or storage is used, so such a
  frame works as a tab does.
- **What the editor does for it.** The editor window attaches a bridge once
  it can hear main; main answers with what it needs and afterwards tells that
  bridge only of changes. While a page is open the editor pushes its transport
  (at most every 100 ms); with none open it pushes nothing. A reload, a crash
  or the window closing drops the attach.
- **The picture** is off until the user turns it on in the page; the choice
  is not kept across a reload of the page. While some page shows it, no
  export runs and the editor is attached, the editor captures its own preview
  canvas (the final composite) and encodes it: H.264 (Annex B) on a hardware
  encoder where one takes the size, else VP8 in software; an encoder that
  fails hands over to the next. When the last one fails, the editor tells
  main, which stops asking for the picture and tells the pages showing it;
  it asks again when a page opens the picture anew or another editor
  attaches. The capture follows the preview's canvas: switching between the
  editor and agent mode replaces it, and the new one starts on a keyframe.
  At most 15 frames a second and 960 px wide,
  2 a second while paused (every frame for 600 ms after a seek), a keyframe
  every 2 s, a frame dropped while the encoder is behind. With no page
  showing it nothing is captured or encoded. Meanwhile main turns the editor
  window's background throttling off, so a hidden window still paints.
- **`/companion/video`** is a run of frames: `u8` kind (0 config, 1 key,
  2 delta, 3 failed), `f64` timestamp in µs, `u32` length, little-endian, then
  the payload; a config's payload is `{ codec, coded_width, coded_height }` as
  JSON, a failed one's is empty. A page in a hidden tab closes the stream,
  unless the picture is popped out, and opens it again when shown. A new viewer gets the config and the last keyframe at once and
  continues from the next keyframe. A viewer with more than 2 MB unsent gets
  nothing until it is under again, and then only from a keyframe. The page
  decodes with WebCodecs; without them it says it cannot show the picture.
- **What the page says**, first that holds: the link no longer works (`401`);
  WeftCut is not running (it retries after 1 s, backing off to 5 s); WeftCut
  is opening the project; no project is open. Then, over the picture: an
  export runs (no picture until it ends); the picture is off ([Show picture]);
  the browser cannot show it; WeftCut could not encode it ([Try again]
  opens it anew); WeftCut is minimized, so the picture updates
  about once a second ([Show WeftCut]); starting; live. The stage carries the
  state as `data-picture`. It speaks the app's UI language.

### Walkthrough

An agent that is asked "how do I…" can point at the app instead of describing
it: step cards in the editor window, each beside a mark around what the step
is about. A step names its subject by an **anchor**, a name the product owns
(ADR 0201): `{ command }` (a command id), `{ panel }` (a panel kind),
`{ layer_id }` or `{ track_id }`. Never a selector or a coordinate, so a step
means the same in any shell that draws these controls. A step may carry no
anchor: what happens inside a dialog has no name to point at yet, and such a
step is its card alone.

- **`project://ui`** / `read_project { view: "ui" }` is what an agent reads
  first: `view` (`editor` or `agent`; the agent view shows no timeline or
  tools), `language`, `panels` (`{ panel, label, visible }`), `commands`
  (`{ command, label, keys, button, menu, panels? }`: the label in the app's
  language, the first key as the user bound it and as the app displays it,
  whether a button for it is on screen now, the menu listing it, and the panels
  whose focus arms its key) and `walkthrough` (the last one's `state`:
  `showing`, `completed` or `dismissed`, with `step`, `steps` and `client`;
  null when none was shown). Built from the catalogues the menus, the Quick
  Actions strip and Settings → Keyboard read (`renderer/walkthrough/uiReport.ts`).
  Main asks the editor per read, as it does for `project://playhead`, and the
  refusals are the same: `NoProjectOpen`, `EditorNotReady`.
- **`show_walkthrough { steps: [{ anchor?, text }] }`** shows up to 12 steps
  and answers `{ steps: [{ shown_on, label?, keys? }] }`: what stood for each
  step when it was resolved. A command shows on its `button`, else on the
  `panel` its key works in; a panel, a clip and a track header show on
  themselves; `card` means nothing on screen stands for the step now (or it
  has no anchor), and its card waits above the status bar with the text alone. Every anchor is
  resolved before any step shows, and an anchor the app does not have refuses
  the whole call: `UnknownCommand` (with the `nearest` ids), `UnknownPanel`
  (with every panel), `LayerNotFound`, `TrackNotFound`. A new call replaces the
  walkthrough showing.
- **It points and nothing else.** The tool runs no command, opens no panel and
  writes nothing to the project, its history or a work session; it is
  annotated a read. The user acts. A `command` step moves on when the user
  runs that command from any surface; every step has Back, Next and ✕. The
  card names the client that sent it and draws the command's label and key
  itself, so step text never states a key the user may have rebound. When a
  closed panel keeps a step off screen, the card offers to open it.
- **Nothing blocks.** The call answers once the first step shows. How the user
  got on is `walkthrough` in the read above, read when the user speaks again:
  a call that waited on the user would run into host tool timeouts.

## Multi-agent semantics

- The single-writer actor serializes all mutations regardless of source; each
  tool call commits or rejects whole.
- Every MCP call records as `Agent { client }`, `client` being the name the
  client declared in `initialize` (control chars stripped, ≤ 64 UTF-8 bytes,
  `mcp` when absent; over stdio it is still the client's own name). UI edits
  record as `User`. The tag shows in history, checkpoints and the status log.
- No edit locks or per-agent state; a conflicting commit fails its invariants
  and the agent re-reads and retries.
- The work session owns the history lock (`begin_agent_session`, `lock: true`
  by default). While it is held, every revert path (`undo`, `redo`, `jump_to`,
  `restore_checkpoint`, Revert all) from any other source fails with
  `HistoryLocked` (`invalid_request`), which names the holder and tells the
  caller to wait or ask the user. The owning connection's own reverts pass, so
  an agent undoes its own mistake without unlocking. The lock gates reverting
  only; edits still commit and record (`features.md#undo-stack-scope`). The
  session's end, its connection closing and the Agent panel's Unlock release it.
- A work session belongs to a connection, and a connection can vanish without
  a `DELETE`. The host closes a session whose client is gone (its standalone
  SSE stream closed for 90 s, or no request for 30 min when it never opened
  one — `REAPER_DEFAULTS` in `main/mcp/index.ts`); `weftcut mcp` ends its app
  session when stdin closes; `begin_agent_session { force: true }` is the
  takeover (it ends the stale session and begins the caller's). `AgentSessionBusy` / `AgentSessionOwnerMismatch`
  (`invalid_request`) carry the `holder`, also visible in `project://session`.
- `transcribe_clip` and `describe_clip` are clip-compute jobs (ADR 0121,
  `main/compute/jobs.ts`): a call with a `progressToken` gets
  `notifications/progress` on each phase change and at least every 15 s; an
  identical call (same source span and answer-changing args) joins the running
  job; only `notifications/cancelled` from every attached caller, or the app's
  Cancel, cancels it — a disconnect does not; a cancelled call answers
  `isError` with code `cancelled`.

## Tool surface conventions

- One declarative table per side single-sources schema and dispatch:
  `MCP_TOOL_DEFS` (`main/state/mcp-commands.ts`) for TS tools, `tool_table!`
  for Rust tools. Every schema property has an explicit `type` (clients coerce
  untyped fields to strings). Every tool has `annotations` — `readOnlyHint`
  on reads, `destructiveHint` on writes (true for removals and reverts),
  `idempotentHint` on sets (and `import_media`), `openWorldHint: false` on
  every tool that stays on this machine and `true` on `transcribe_clip`,
  `describe_clip`, `synthesize_speech` and `list_voices`, whose engine may be a
  cloud one — and the
  agent panel's read/write split reads the same flag. An argument a tool does
  not take is refused naming the accepted set (a renamed one names its
  replacement), never dropped.
- **Names** follow `<verb>_<resource>`, `delete_*` for every removal, one
  `update_*` per resource with optional fields; a field's set and clear are one
  tool taking `null`. A rename is a break: the old name gets `unknown tool`
  (ADR 0074), with no exceptions.

Six rules hold across the surface, each with its gate (ADR 0156 records the
first two):

1. **No silent no-op, no silent degrade.** A write that would ignore, drop or
   not apply an argument refuses: an empty patch, a flag call naming no flag, a
   `null` on a field where null means nothing, a time a few µs off a key. A
   `null` arm is advertised only where it means something (`label: null`
   clears, `t_end_us: null` makes a point). A read or render that delivers less
   than asked refuses, or says so in a typed field. Gate:
   `mcp.no-silent-outcomes.test.ts` sends every optional and nullable field of
   every write tool (TS, Motif, export, Rust) alone on a fixture project and
   fails unless the state changed or the call refused; its exceptions are an
   explicit list, each with a reason.
2. **The time base is in the name.** `t_*` is timeline-absolute (the owning
   composition's clock), `src_*` source-absolute (the media file's own time),
   `local_*` layer-local (µs from the layer's `t_start_us`); a role word comes
   after the base (`t_cut_us`, `t_edge_us`, `t_from_us`, `t_end_us`). A bare
   `_us` / `_s` is a duration (`duration_us`, `pad_us`, `delta_us`). A result
   in source time for a layer carries that layer's `mapping { layer_id,
   t_start_us, src_in_us, rate: {num, den}, source_phase? }`: timeline
   `t = t_start_us + (src − src_in_us − source_phase.in) / rate`.
   `project://tracks` envelopes carry `media_id` and `rate` (when ≠ 1) for the
   same sum. Gate: `mcp.time-base-names.test.ts` walks every input property
   and every result key a description documents; its exceptions are explicit
   lists (stored names whose rename is a project or preset migration).
3. **One error mapper on every route.** Every refusal, from TS, Rust, export,
   render, Motif or file IO, leaves in one shape through one mapper, and no
   result text carries Electron's IPC wrapper, a bare errno or an event name no
   MCP client receives (*Error model*). Gate: `mcp.error-vocabulary` over the
   whole catalog.
4. **Background state is readable.** No agent should need `sleep`, `pgrep` or a
   cache listing to learn what the app is doing:
   - A media card (`media://{id}`, each `project://media` row, the
     `import_media` answer) carries `derivatives`: `waveform` / `conform`
     (audio), `thumbnails` / `proxy` (video), each `"pending" | "running" |
     "ready" | { "failed": "<reason>" }`. A Bypass route has no `proxy`, nor
     has a DirectExport source whose import left its quick proxy out (the app
     setting `build_quick_proxies_on_import` off), until a `quick_proxy` job
     for it starts ([preview.md](preview.md#proxies)). Main keeps the job
     events and import plans no MCP session receives
     (`main/state/derivative-jobs.ts`). Shot detection is not a derivative: the
     call that needs it runs it.
   - A "not ready" refusal (`DerivativeNotReady`) carries `{ media_id,
     derivative, state, retry_after_s }`; a failed job says so with its
     `reason` and `retry_after_s: null`, and `import_media` of the same file
     re-runs it.
   - A busy admission (`ResourceBusy`) names its `holders` (`[{ kind,
     media_id?, mib, threads }]`, from the native ledger) and `retry_after_s`.
     A claim larger than the whole working allowance is `ResourceBudget {
     needed_mib, allowed_mib, setting, memory_target_mib }`, which no wait
     admits.
     An export steps down before that (`get_export_status`, `memory_steps`);
     one that fits this computer no way is `ResourceBudget { needed_mib,
     allowed_mib, host: true }`: `allowed_mib` is what the computer can spare
     now, and no setting is named.
   - `get_export_status { wait_s ≤ 60 }` blocks until the job's state changes.
     An export never fails busy: it waits in `queued`, with `queued: { reason,
     holders }` in the same holder shape, until admitted or cancelled; while it
     waits no new background claim is admitted. An admitted export whose mux
     waits for a CPU slot reads `queued` the same way, then returns to
     `finalizing`.
   Gates: `derivative-jobs.test.ts`, `faultText.test.ts`, the governor's holder
   tests (`native/src/resources.rs`).
5. **Guidance reaches every transport.** Both transports send the same
   `initialize` instructions, whose last line names the app version, so a
   stale skill copy is detectable (*Connection UX*). The skill carries process
   only (ADR 0046): skill or prompt prose that restates a tool's contract is a
   review failure, fixed in the description. Gates: `instructions.test.ts`
   (the etiquette equals the skill's head), `mcp.skill-conformance` (every
   name the skill uses is advertised).
6. **A tool names its nearest sibling** in *Siblings* below: one line on why
   both exist. The descriptions route both ways: the first sentence states
   the axis the tool owns, and the last names the sibling for each
   neighbouring intent. An agent that sees a tool through a search sees only
   it, not the neighbour that would have told the two apart. Before adding a
   tool, check an existing tool's arguments: two verbs that differ by one
   boolean are one tool with a flag. Review gate.

### Projects and the no-project rule

The actor always holds a project (a startup placeholder, or the one just
closed), so "a project is open" is a host fact: set where Open, New Project,
Save As, `open_project` and `create_project` land, cleared on Close Project.

**No project open ⇒ every project tool refuses** with `NoProjectOpen` and
dispatches nothing. Default-deny: only `APP_SCOPE_TOOLS` /
`APP_SCOPE_RESOURCES` in `main/mcp/mutationTools.ts` answer — the
Motif reads that can name the library (`list_motifs`, `read_motif`,
`preview_motif`, `export_motif` with `group: "library"`), the export preset tools,
`get_export_status`, `cancel_export`, `retry_export`, `open_project`,
`create_project`, `open_side_preview`, `read_project` for views `session` / `effects` / `taste` /
`skill`, and the resources `project://session`, `project://taste`,
`effects://catalog`, `motifs://current`, `skill://weftcut/*`. One predicate (`servesWithoutProject`) serves both gates;
`mcp.project-scope` sweeps the whole catalog. The Motif tools that change a
project (`create_motif`, `update_motif_files`, `delete_motif`,
`install_motif`) are project tools. The renderer is not gated.

Agents open or create a project **only when the user asked for that one**;
otherwise they ask. `project://session` reports `project` (null when none),
`recent_projects` and `default_parent_folder`. `open_project` takes an
absolute project folder or its `project.wcpr` (ADR 0180), and refuses a
`.wcpk` pack, whose unpack only the user places; both tools flush the previous project, drop its
history and checkpoints (as UI Close + Open does) and report `replaced`; the
renderer follows via `project:opened`. `open_project` on the folder already
open (compared by resolved real path) reloads nothing and answers
`{ name, dir, replaced: null, already_open: true }`. `create_project` validates the name with
the New Project dialog's rules (`shared/newProject.ts`), defaults the canvas to
1920×1080 at 60 fps and refuses a missing `parent_folder` when no default
exists.

## Resources

Every read names ids the way edit records do (`media_id`, `layer_id`,
`track_id`, `effect_id`, `composition_id`, `marker_id`, `link_id`,
`transition_id`, `tack_id`); no row answers a bare `id`. Two stored shapes
keep their own key: a marker's `anchor { layer, src_us }` and the work
session record in `project://session`. Inside `project://layers/{id}`, keys and
path nodes keep their stored `id` (`get_param_track` answers them as
`keyframe_ids`).

| URI | Returns |
|---|---|
| `project://composition` | one composition's settings only (`composition_id`, no tracks); `?composition=<id>` for a Group's |
| `project://compositions` | every composition (`composition_id`, label, duration) with `ref_count` (Group layers pointing at it; 0 = root or orphan) |
| `project://media` | the media pool keyed by media id; each row is the item with its `media_id` and `derivatives` |
| `project://tracks` | a composition's tracks (`track_id`, `enabled`, `locked`, `muted`, `solo`, `role`) with layer **envelopes** keyed like the edit records (`layer_id`, `effects[].effect_id`) and carrying what tells layers apart: `media_id`, Text `content` (first 80 chars), Audio `role`, `motif_id`, a Group's `composition_id`, `rate` when ≠ 1 — what an agent plans timeline edits against |
| `project://layers/{id}` | one layer in full (`layer_id`, params, effects with `effect_id`), from any composition; stored key times as `local_t_us` |
| `project://markers` | a composition's markers as marker records (`marker_id`, `t_us`, `t_end_us`, `anchor`) |
| `project://links` | a composition's links as link records `{ link_id, composition_id, members }` |
| `project://transitions` | a composition's transitions as transition records (`transition_id`, `from_layer_id`, `to_layer_id`) |
| `project://settings` | editing preferences, `audio_roles` (role gain / mute / solo) and `metadata`; `modified_at` moves on every recorded edit and is restored by undo/redo/restore — compare for change, not order |
| `project://taste` | the merged style (`extends` in `TASTE.md`, else `weftcut-default`) + overrides: roles, tokens, example `motifs` per role, `fonts` resolved against the project's `Fonts/` and installed families, provenance, diagnostics, revision. Pixel tokens are for a 1080-px frame. Read fresh every call; the app never writes `TASTE.md` |
| `project://session` | active work session (or null), recent sessions, history lock, `project` (`{name, dir, trusted}`: `trusted` says whether the user trusts its folder here, so its Motifs run, ADR 0182), `recent_projects`, `default_parent_folder`, `motifs: {missing, invalid, untrusted}` (the open project's Motifs that cannot render, each with `motif_id` and `diagnostic`; an untrusted one also with its `revision`, ADR 0174), `fonts: {missing: [{family, weight, italic, layer_ids}]}` (faces a layer asks for that resolve nowhere here, ADR 0176) |
| `project://portability` | what the open project needs from outside its folder for a copy (Save As, a pack, a sync) to play the same elsewhere: `portable`, `media: {outside, missing}`, `motifs: {missing, invalid, untracked}` (untracked = folders under `Motifs/` no layer places, left out of a copy, not counted by `portable`), `fonts: {excluded, missing}` (excluded = families the user keeps out of `Fonts/` in Settings > Project > Fonts; missing = families a layer asks for that `Fonts/` does not hold, installed here or nowhere; the read copies nothing), `style: {outside}` (the style `TASTE.md` extends when the folder lacks it). An untrusted Motif is not listed: its files are in the folder |
| `project://tacks` | the opening's tacks, oldest first (see *Tacks*) |
| `project://playhead` | where the user is in the editor, asked of the editor window at read time (see below) |
| `project://ui` | the editor's own commands and panels as the user sees them, and how the last walkthrough stands, asked of the editor window at read time (see *Walkthrough*) |
| `project://history` | recent ops and checkpoints (no snapshots); see below |
| `project://compiled` | compiled audio IRGraph |
| `composition://meter` | preview master-bus level `{ live, rms_db, peak_db }`, pushed ~2 Hz, `live: false` after 2 s of silence; a tap on what the user hears, never a render. Per-role meters reach no MCP surface ([audio.md](audio.md#meters)) |
| `media://{id}` | one pooled file as a card (`used_by`, `derivatives`, sub-resources). `resources/list` names one per file and `list_changed` fires on pool changes, so clients can @-mention media |
| `media://{id}/thumbnail` | middle thumbnail JPG |
| `media://{id}/frame/{src_us}` | frame at a source time, lazy-cached |
| `media://{id}/waveform` | peaks file |
| `media://{id}/analysis` | deterministic shot report at default params (one `analyze_clips` report's `src_*` shape, no `mapping`), computed on a miss, shared with `analyze_clips` |
| `media://{id}/description` | cached clip descriptions for the app's preferred engine and settings; `404` until `describe_clip` (purpose `clip`) ran; never runs inference |
| `media://{id}/shot-description` | the same for purpose `shot` |
| `effects://catalog` | every effect kind with param defaults, ranges and the keyframe path |
| `motifs://current` | the open project's Motifs without HTML (`list_motifs { group: "project" }`); empty with no project open |

Templates (`resources/templates/list`, RFC 6570): `project://layers/{id}`,
`project://composition{?composition}`, `project://tracks{?composition}`,
`project://markers{?composition}`, `project://links{?composition}`,
`project://transitions{?composition}`, `project://tacks{?composition}`,
`media://{id}`, `media://{id}/thumbnail`, `media://{id}/frame/{src_us}`,
`media://{id}/waveform`, `media://{id}/analysis`, `media://{id}/description`,
`media://{id}/shot-description`. `?composition=` is the only query a
`project://` read takes; an unknown key or a scope on a project-wide read is
refused, never answered with the root. A `media://*` read before its
derivative exists is resource-not-found with `DerivativeNotReady` data
(`media_id`, `derivative`, `state`, `retry_after_s`); a failed job reads
failed with its reason. The job events themselves reach the renderer only, so
no remedy names them.

`read_project { view }` serves the same views as a tool for clients without
resource support (`READ_PROJECT_VIEWS`, plus `media_thumbnail` / `media_frame`
as image blocks), through the same function, so the two never disagree.

**`project://playhead`.** The one read of the editor's view rather than the
project: `composition_id` (the timeline holding the keyboard, the root or a
Group entered from it), `t_us` and `timecode` on that composition's clock,
`playing`, `range` (the marked in/out as `{ t_start_us, t_end_us }` on the same
clock, a lone end running to the film's edge; null when none), `selection`
(selected layer ids) and `under_playhead` (the layers the playhead is over, as
`project://tracks` envelopes with their `track_id`). Main asks the editor per
read and the editor answers from its stores, so nothing travels between reads.
With no project open it is refused as every project read is; with the editor
window gone, reloading or still loading the project, or when its answer names a
project or Group the actor no longer holds, it is refused with
`EditorNotReady` (retry). While `playing`, `t_us` is where the playhead was
when asked. The skill's rule: on "here", "now", "this part", read it first; a
range wins over the selection, the selection over what lies under the
playhead.

**`project://ui`.** The second read of the editor rather than the project:
see [Walkthrough](#walkthrough).

**`project://history` positions.** `ops` is a window (the last 100 of a
200-entry cap) and `cursor` is an absolute stack index. `window_start` is the
absolute index of `ops[0]`; `jump_to` takes an op's `op_id`, which no eviction
shifts. `evicted` counts entries dropped off the front at capacity (the Initial entry included).
Only `window_start === 0 && evicted === 0` means `ops[0]` is the project's
start. Each op carries `summary`, `label_key`/`label_args`, `affected` and
`entity_labels` (resolved against whichever snapshot still holds each ref, so
deleted entities keep a name).

## Tools

### Results, snapping and refusals

- **Every edit answers with the committed record**, read back from the commit's
  snapshot (`structuredContent` + the same JSON as text) — never a bare id.
  Layer answers are the envelope plus `siblings` (link members carried),
  `moved` (what a ripple or transition placement shifted) and `adjusted`
  (`{ field, requested, applied, reason }`). Readers live in
  `main/state/mcp-results.ts`.
- **Snap and echo, clamp and refuse.** A sent time changes in exactly one way:
  it lands on the composition frame grid (a keyframe time on its layer's
  lattice: 48 kHz samples for Audio automation), with `reason: "grid"`. Every adjustment the UI's drag would make
  for a user who sees the ghost (floor at 0, clamp at the other edge or source
  end) is a refusal over MCP before any write (`NegativeLayerStart`,
  `TrimEdgeOutOfRange`). The mutations share one implementation; MCP parsers
  set `strict`. The one other adjustment is a Motif whose new props shorten
  its content (`reason: "content"`).
- **Composition scope.** Layer ids are unique project-wide, so layer-addressed
  tools take no scope and a layer inside a Group is edited like one in the
  root. `composition_id` on a tool that names a `track_id` is a cross-check;
  tools that pick or spawn a lane take it to choose the composition (root when
  omitted). A move never crosses compositions (`CrossCompositionMove`), a set
  never straddles two (`CrossCompositionSet`); only `create_group`,
  `add_group_members`, `ungroup_layer` and `move_layers_to_composition` move a
  layer between compositions.
- **Unrecorded writes** (undo walks past them): `set_track_flags`,
  `set_role_flags`, `update_composition`, `set_project_settings`, checkpoints,
  work sessions, the history lock and the tack verbs. Every other edit is one
  recorded commit.

### Siblings

One line per tool with a near neighbour: why both exist (convention 6).

- `move_layers` vs `shift_layers`: a named set and its link partners vs every
  layer from a time on, named by none.
- `move_layers` vs `trim_layer`: a move keeps the window and changes placement;
  a trim changes one edge of the window.
- `move_layers` vs `move_layers_to_composition`: within one composition vs into
  another (the only crossing besides the Group tools).
- `move_layers` vs `restack_layer`: a named lane or a time vs drawing order
  against an anchor layer or track, time kept.
- `move_layers_to_composition` vs `add_group_members`: lands at a chosen time
  on the destination's clock vs keeps the members' place on the outer
  timeline.
- `move_layers` vs `paste_layers`: one landing vocabulary; a move relocates the
  set, a paste copies it.
- `paste_layers` vs `add_layers`: copies existing layers with their params,
  keys and effects vs places new content from media, text or a Motif.
- `trim_layer` vs `retime_layers`: a trim changes the source window and the
  span; a retime keeps the window and changes the rate, so the span follows.
- `split_layer` vs `auto_split_by_shot`: cuts at the times given vs at the
  cached shot scan's boundaries.
- `delete_layers { ripple: true }` vs `shift_layers` with a negative delta:
  removes layers and closes their spans vs closes an empty gap.
- `remove_pauses` vs `delete_layers { ripple: true }`: finds, splits and closes
  pauses inside one clip vs deletes whole layers.
- `detect_pauses` vs `remove_pauses`: the same detection, read-only vs cut.
- `detect_pauses` vs `analyze_audio`: pauses in what plays (effect bake, link
  member) vs onsets and energy of a media item's source audio.
- `analyze_audio` vs `analyze_rhythm`: onsets and energy of ≤ 60 s from the
  waveform cache vs tempo, beats, bars and joins of up to 20 min from the
  conform.
- `rename_layer` / `set_layer_flags` vs `update_layer_params`: a layer's
  envelope (label, enabled, locked) vs its kind's params.
- `set_layer_flags` vs `set_track_flags`: the named layers vs a whole track,
  whose lock refuses every edit on it.
- `set_track_flags` controls one track. `set_role_flags` controls a role
  across the project. Both audio gates apply to preview and export (ADR 0023).
- `set_role_gain` vs an Audio layer's `gain_db`: the role's fold over every
  clip in it vs one clip.
- `restack_layer` vs `move_track`: one layer's z-order among the tracks vs a
  whole track's place.
- `update_layer_params` vs `set_param_track`: static values for several fields
  of one kind (each flattens that field's animation) vs one param's whole
  track, static or keyed.
- `set_param_track` vs `set_keyframe`: replaces the whole track vs inserts or
  updates one key by time.
- `set_keyframe` vs `update_keyframe`: by time, value first vs by id, for
  retime, easing, sides and continuity.
- `set_position` vs `set_param_track`: the position record (XY or Path, keys
  in `local_t_us`) vs one scalar track in timeline `t_us`.
- `set_position` vs `translate_position`: replaces the record vs offsets it in
  either mode.
- `update_layer_params` x/y vs `set_position`: one static spot (flattening XY
  motion; Path refuses it) vs the whole record, motion included.
- `add_effect` vs `update_effect`: adds a working effect with its params vs
  patches one already on the layer.
- `create_group` vs `add_layers` kind `group` vs `add_group_members`:
  pre-composes layers into a new composition vs places another instance of one
  vs moves layers into an existing Group.
- `ungroup_layer` vs `delete_composition`: dissolves a plain Group layer into
  its members vs removes a composition nothing places.
- `delete_media` vs `delete_layers`: removes a pool item (`force` cascades to
  its layers) vs removes placed layers, leaving the pool.
- `update_marker` vs `set_marker_anchor`: a marker's time, range, label, note,
  colour vs whether it follows a clip.
- `add_marker` vs `create_tacks`: the user's saved content, only when asked vs
  a review mark of this opening, recorded nowhere.
- `update_tack` vs `delete_tacks`: text, kind and status vs place (a tack's
  place is fixed; delete and re-create to move one).
- `reply_tack` vs `update_tack`: a new message in the tack's conversation vs
  rewriting your own tack (the user's are refused: reply, the user closes).
- `apply_transcripts` vs `apply_subtitles`: an engine's transcript with word
  timing vs a `Subtitle` item's cues as authored.
- `transcribe_clip` vs `extract_clip_audio`: the app's engine transcribes vs
  you get the source audio for your own model.
- `correct_caption_text` vs `update_layer_params`: words aligned from a
  verbatim script across every cue vs one Text layer's content.
- `restyle_to_taste` vs `update_layer_params`: back to the style's tokens vs a
  hand-set value.
- `analyze_clips` vs `describe_clip`: deterministic shot boundaries and stats vs
  a model's description of what is in the shots.
- `analyze_clips` vs `analyze_composition_shots`: the shots of up to 12
  sources in source time vs what a composition shows, cut by cut, in timeline time.
- `analyze_clips { sheet }` / `analyze_composition_shots { sheet }` vs
  `media://{id}/frame/{src_us}`: every shot's frame on one labelled image vs one
  frame per read.
- `compare_frames` vs `render_frames`: two source frames compared by numbers vs
  the composed output as JPEGs.
- `render_frames` vs `preview_motif`: the timeline as export renders it vs one
  Motif's own canvas at its own times.
- `render_frames` vs `check_composition`: pixels to look at vs findings from
  project data against craft and taste.
- `undo` vs `jump_to` vs `restore_checkpoint`: one op back vs to any op of the
  history window vs to a named state that survives eviction.
- `create_checkpoint` vs `begin_agent_session`: begin already makes one, so a
  separate checkpoint is a restore point the user names.
- `read_project` vs the resources: the same views through one function, for
  clients without resource support.
- `open_project` vs `create_project`: an existing folder vs a new project.
- `update_composition` vs `set_project_settings`: one composition's canvas,
  fps and duration vs project-wide editing preferences.
- `list_export_presets` vs `get_export_options`: the preset library vs the
  resolved settings one job would use.
- `start_export` vs `export_captions`: a rendered file as a job vs a caption
  body answered inline.
- `list_motifs` vs `read_motif`: the catalog rows vs one Motif's files.
- `create_motif` vs `update_motif_files`: makes a project Motif (a folder you
  edit with your own tools) vs writes its files when you cannot reach the folder.
- `install_motif` vs `export_motif`: proposes saving a project Motif to the
  library, for the user to approve in the app, vs saves a ZIP to a path.

### Analysis tools

- `analyze_audio { media_id, src_start_us?, src_end_us? }` — the original
  source audio of a media item (before gain, fades, effects, mix): waveform,
  onsets (`src_us`) and energy changes from the finest waveform cache, ≤ 60 s
  windows. Envelope estimates, not
  beats or LUFS. To show candidates, tack them; analysis never edits.
- `analyze_rhythm { media_id, src_start_us?, src_end_us?, beats_per_bar?,
  tempo_hint_bpm?, max_joins? }` — the same source audio, read from the
  48 kHz conform (refused `DerivativeNotReady` with `derivative: "conform"`
  until it exists), the whole item by default and at most 20 min per call.
  Answers, in source µs: `tempo` (`bpm`, `period_us`, pulse `clarity`, the
  share of 8 s windows that keep the tempo as `stability`, and metrical
  `levels` with `per_beat` pulses per tracked beat, so a sixteenth-note
  figuration shows as `per_beat: 4`); `src_beats_us`, one tracked level;
  `meter` (`beats_per_bar`, `downbeat_confidence` and the scored
  `candidates`); `bars` (`index` from 1 at the first downbeat, `src_us`,
  `confidence`, `rms_dbfs`) and `src_bars_end_us`; `joins` ranked best
  first, each cutting from `src_out_us` (the end of `from_bar`) to
  `src_in_us` (the start of `to_bar`), with `jump_bars` (negative repeats),
  `similarity`, `level_diff_db` and `score`; `join_count` before the
  `max_joins` cut. `rhythm` is `steady`, `drifting` (rubato or a tempo
  change: the grid follows, check by ear), `free` (no reliable pulse: the
  beats are guesses, no bars or joins are given; ask the user or cut on
  onsets) or `silent`; `notes` says the same in words. `beat_agreement` is
  the F-measure (±70 ms) between beats tracked on two independent onset
  features. A bar's `confidence` is local: how far its bar line stands out
  from the beats inside it. A bar may hold one beat more or fewer than
  `beats_per_bar` where the tracker inserted or dropped a beat. `beats_per_bar` counts the returned beats; with
  `tempo_hint_bpm` it picks the level first. `meter.candidates` keeps the
  other groupings and their scores: a close one twice the size is often the
  phrase, half the size the half bar; pass `beats_per_bar` when the metre
  is known. Method, parameters and known failures: ADR 0203.
- `detect_pauses` — pauses from the peaks of what plays: the baked effect
  sibling's when ready, else the media's (`peaks_source` `fx`/`raw`). A
  VideoClip resolves to its linked Audio member sharing its media
  ([features.md](features.md#pauses)). Levels are dBFS: `threshold_db`
  (default -34) and `noise_floor_db`, what to derive a threshold from (null in
  silence). `min_pause_us` defaults to 500000. The 80 ms bridge (a louder run
  that does not end a pause) is a constant, as in the UI, so a reviewed
  detection is the set a cut repeats.
- `remove_pauses` — the same detection, or `pauses` (reviewed
  `detect_pauses` ranges, cut exactly as given), then cut each pause's core
  (keeping `pad_us`, default 100 ms, at each end) and close the gaps, as one
  recorded edit. Linked partners are cut on the frame grid together. Refuses
  whole with `delete_layers { ripple: true }`'s refusals by name, and a
  reviewed pause outside the clip, overlapping another or no longer than its
  pad. For review first, use `detect_pauses` + one `create_tacks` batch, then
  `remove_pauses { pauses }` with the ranges the user kept. The project's
  `pause_review` setting speaks `threshold_db` too (stored as amplitude).
- `analyze_clips`, `describe_clip`, `compare_frames` read a video's SOURCE and
  are addressed like it (each item of `analyze_clips`' `clips`, each side of
  `compare_frames`): `media_id` (a pooled item, placed or not — B-roll is
  scanned and described without scratch layers) or `layer_id` (a VideoClip:
  the answer is clipped to the source it plays and carries its `mapping`).
  Either way the answer is `src_*`.
- `analyze_clips { clips: [{ media_id | layer_id }], … }` — 1 to 12 videos,
  scanned in turn and answered in call order as `clips`, each a report or,
  for a video that cannot be read, `{ media_id | layer_id, error }` in its
  place; the call is refused only when none can be read (one video: its own
  refusal). More than 12 is refused: a cold scan decodes each whole source,
  and a longer list could outlast a client's tool timeout. A report holds
  deterministic shot boundaries (`src_start_us`,
  `src_end_us`, `src_keyframe_us`, `duration_us`), `durations` (`count`,
  `total_us`, `min_us`, `median_us`, `mean_us`, `p90_us`, `max_us`,
  nearest-rank over the shots answered, so a layer's are clipped to its
  window; the top-level `durations` spans every clip), `cut_scores` (`src_us`) and per-shot
  stats from three frames (near each end and the midpoint): `brightness`
  (midpoint mean luma 0..1), `motion` (1 − SSIM of the end frames),
  `sharpness` (variance of the Laplacian of 0..1 luma, about 0.001–0.05;
  relative within a source) and the flags with their thresholds — `black`
  (all three below luma 0.02), `freeze` (SSIM ≥ 0.985 across them), `fade` (a
  monotonic luma ramp ≥ 0.15 touching below 0.10). Defaults `sensitivity=0.4`,
  `min_shot_us=500000` (`shot_default_opts`), `passes` shots, stats, events.
  Stats are advisory (proxy decode); flags are deterministic. Spots inside a
  shot are the opt-in `passes: ["spans"]`: one decode of the same input
  (720p proxy preferred) sampled every `step_us` (default 500000,
  100000–10000000) at 160 px, measured with the same luma / Laplacian / SSIM,
  answers `spans: [{ kind, src_start_us, src_end_us, value }]` sorted by
  start. `dark`: mean luma < 0.08 for ≥ 0.5 s, `value` the mean luma;
  `soft`: sharpness < 35 % of the source's median (non-dark samples) for
  ≥ 1 s, `value` the mean sharpness over that median; `frozen`: adjacent-sample
  SSIM ≥ 0.985 for ≥ 1 s, `value` the lowest SSIM. Each measurement stands for
  one step, consecutive ones merge before the minimum applies, a dark sample
  counts only as dark, and a span reaching the last sample ends at the source
  duration. A layer's spans are clipped to its window. Cached per (source,
  tier, `step_us`) beside the shot report; `compare_frames` stays the tool for
  one targeted pair. `sheet: true` adds one JPEG before the JSON, in cells 320
  px wide, at most four columns, each under a label strip
  (`jobs/frame_sheet.rs`). A shot up to 4 s long shows its cover frame
  (`src_keyframe_us`); a longer one a frame per started 4 s, at most six, at
  the middles of equal parts, so a dissolve the cut scan misses or a move
  inside the shot shows. A shot's first cell reads `clip#index start
  +duration`, the rest `clip#index time` (`clip` the position in `clips`,
  source seconds). The cells run through every clip's shots in call order,
  so one sheet can show a dozen short sources. A sheet holds whole shots, up
  to 24 cells. The answer's `sheet` is `{ shown ([clip, index] per shot),
  next_from?, width, height, columns }`; `next_from` counts every answered
  shot in call order, `sheet_from: next_from` draws the next page, and
  `sheet_from` without `sheet` or past the last shot is refused.
  Cells come from the `media://{id}/frame/{src_us}` cache, so a later read of
  one of those frames costs no extract.
- `analyze_composition_shots { composition_id?, t_start_us?, t_end_us?,
  sheet?, sheet_from? }` — what a composition (root by default) shows, shot by
  shot, in timeline µs (`main/mcp/compositionShots.ts`). The picture at a time
  is the topmost picture layer on an enabled track: a VideoClip, an untagged
  ImageOverlay or a Group (`CompositionRef`, one shot, not looked into); Text,
  Motifs, Color mattes and tagged graphics are overlays. Placement is not
  read, so a picture-in-picture clip above the base counts as what is shown.
  A shot ends where that layer changes (at a cut the incoming layer owns the
  frame) or where the clip on top crosses a shot boundary of its source, read
  from `media://{id}/analysis` (computed on a miss) and projected through the
  clip's rate. Two pieces of one source that play on across a split stay one
  shot. Each shot: `index`, `t_start_us`, `t_end_us`, `duration_us`, `kind`
  (`video`, `image`, `group`, or `gap` where nothing plays), `layer_id`,
  `media_id`, and for video `src_start_us` / `src_end_us` and `source_shot`
  (the shot's `index` in `analyze_clips { clips: [{ media_id }] }`). `description` is the cached
  video-understanding text best overlapping a video shot's source window, the
  `shot` purpose first, then `clip`; no model runs. `durations` has
  `analyze_clips`' shape over the shots answered, gaps excluded. A source
  whose scan fails is listed in `unscanned` and its clips cut only at layer
  edges. `t_start_us` / `t_end_us` keep the shots overlapping the range.
  `sheet: true` draws the same sheet from the source frames each shot shows
  (`analyze_clips`' cell rule over the window a video shot plays; a still's
  picture), labelled in timeline seconds; Groups and gaps have no frame and
  are listed in `sheet.skipped`.
  `sheet.shown` lists the shots drawn, in cell order.
- `compare_frames` — pHash Hamming distance + MSSIM of two source frames
  (`{ media_id | layer_id, src_us }` each);
  `similar` = `phash_hamming <= 10 && ssim >= 0.5`. Cross-aspect pairs lean on
  the pHash.
- `describe_clip`, `transcribe_clip`, `extract_clip_audio` — see *Speech* and
  *Video understanding*.

### Edit tools

Each maps to an actor command ([data-model.md](data-model.md) "Mutation
surface").

Media and tracks: `import_media { paths }` (1–50 absolute or
project-relative paths, every one checked before any is imported — a
directory or missing file refuses the call; answers `media: [record]` in path
order; a file the pool already holds — same file or same bytes — answers
`existing: true`, so the tool is idempotent, or relinks a missing item and
answers `relinked: true`; files outside `Media/` are copied in, ADR 0151, and
each record's `path` / `path_rel` name the pooled copy — reserved under
`Media/` when the copy is queued, with `copying: true` until it lands;
subtitle documents become `Subtitle` items; `.svg` is rasterised once to a
2048-px PNG), `delete_media` (`force` cascades like
`delete_layers`), `add_track`, `delete_track` (A/B roll protected),
`rename_track`, `move_track` (refuses the reserved A roll / B roll —
`TrackReserved`, they keep their place as `restack_layer` keeps them — and a
track holding a locked layer, `LayerLocked`), `set_track_flags`
(`enabled`, `locked`, `muted`, `solo`).

Layers: `add_layers` places 1–50 layers in one recorded edit, all or nothing
(spec D5). Shared fields sit flat on each layer (`track_id`, `t_start_us`,
`t_end_us`, `label`, a creation-time `transform`); `content` is a one-level
`oneOf` on `kind`: `video` (a Video item; the source window is `src_in_us`
plus the span at rate 1; `audio` defaults to `auto_pair_audio_on_import` and
`linked` lands and links the dialogue Audio on the same track's audio lane),
`image` (a still), `audio` (the only path for audio-only media; never paired;
frame-grid endpoints like every layer, sub-frame sync is a slip of
`src_in_us` through `update_layer_params`, and the window may reach past the
media into silence; `role` defaults to `music`), `text` (born in the
style's tokens for its `graphic_role`), `color` (the composition's size),
`motif` (props validated against `props_schema`; omitted props take style
tokens, then manifest defaults; a `media` prop names `"<media_id>"` or
`"<media_id>@<t_us>"`) and `group` (another instance of an existing
composition; refuses root, cycles, empty; `t_end_us` defaults to its length).
A layer without `track_id` opens a fresh track inside the same commit, in
`composition_id` (else the root); with one, `composition_id` cross-checks it.
Keys outside a kind's arm are refused, not dropped. A layer's envelope is two
tools, as a track's is (`rename_track` / `set_track_flags`): `rename_layer`
(`label`; `null` clears it) and `set_layer_flags` (`enabled` and/or `locked` on
exactly the named layers, one edit; nothing is expanded). Both refuse a key they
do not take naming its owner — `t_start_us` → `move_layers`, `t_end_us` →
`trim_layer` (they carry link partners and the source window), a param →
`update_layer_params`.
Other layer edits: `update_layer_params` (one closed `oneOf` variant per kind; a static
write replaces that field's animation, `x`/`y` included; it answers each
patched field as committed under `params`; `scale_linked` links the scale pair
after the scale fields — `true` copies the `scale_x` track onto `scale_y`, keys
included, `false` unlinks — and while linked one axis sent writes both; Text
has no scale fields — a bigger title is a bigger box, ADR 0049, and a Static
`set_param_track` on a Text scale is refused with the same words; Text `intro` (`FadeIn`/`SlideUp`/`SlideDown`/
`Typewriter`) and `outro` (`FadeOut`/`SlideUp`/`SlideDown`) presets stay on the
layer's edges and play in preview and export alike,
[render.md](render.md#text-entrance-and-exit-presets); VideoClip `crop` is a
normalized source rect, `null` resets; `src_in_us` on VideoClip, Audio, Motif
and Group is a **slip** — the window moves at its length, the span stays —
and there is no `src_out_us`: a window's length is changed by `trim_layer`, its
rate by `retime_layers`; `media_id` on VideoClip, ImageOverlay and Audio
**repoints** the layer at another pool item, keeping its transform, effects,
keyframes, retime and role, and moves the members of its link that play the
same old item with it, answered in `siblings: [{ layer_id, media_id, … }]`;
a member on another item stays. One undo takes the whole repoint back. It
refuses, writing nothing, an item the layer or a moving partner cannot play
(`MediaKindMismatch`: an Audio layer takes an audio item or a video item with
sound), an item shorter than a source window (`SourceTooShort`, never
clamped; an un-retimed Audio window already past its old item needs only a
new item at least as long), a locked partner (`LinkLockedMember`), and the
item the layer already plays; a refusal about a partner names its `link_id`
and the `update_link { remove_layer_ids }` that repoints the layer alone,
ADR 0192), `trim_layer`, `restack_layer` (anchored
z-reorder, [features.md](features.md#track-placement)), `split_layer` (an array of cuts, one atomic edit),
`auto_split_by_shot` (the cached shot scan at `analyze_clips`' defaults) — both
split link partners in lockstep and answer `siblings: [{ layer_id, segments }]`
for them — and `move_layers_to_composition`.

Moving and copying share one vocabulary: `layer_ids[0]` is the seed, its
landing is one of `t_start_us` / `delta_us`, and `track_id` moves only the seed
(every other member keeps its own track).
- `move_layers { layer_ids, t_start_us | delta_us, track_id? | "spawn",
  insert?, escape_link? }` moves a set and its link partners in one edit. A lane
  alone (no time) is legal; `"spawn"` opens a fresh top track for the seed, so
  lifting a dialogue Audio onto its own lane is `{ layer_ids: [audio],
  track_id: "spawn" }` and the link survives. `insert: true` is the ripple
  move: the set's span closes behind it (`planRipple`, the ripple delete's
  refusals by name) and room opens at the landing on every track; the seed's
  `t_start_us` is read on the closed timeline, i.e. where it starts afterwards.
  "Move the part after 1:30 to the start" is `split_layer` + one `move_layers
  { t_start_us: 0, insert: true }`. Answers `{ layers, rippled, track?,
  pruned_tracks }`.
- `shift_layers { t_from_us, delta_us, track_ids?, composition_id? }` sweeps
  every layer starting at or after a time. Positive opens room (the ripple
  insert); negative closes `[t_from_us + delta_us, t_from_us)` through the
  ripple planner, so a gap closes with one edge and a layer starting inside the
  span is `RippleInsideHole`, not a silent overlap; carried transitions keep
  their frame count. An empty sweep refuses.
- `paste_layers { layer_ids, t_start_us | delta_us, track_id?, unique? }` is the
  one copy tool (whole set, all-or-nothing; nothing is expanded). A Group clone
  is another instance of its composition unless `unique: true`, which
  deep-copies the composition (and the Groups inside it) so the copy edits
  independently; the answer's `groups` names each copy's `composition_id`.

Set tools take exactly the ids they are given — `delete_layers`,
`set_layer_flags`, `paste_layers`, `retime_layers` — and say so ("nothing is
expanded"); geometry tools (`move_layers`, `trim_layer`, `split_layer`) carry
link partners unless `escape_link`.

Deletes: `delete_layers` — `ripple: false` lifts (spans stay empty);
`ripple: true` closes each span on every track of the composition, every layer
by the same whole frames. A ripple refuses whole: `RippleInsideHole`,
`RippleCollision`, `RippleLinkStraddles`, `RippleLockedLayer` / `TrackLocked`.
A gap closes with `shift_layers` and a negative delta, by the same rules
([features.md](features.md#ripple-delete)). The remedy each refusal names
depends on the tool: only `delete_layers` and `move_layers` have a
`layer_ids` to widen.

Captions: one scope rule for the family — `composition_id`, the root when
omitted. `apply_transcripts` (keeps word timing; builds cues to the style's
caption limits — line breaks, `max_lines`, `max_cue_s`, `min_cue_s`; ≤ 1000
transcripts; refuses a transcript whose `source` signature no longer matches
its clip; answers `cue_layer_ids` in time order), `apply_subtitles` (lays a
whole `Subtitle` item onto caption tracks, ADR 0026,
[captions.md](captions.md#ingestion)), `correct_caption_text { script }`
(the full verbatim transcript, passed per call; text only, never cue
boundaries or timing; refuses when under half the caption words align to it;
answers `changes: [{ layer_id, before, after }]`, ≤ 20 listed),
`restyle_to_taste` (Text and Motif layers back to style tokens; groups
`look`/`position`/`motion`, default look + motion — a caption look change is a
caption-token edit plus `{ captions: true }`; the panel's explicit restyle is
not an MCP tool), `merge_captions`, `export_captions` (SRT/WebVTT body; a read;
`range` takes `start_export`'s span, snaps it the same way, clips cues to it
and shifts them to 0).

**Graphic role.** Text, ImageOverlay and Motif layers carry `graphic_role`:
`null` or a name matching `^[a-z][a-z0-9_]{0,31}$`. Built-ins: `title`,
`lower_third`, `callout`, `credit`, `logo`, `plate`, `illustration`, `none`.
Other names are custom roles, never refused; whether the taste declares them is
an audit finding. Set at creation or via `update_layer_params`; a Video refuses
one. Captions are always untagged (a caption is identified by its track).

Position and motion paths:

VideoClip, ImageOverlay, Text, Motif and CompositionRef layers have one active
`Transform.position` representation: `XY` (independent `x`/`y` animation) or
`Path` (timestamp-free geometry plus a scalar `progress` animation). For every
kind the position is the transform anchor's location (ADR 0112).

- `set_position { layer_id, position }` replaces the complete record in one
  undo entry. Its keys are timed `local_t_us`, **layer-local microseconds**,
  unlike the timeline-absolute `t_us` of `set_keyframe` / `set_param_track`;
  the answer echoes them the same way. Keys need only
  `{local_t_us, value}`; nodes need only `{ point }` (handles default to zero,
  `segment` to `"Line"`, `tangent_mode` to `"Corner"`). WeftCut generates every
  node and key id; sending `id` is refused. It replaces motion (annotated
  destructive); it does not fit or bake. Bounds: 1–128 nodes, coordinates
  within ±10 million px. A static `update_layer_params` `x`/`y` flattens XY
  animation too.
- `progress` is a fraction, **not percentages**: 0 start, 1 end, by distance.
  At most 4096 keys; only `Hold`, `Loop`, `PingPong` extrapolation (`Offset` /
  `Continue` refused).
- `translate_position { layer_id, dx, dy }` offsets the position in either
  mode as one undo step: every XY key (or the static value), or every path node
  with its handles and progress.
- In Path mode `x`/`y` writes are rejected; animate `path_progress`. Return to
  XY by sending XY tracks to `set_position`.

Example (a point at the start of a two-node line):

```json
{
  "layer_id": "00000000-0000-7000-8000-000000000001",
  "position": {
    "mode": "Path",
    "path": {
      "nodes": [
        { "point": { "x": 100, "y": 200 } },
        { "point": { "x": 500, "y": 200 } }
      ]
    },
    "progress": { "mode": "Static", "value": 0 }
  }
}
```

Then `set_keyframe` on `path_progress` with values 0 and 1 at two
timeline-absolute times.

Effects (visual kinds are realtime Pixi filters on the five visual kinds;
`audio.*` kinds are offline bakes on Audio layers, ADR 0027 / ADR 0063):
`add_effect { kind, params? }` (unknown kinds refused; the kind must match the
layer kind, `EffectKindNotApplicable`; `params` sets values at creation, so one
call adds a working effect), `update_effect { patch: { enabled?, params? } }`
(params as plain numbers, `{ "strength": 8 }`; `null` unsets a key; a value
written to a keyframed param replaces its keys), `move_effect`,
`delete_effect`. Param values are numbers in the catalog's ranges
(`effects://catalog`), and an unset param IS its catalog default
(`src/shared/effects/params.ts`): the effect record answers it, and a visual
param is keyframed as `effects[<id>].params[<key>]` with no prior write. An id
that names no effect on the layer is `EffectNotFound`. `audio.*` params are
static only (`AudioEffectParamStatic`).

Keyframes (timeline-absolute µs; record: [data-model.md](data-model.md#animated-values),
ADR 0058) are five tools over one track write:
- `get_param_track` answers `track` in exactly `set_param_track`'s write
  shape, so a read-edit-write round trip sends it back unchanged, with
  `keyframe_ids`, `local_t_us` and `preset_ids` parallel to its keys.
- `set_param_track` replaces the whole track in one entry (annotated
  destructive): `{mode: "Static", value}` holds one value,
  `{mode: "Keyframed", value: [keys], extrapolate?}` animates (Hold/Hold when
  omitted; `path_progress` takes Hold, Loop and PingPong only). Keys need only
  `{t_us, value}`; `easing` or `in`/`out`/`segment`/`continuity` shape them.
  Two keys that snap onto one frame are refused naming both
  (`KeyframesShareFrame`). It answers the committed keys `{keyframe_id, t_us,
  value}`.
- `set_keyframe` inserts or updates by time; the time snaps to the layer's
  lattice first, so a write a few µs off a key updates that key and keeps its
  id. On a Static track the first key replaces the static value, which is not
  kept.
- `update_keyframe` changes one key by id, applied in order: time (onto a
  frame another key holds is refused, `KeyframeOccupied` naming it), easing,
  sides with `out` last, continuity, `smooth: true` (Auto tangents on both
  sides).
- `delete_keyframe`; deleting the last key collapses the track to Static.

One easing vocabulary, `easing`, serves `set_keyframe`, `update_keyframe` and
a `set_param_track` key: a preset `{"preset": "<id>"}` from
`src/shared/easing.ts::EASING_PRESETS`, or a raw `{"kind": "Hold" | "Linear" |
"Bezier" | "Elastic" | "Bounce", …}`. It eases the segment leaving the key; on
the last key, which has none, the segment arriving at it, so keys authored in
time order each carry the easing of the move into them. A lone key has no
segment, and refuses one. Bulk authoring (`set_param_track`, `set_position`)
refuses caller ids: WeftCut allocates UUIDs because native export requires
them, and project load rejects a non-UUID keyframe id rather than
regenerating it. Every replacement mints fresh ids, so these tools are not
idempotent. Values are typed by `param_key` (`{r,g,b,a}` for `color`).

Valid `param_key`: VideoClip/ImageOverlay/Text/Motif/CompositionRef →
`scale_x, scale_y, rotation_deg, anchor_x, anchor_y, opacity`, plus `x, y` in
**XY mode only**, or `path_progress` in **Path mode only** (where `x`/`y`
writes are rejected). Text/Color → `color`; Audio → `gain_db, pan`. On a
scale-linked layer a keyframe tool's write to one scale axis is the linked
Scale: the other axis takes a copy (fresh ids) in the same commit, as the UI
fans it out.

Transitions (ADR 0048): `add_transition` (`placement: "overlap"` moves the
incoming layer left so both play their trimmed ranges, carrying what its
links and outgoing transitions join to it; `"extend"` borrows
outgoing tail media), `update_transition` (`(duration_us, extended_us)`
determine both window edges), `delete_transition` (restores the cut by
provenance, deleting an outgoing layer that is nothing but borrowed tail;
`TransitionRestoreCollision` if the gap was filled). An update or deletion
that moves the incoming layer carries the same layers as placement, so a
following transition survives; `moved` lists them. Two Audio layers
on one track support Crossfade; visual transitions default to `audio: "linked"`
to create a matching audio crossfade at the same cut, or accept `"none"` to
leave linked audio unpaired; a crossfade the linked audio already plays at the
cut is kept under either value and grows with an overlap placement or a
resize (refused as `TransitionDurationOutOfRange` naming it when it would not
fit, with `requested` the `duration_us` asked for). An audio
transition edit never moves picture
(`AudioTransitionMovesPicture`).

Audio roles (a mix fold, not a bus; ADR 0023): `set_role_gain` (recorded),
`set_role_flags` (mute/solo, at least one; mute wins; gates preview and
export; unrecorded and absent from the review diff, so an agent restores the
flags before handing back).

Links ([features.md](features.md#links)): `create_link`, `update_link` (add →
remove, one edit; below two members dissolves), `delete_link`. Membership is
read from `project://links`.

Groups ([features.md](features.md#groups)): `create_group` (pre-compose;
never partial), `add_layers` kind `group` (another instance), `add_group_members` (into a Group's
composition, keeping screen position), `ungroup_layer` (plain Groups only,
`GroupNotPlain`), `rename_composition`, `delete_composition` (orphans only,
`CompositionInUse`).

Markers and composition: `add_marker` (`color` defaults to the timeline's
marker blue; `note` as `update_marker` takes it), `update_marker` (`t_end_us: null`
turns a region back into a point; no other field takes null),
`delete_marker`, `set_marker_anchor`. A marker is the user's content — agents add one only when
asked, and use tacks otherwise. An anchored marker stores `{ layer, src_us }`
and re-derives `t_us` every commit; patching `t_us` moves the anchor; a
marker whose `src_us` leaves the clip's window is `hibernating` (kept, not
painted, revived when covered). An anchor is named by the layer alone.
`update_composition` (unrecorded; `duration_us: null` unpins; `fps` refused
with `FpsLockedByContent` once a layer exists now or in any history snapshot)
and `set_project_settings` (unrecorded; unknown keys and empty patches
refused; answers `{ settings, changed }`).

Time remapping: `retime_layers` (an absolute rate — source µs per timeline µs,
so 2/1 is double speed at half the length — or a target duration; keeps starts
and source windows; `preserve_pitch` sets the policy of the Audio and Group
clips among the targets, with or without a target). Nothing is expanded: the
answer's `unretimed_partners` names the link partners left at their old rate.
Frame sampling is the only interpolation, so there is no tool for it. Video,
Audio, animated ImageOverlay, Motif and CompositionRef retime; static images,
Text and Color do not.

Motifs ([motif-workspaces.md](motif-workspaces.md)) take paths, not file
handles, and name their subject `motif_id` on every tool. A project renders
its own Motifs, each a folder `Motifs/<id>/` recorded in the project's Motif
table; the library (built-ins and saved Motifs) is what Motifs are placed and
copied from. `add_layers` places a project Motif by its id, or copies a
library Motif in first, in the same commit; a lineage the project holds is
placed under its existing id, and `from_library: true` places the library's
Motif of an id the project uses for another. Tools name a project Motif by
default and a library Motif with `group: "library"`. `list_motifs` (both groups unless `group` names one; rows
without HTML or `content_hash`): project rows carry `status` ok | missing |
invalid | untrusted (with `diagnostic`), `state` in_sync | modified | update_available |
project_only against the library Motif of the same lineage (derived, never
stored), `from`, `path` and the latest proposal's `publication`; library rows
carry `status` builtin | installed, `version` and `in_project` (the project id
holding that lineage, or null). `create_motif { source }` makes a Motif in the
open project and answers `{motif_id, revision, path}`: `empty` (960×540, 5 s,
no props; optional `files`, in `update_motif_files` form, laid over it in the
same commit), `copy` (a project Motif, or a library one with `group: "library"`),
`zip` (keeps the id and lineage the archive carries; a taken id gets
`-<8 hex of the lineage>`) or `directory` (copied; a folder written under the
project's `Motifs/` that the table does not hold is adopted in place). Every
other source starts a new lineage, its id made from its name and numbered when
taken; the commit is the agent's. `read_motif` (a path answers
UTF-8 text ≤ 256 KiB, or `{size, sha256}` for a binary file; a folder whose
files make no package is still read, with its diagnostic), `update_motif_files`
(revision-checked batch; `expected_revision: null` repairs a folder whose files
make no package and is refused for a valid one; exact-match `edits`; the one inline binary form is an
entry `{path, base64}`, ≤ 256 KiB decoded each and ≤ 4 MiB per call; one
recorded commit, no approval), `preview_motif` (`local_t_s`: 1–24 times in
seconds from the Motif's start, not timeline time, on one labelled PNG contact
sheet; each frame the whole canvas scaled to bounds, 640 wide by default, never
cropped), `install_motif` (proposes; see below), `export_motif` (`path`
required: an absolute `.zip` in an existing folder; an existing file is
`PathExists`, never overwritten; annotated destructive) and `delete_motif`
(removes the Motif from the project, its folder kept; `MotifInUse` while a
layer uses it). A stale `expected_revision` on any of them refuses
`RevisionConflict` with `current_revision`. A Motif that cannot render is
named in `project://session` (`motifs: {missing, invalid, untrusted}`), and
`start_export` refuses `MotifUnavailable` with its `motif_ids` while a layer
uses one. It refuses `MediaUnavailable` the same way, before a job exists,
while the export reads a media item whose original file is `missing` or
`changed` (`project://media`): a video or image layer drawn in the range
when video is exported, or an audio layer heard in it when audio is,
Groups included. It names each item (`media[]` of `{ media_id, label, path,
state }`) and the `layer_ids` using them, and its options are `import_media`
of the original file (the same bytes relink the item) or a repoint of those
layers with `update_layer_params { patch: { kind, media_id } }`. An item that
is missing outside the range, or only in a muted or unplayed stream, does not
stop the export.

**A Motif runs only when trusted on this machine (ADR 0174, ADR 0182).** Every
Motif of a project whose folder the user trusts runs. In any other project, a
Motif whose revision this machine has not trusted (one that came with a
received project, a ZIP, or a folder from outside the project) is `untrusted`:
it draws the error placeholder, has no cover, and `preview_motif`,
`create_motif` `copy` and `install_motif` refuse `MotifUntrusted` with its `id`
and `revision`. `read_motif` reads it and `export_motif` writes it out, since
neither runs it. Only the user trusts a project, in the app's project trust
dialog; no tool can, so an agent says what it found with `read_motif` and
leaves the decision to the user. `project://session` reports `project.trusted`
and the untrusted Motifs.

**Saving to the library waits for the user (ADR 0046).** `install_motif`
freezes a project Motif's files as a proposal and answers `{state:
"awaiting_approval", proposal_id, revision, target: {id, version} |
{new_id}}`; the library is not touched. The target is the library Motif of the
project Motif's lineage (a new version), or `target_id` with
`expected_version`; with neither, a new library Motif whose id comes from the
manifest name (a name with no ASCII letter or digit gives `motif-` and lineage
hex digits, ADR 0171); an id someone holds refuses `MotifIdTaken {id, holder,
options}`, never a numbered `-2`. The user approves or rejects it on a card in
the app's Motifs panel (preview with editable props, the change against the
library version); approval adds a library version from the frozen package, or
saves it as a new library Motif, and writes no project, except that a Motif
saved as new while its project is open follows it (one recorded commit of the
user's). Rejection stores the user's note. The project row's `publication:
{state: awaiting_approval | approved | rejected, note?, library_id?,
version?}` reports the outcome, and every transition sends
`notifications/resources/list_changed`; there is no blocking wait, so an agent
tells the user to review and does not poll. A newer proposal from the same
Motif supersedes the older (`superseded_proposal_id`). Approval, rejection,
the user's own Save to library, restoring, deleting or renaming a library
Motif and updating a project copy from the library are renderer-only channels
(`approve_motif_proposal`, `reject_motif_proposal`, `publish_motif`,
`restore_motif_version`, `delete_library_motif`, `rename_library_motif`,
`update_project_motif`): none is an MCP tool, so no client approves its own
proposal.

### Workflow / safety

- `begin_agent_session { reason, lock?, force? }` — a batch the user agreed to:
  one Pre-agent checkpoint, the review baseline pinned unless changes still await review, one switch to the
  agent view and, unless `lock: false`, the history lock with `reason` shown in
  place of undo. One active session per project. A repeat from the same
  connection returns it and changes the lock only when `lock` is passed, so a
  repeat never undoes the user's Unlock (idempotent); another connection gets
  `AgentSessionBusy`, or with `force: true` ends that session (`end_reason:
  "forced"`, answered as `taken_over`) and begins its own. Answers the session
  with `locked`.
- `end_agent_session` — ends the caller's session and releases its lock; another
  connection gets `AgentSessionOwnerMismatch`. When the root's audit is not
  fresh the owner's end runs `check_composition` first and is held once on
  `hard` or `warning` findings (`{ ended: false, held: "audit", … }`); ending
  again with no edit between ends it. Reports `ended` (the session, null with
  none), `audit` and `tacks_to_review`. Ending changes no view and cancels
  nothing.
- `undo` / `redo` answer the stepped-over op as a history row. History is
  shared, so `undo` reverts the newest edit by anyone: `undone.actor` says whose.
- `jump_to { op_id }` — to the state right after an op of `project://history`.
  An op id survives the cap's front eviction; an index would shift under it.
- `create_checkpoint` — a named restore point for this project opening only:
  opening another project or quitting drops it. `restore_checkpoint` records the
  restore (clears redo). `project://history` lists checkpoints; deleting one is
  the History panel's.

### Tacks

A **tack** points the user at a stretch of the film without writing project
content (ADR 0115): runtime review state of the project opening, not in
history, not saved, untouched by undo, restore and the history lock; opening
a project clears them. It comments on **what plays in its range** on every
track and is either current or `outdated`, derived on read; the range moves
with its content (ADR 0117). A read gives the stored record (keyed
`tack_id`) plus `composition_id`, `t_us`, `t_end_us` (null only when its composition is gone),
`outdated`, `follows` (the layer the range moves with now, or null),
`awaiting` (whose move: the side that did not write last, null once closed)
and `for_you` (whether the conversation is with the reading connection).

Either side opens a tack and either replies (ADR 0185). The user's own has
`author: "user"`, no session, client or kind, and asks for a change; agents
reply to it and never update or delete it (`UserTack`). `replies` lists the
messages after the opening, oldest first. A user tack opened from a changed
range of Review carries `review` (ADR 0195): that range as it was then
(`class`, `t_start_us`/`t_end_us`, and `t_before_start_us`/`t_before_end_us`
where it was in the review baseline) and its `changes` — what made it play differently, each
`{ id, class, details, before_name? }` with `id` an entity key such as
`Layer:<id>`. It is frozen at creation: it names the edit the user meant even
after later edits move or undo it.

The user's messages on a tack are for one connection once they can be
(ADR 0193): the one that opened the tack, or the first to answer the user's;
a user tack nobody answered is for every agent. A connection that closed
hands its tacks to its client's other connections. Every read shows every
tack, with `for_you` saying which are the reader's. A read answers first, then
stamps `seen_at` on the user's messages that are for the reader, so a message
with `seen_at: null` is one its agent had not read before this read; the panel
shows the user that an agent has read it. A tack's text reaches an agent only
by a read; what says there is something to read is the user, or the
[inbox](#the-inbox).

- `create_tacks` — a validated batch (all or none; refusals name the index);
  `label` ≤ 200 chars, `body` ≤ 4000, `kind` `note`/`issue`/`question`; times
  land on the frame grid. Answers `{ tacks, hints? }`, each tack as a read
  gives it. Soft `hints` flag labels that name a time, ranges
  over gap only, and duplicates of the client's own open tacks. At most 1000
  per opening (`TackLimit`; nothing is evicted).
- `update_tack` — label, body, kind, `status` (`open`/`resolved`/`dismissed`).
  A tack's place is fixed; delete and re-create to move one.
- `reply_tack` — one message (`body` ≤ 4000) on any tack; at most 100 per
  tack (`ReplyLimit`). The user's reply reopens a closed tack; yours does not.
- `delete_tacks` — by ids or by `session_id`.

After a committing call, the caller's own open tacks it moved or outdated ride
on the result as `affected_tacks: [{ tack_id, label, change }]` (`moved` |
`outdated`); a non-JSON result gets a trailing text block.
`end_agent_session` adds `tacks_to_review` (the client's open outdated tacks).

### The inbox

Not MCP: an interface beside it that tells a listener a message of the
user's is new for it, never what it says (ADR 0193; measurements in
`docs/notes/tack-inbox-probe-2026-12-10.md`). `POST /inbox` on the MCP
listener, behind the same bearer and `Host` check (`main/mcp/inbox.ts`).
`weftcut inbox` (`cli/inbox.go`) is what asks, from an agent host's hook or a
script of the user's own; its flags are the contract, and the request it
sends is not. The skill tells an agent how to set its host up.

- `--check` answers at once; `--wait` holds until something is new, the app
  comes back, or `--max-wait` (50 min) passes. The caller writes the exit
  code, stdout and stderr of both outcomes as templates (`{text}`,
  `{text_json}`, `{count}`, `@file`); a usage error exits 64, never 2, which
  Claude Code reads as "block".
- **Who is asking.** The stdio server names its parent process on
  `initialize` (`X-WeftCut-Host-Process`, a `pid:start` pair); a tool call's
  `_meta` may name the host session (`sessionId`,
  `antigravity.google/conversation_id`). The command sends the session id its
  hook was given (`--hook-stdin`) and its own ancestors. A session id some
  connection named is the match; else the connections started by one of the
  asker's ancestors, leaving out those another session named when the asker
  names one. No match is silence. `--all` asks as the user: every message,
  no connection.
- **Told once.** One listener per `--key`, else per session id, else per
  matched connections. A nudge handed out is leased for 5 s and settled by
  the command's acknowledgement after it printed; unacknowledged, it is
  handed out again. One wait per listener: a newer one answers the older
  `replaced`. At most 500 listeners; the one that asked longest ago and is
  not waiting is forgotten first.
- **Listening** is an open wait. Its socket closing is how the app sees a
  listener stop.
- `weftcut inbox test` sends a nudge with no message behind it to the
  sender's own connections, or to every listener when it has none.

### Audit

`check_composition` checks a whole composition against the craft table
(`src/shared/craft.ts`, shipped as the skill's `craft/rules.md`) and the
merged taste, from project data alone, and the host remembers the result per
composition for the opening (ADR 0128). `hard` must be fixed before handoff,
`warning` fixed or tacked with the reason, `review` is a style departure to
confirm. Only rules with a right answer: `undeclared-role`, `text-offscreen`
(hard); `title-hold`, `lower-third-hold`, `text-pops`, `title-safe`,
`motif-off-frame`, `captions-covered`, `caption-line-length`, `caption-lines`,
`caption-cue-min`, `caption-cue-max`, `short-clip`, `role-inconsistency`
(warning); `token-drift` (review). `motif-off-frame` is a Motif canvas
reaching past the frame edge at its start or a transform key (a full-frame
canvas is exempt). `captions-covered` is an opaque layer — footage, a colour,
a plate Motif, a drawn scene (a frame-sized illustration Motif with no picture
prop, not on `ground: none`), or a Group holding one — on a track above a
caption track while cues are up. Group contents are checked through the
Group's transform and timing. Text extents are estimated (0.55 em advance,
1.25 em line). `revision` hashes the composition and taste revision; an audit
is fresh while both are unchanged. `start_export` and `end_agent_session`
audit the root when it is not fresh and report `audit` beside their result;
neither blocks the user or an export.

### Render and export

Export jobs are application-session jobs shared with the UI (ADR 0111).

- Presets (app-scoped, the export dialog's library): `list_export_presets`,
  `create_export_preset`, `update_export_preset`, `delete_export_preset`.
  `update_export_preset` takes any of `name`, `settings` and `default: true`
  and writes them together (one `update` change plus the default in one
  settings write). Built-ins (`builtin:match`, `builtin:hd`, `builtin:fullhd`,
  `builtin:uhd`) are read-only apart from `default: true` and adapt to the
  project; names are unique, ≤ 40 chars; presets store no engines, paths or
  ranges. The settings schema is in the tools' input schemas, not in results.
- Jobs: `get_export_options`, `start_export`, `get_export_status`,
  `retry_export` (an `awaiting_retry` finalization), `cancel_export`. With
  `preset_id`, its values then per-job `settings`; otherwise saved project
  settings over the default preset. Neither writes the project or a preset.
  `range` is `{ t_start_us, t_end_us }`, timeline µs, half-open.
  Reuse a `request_id` only when unsure a request arrived; different arguments
  under one id fail. Conflict policy `rename` (default) or `fail`; MCP never
  overwrites. Every start passes one gate before a job exists (ADR 0192 §3).
  First the request: settings, `output_path` (absolute, in an existing folder
  or the project's own `output/`, created on demand; the extension
  `get_export_options` reports; a file name the file system holds, with room
  for the number `rename` may add) and an `on_conflict: fail` collision, each
  refused alone as `invalid_params` (`PathExists`, `PathNotFound`,
  `InvalidArgument`). Then the faults that are cheap to find, in this order:
  `NoMaterial` (a video export that draws nothing in range),
  `MotifUnavailable`, `MediaUnavailable` and the folder check
  (`DestinationRefused` with its `reason`; `DiskFull` when the folder's disk
  has under 64 MiB free; else `OutputUnavailable`, alone). Every fault found
  is refused together: the first's fields flat as one fault is refused,
  `faults` listing them all (the first included) with each one's `options`,
  and one `message` saying each. The call is `invalid_params` only when an
  argument fixes every fault, else `invalid_request`. A refused start leaves
  no staging file and makes no folder. A refused `request_id` is not
  recorded, so the same id runs once the cause is fixed. `from_job_id`
  reruns a finished job (completed, failed or cancelled) of the open project:
  its resolved settings, range, `output_path` and conflict policy are the
  base, and `preset_id`, `settings`, `range`, `output_path` and `on_conflict`
  sent with it override them. It needs a new `request_id`; a UI job's
  `overwrite` reruns as `fail`, so rerunning a completed job onto its own file
  refuses `PathExists` unless `on_conflict: rename`; a job's experimental
  10-bit opt-in carries over. An unknown job is `ExportJobNotFound`; a job of
  another project, or one that failed before its settings resolved, is
  `InvalidArgument`; a running one is the active export (`ExportBusy`). `get_export_status`
  answers `{ job }`: the job named, else the active one, else the most recent;
  `null` only before any job ran. `wait_s` (≤ 60) blocks until that job's
  `state` changes (progress does not wake it) and answers at once when it is
  terminal; there are no progress notifications. A failed job's `error`
  carries its kind, an export fault variant (ADR 0192: `NoMaterial`,
  `RendererCannotDraw`, `EncoderUnavailable`, `EncoderFailed`,
  `MotifUnavailable`, `MotifFrameFailed`, `MediaUnavailable`,
  `MediaUnreadable`, `AudioEffectFailed`, `DestinationRefused`, `DiskFull`,
  `ResourceBusy` with `holders`, …, else `ExportFailed`), with its ids and
  data (an `EncoderFailed` names its `encoder`: `{ engine, name, hardware }`,
  and a hardware one offers `start_export { from_job_id, settings: { hw_accel:
  "software" } }`, that job again on the CPU; a `MotifFrameFailed` names
  `motif_id`, `layer_id`, the frame's timeline `t_us` and the Motif failure
  code as `cause`, and offers `preview_motif` (with `local_t_s` to choose) and
  `read_motif` on that Motif, then `start_export { from_job_id }` once); an
  English `message`
  naming the cause, its subjects and every option; `options[]`, which for
  a failed job always include a new `request_id`; and `detail`, the lower
  layer's own words, for reading only. `code` keeps the job's code
  (`export_failed`, `encoder_unavailable`, `finalization_failed`, …):
  branch on `error`. A job `awaiting_retry` carries the same `error`; its
  options are `retry_export` and `cancel_export` on that job, then asking
  the user.
  Once the video encoder is chosen, the job's `encoder` names it
  (`{ engine: "native" | "webcodecs", name, hardware }`; WebCodecs names
  neither), so a software encode under `hw_accel: auto` is never silent.
  `memory_steps` lists what the export did to fit this computer's memory,
  absent when it ran as asked: `alone` (it took memory past the Memory
  target, and the preview stayed paused) and `low_memory_encoder` (the
  software encoder ran without look-ahead: same codec, size and rate control,
  a file that compresses less well). A `ResourceBudget` with `host: true`
  did not fit even then; its options are a smaller `width`/`height` or
  asking the user to close other applications, not the Memory target.
  Once anyone cancels a job, `cancelled_by` names the first to ask: `user`,
  `agent` with its `client`, or `app` (quit, the export window gone). It
  stays whatever the job ends as: a cancel that loses to publication ends
  `completed`, and the export window going away ends `failed`.
  Only a completed status certifies `output_path`. Export locks
  editing and project switching until terminal; closing MCP does not affect
  the job; jobs do not survive an app restart.
- `render_frames` — read-only JPEGs of the root through the export pipeline
  (same decode, Motif frames and compositor), at timeline `t_us` (1–24) or sampled
  over `layer_ids` (settled, middle, exit, after each cut and shot change;
  ≤ 24); a labelled contact sheet by default. Refused while an export runs or
  before the editor has announced the project. The preview yields its decoders
  for the call, as it does for an export, and says who holds them in place of
  its picture ("An agent is viewing" / "Exporting"); playback pauses and
  resumes after.
- Renderer capability (`renderer/render/rendererCapability.ts`, one query for
  preview, stills and export). Without WebGPU and WebGL2 Pixi falls back to its
  canvas renderer, which draws no clip effects, crops or transitions. A
  `render_frames` call whose frames hold any of them is refused before drawing:
  `invalid_request`, `RendererCannotDraw { renderer, missing, layer_ids, t_us,
  needs }`; frames without them render as usual. When effects are all it
  lacks, the refusal's `options` offer `without: ["effects"]`: the call then
  draws with effects skipped (the preview's effects-off mode, on any host, no
  project edit) and answers `omitted: ["effects"]`, or `omitted: []` when no
  frame held one, each skipped frame labelled "effects off" on the sheet; crops
  and transitions still refuse. An export whose range holds them fails before
  encoding with the same variant on the job's `error`; export takes no `without`.
  `encoder_engine` / `decode_engine: auto` pick what the host runs: no WebGL
  means WebCodecs encode (8-bit H.264/HEVC/AV1 at a bitrate) and no native
  decode; anything else fails as `EncoderUnavailable` naming `encoder_engine`.
- `project://compiled` shows the audio composition before rendering.

### Prompts

User-invoked workflows (slash menu / command palette), `native/src/mcp/prompts.rs`.
A person invoking one has no ids, so no prompt asks for one: a `clip` (or
`track`) argument names it in words, or is left out, and the body's first step
has the agent find it in `project://tracks` and ask when none or several fit.
A prompt body carries steps and tool names only; each tool's contract stays
in its description (convention 5).

- `/cut-pauses { clip?, threshold_db?, min_pause_us?, pad_us? }` — one
  `remove_pauses` call, or review first: `detect_pauses` → one `create_tacks`
  batch of region tacks → `remove_pauses { pauses }` with the ranges the user
  kept.
- `/auto-caption { clip?, language? }` — `transcribe_clip` →
  `apply_transcripts` with its `transcripts` as they came; never an uploading
  `backend` without the user's consent.
- `/voiceover { script, voice, track? }` — `list_voices` to check the
  voice, then `synthesize_speech`, splitting a script over `max_chars` at
  paragraphs.

## Agent panel and lifecycle

- View selection is the renderer's: manual entry/exit only switches layout —
  no session, checkpoint or lock change. `begin_agent_session` auto-enters the
  agent view once. The main-owned `AgentActivityService`
  (`main/agent/activity.ts`) holds one work session per project opening, keyed
  by the initiating MCP connection.
- A session ends by `end_agent_session`, a local end, a takeover or a definite
  transport close, releasing its undo lock; the user has a separate Unlock.
  There is no idle timeout. Running calls keep their attribution
  (`AsyncLocalStorage` carries call identity) and outcome.
- Activity is a structured stream separate from diagnostic logs: history ids,
  localized labels and object names, outcome, duration; bounded, redacted
  arguments. History keeps runtime provenance on snapshots, so restore,
  undo/redo and branch replacement mark effects applied or reverted; ids past
  the 4000-op provenance horizon read as unknown, never as reverted.
- Retention: the latest 1000 completed activities plus all running ones; not
  persisted; a project replacement starts a fresh stream and late results from
  the old opening are dropped. Deltas are versioned by opening id and revision;
  the renderer repairs gaps with a snapshot.
- Both layouts share one panel and store. Quick successful reads fold; slow
  calls, writes and failures stay individual (`readOnlyHint` decides a read).
  Checkpoint restore is gated by availability, lock and pending restore. Object
  navigation is editor-only; the agent view can jump its preview to a review
  item's time without selecting, entering compositions or starting playback.
- The connection status shows the listening service, registered clients
  (name/version, last request) and running calls, or the session's reason.
  Registration is not a heartbeat. The agent view gives it a row above the
  tabs. The editor folds it into the tab bar: a service dot whose popover
  holds it, End while a session runs, and the Activity tab's failures-only
  toggle. The editor's status bar already shows what runs (work pill) and
  what awaits review (bell).

## Review

After agent work the user reviews what differs from the state they last
accepted (ADR 0115). The diff is pure: entities compared by identity, each its
own added/removed/modified change, facts from the entity's own values, no
inferred cause or carried moves (ADR 0116). The baseline is the state just
before the first agent commit since the last approval, and every difference
from it is listed, the user's later edits with the agent's (ADR 0197). The list is settled
as a whole — *Approve all* (moves the baseline, records nothing) or *Revert
all* (a recorded restore to the baseline, under the history lock) — and both
refuse when the view has moved on. Removed entities are drawn at their
baseline place, labelled as such. The Changes tab reads range first: each
changed range of the timeline on screen is a row holding the changes that
make it play differently, which the user confirms, plays, and opens a
tack from (the tack keeps them as `review`; ADR 0195). Tacks paint in their own Review lane under
the marker lane while the *Tacks* switch is on and the
opening has had a session or a tack; overlapping chips collapse into a group
chip.

## Tool description quality

Every client reads the whole catalog into context every session, so each
sentence is a standing cost.

- **A description carries**: what the tool does and when to pick it over a
  sibling; non-obvious argument semantics and defaults; the return shape; the
  refusals an agent must plan around, by name. An unrecorded write ends with
  "Unrecorded."
- **The schema carries**: a one-line meaning with unit for every property;
  enums for closed vocabularies; `param_key` as the animatable enum plus the
  effects pattern; `update_layer_params.patch` as one `oneOf` per kind,
  generated from the parser's key table. A `null` arm only where null means
  something omission does not. A variant is a self-contained `oneOf` arm that
  repeats every sibling field, and no tool schema branches at its root:
  Codex renders only the arms of an object that has both, so fields beside
  constraint-only arms vanish. A cross-field rule ("exactly one of") is the
  description's and the parser's.
- **Neither carries**: types in prose, mechanics, rationale, history (this
  doc), or the moment-of-failure explanation (the error message).
- **Gates**: `mcp.description-budget.test.ts` caps descriptions at 700 chars
  (≤ 17 allowlisted complex tools at 1100), nested property descriptions at
  260, and the compact tools array at 160,300 UTF-8 bytes; it also refuses
  `$schema`, `title`, `format` and `default: null` in schemas.
  `mcp.schema-semantics` pins enums and variants to the parsers and refuses
  a root-level branch or an arm that drops a sibling field.
  `npm run mcp:catalog:check` regenerates the Rust snapshot from the built
  addon and fails on drift (CI, `build`, `build:e2e`).
  `mcp.docs-coverage.test.ts` requires every advertised tool, resource and
  prompt to be named in this doc.

## Error model

A refusal is the tool's **answer**, not a protocol fault: every failure inside
a tool returns `isError: true` with text that names the cause and the options
— the one part every client shows the model. `structuredContent` mirrors it:
`code` (`invalid_params` when the caller can fix it, `invalid_request` when no
argument can, `internal` otherwise; `cancelled` for a cancelled compute job),
`message`, `error` (the variant, always present), ids and `options[]`. Nothing
lives only in `structuredContent`.

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "layer overlap on track 7f3a…: [5000000, 10000000) µs collides with layer 9c1d… at [4200000, 8000000) µs. … Options: …" }],
  "structuredContent": {
    "code": "invalid_params", "message": "…", "error": "LayerOverlap",
    "blocking_layer": "9c1d…", "options": [{ "action": "move_layers", "layer_id": "9c1d…" }]
  }
}
```

- Every `CommandError` has its own arm in `mapCommandError`
  (`main/state/mcp-commands.ts`), which takes the raising tool because a
  remedy can depend on it (only `delete_layers` and `move_layers` are told
  "add it to `layer_ids`"). `LayerOverlap` options are validated against the geometry.
  `mcp.error-vocabulary.test.ts` keeps any variant from falling through to its
  bare name.
- Host-raised families (not `CommandError`): `NoProjectOpen`
  (`invalid_request`, `NO_PROJECT_OPEN_MESSAGE` in `main/mcp/toolResult.ts`);
  the workspace errors of `open_project` / `create_project` — wrong path or
  name (`invalid_params`), or a folder that cannot be opened here
  (`ProjectSchemaTooNew`, `ProjectInvalid`, …; `invalid_request`, so a client
  that retries on `invalid_params` does not loop); the tack store's
  `TackLimit` / `ReplyLimit` / `NoCurrentCall` / `UserTack` (`invalid_request`)
  and `TackNotFound` plus argument errors (`invalid_params`).
- One mapper at the boundary: every refusal, from any route (TS, Rust,
  export, render, Motif, file IO), leaves through `toolErrorResult`
  (`main/mcp/toolResult.ts`). It rewrites foreign text (`main/mcp/faultText.ts`):
  Electron's `Error invoking remote method '…'` wrapper is dropped, errno text
  becomes a sentence with its own variant (`PathNotFound`, `PathExists`,
  `PermissionDenied`, `DiskFull`, …), and a resource-admission refusal becomes
  `ResourceBusy` (the MiB it needed and found, the `holders`, `retry_after_s`)
  or, for a claim no wait admits, `ResourceBudget` naming Settings ›
  Performance › Memory target and the target that would admit it. A route that names no
  variant gets the code's (`InvalidArgument`, `InvalidRequest`, `Internal`).
  Export refusals map the job service's codes onto variants
  (`exportRefusal`, `main/mcp/exportTools.ts`); an unknown argument names the
  key and the export tool that takes it. A refusal that is an export fault
  (`NoMaterial`, `MotifUnavailable`, `MediaUnavailable`, …) carries the same
  fields as a failed job's `error`; several found together by the start gate
  add `faults`, each with its own `options`, on the refusal and on a UI job's
  `error` alike.
  Main writes a job's `error` once (`recordError`, `main/exportJobs.ts`)
  from the fault the failure point reported: `message` is English whatever
  the UI language, and the raw text, without the wrapper, is `detail`.
- `mcp.error-vocabulary` sweeps every catalog tool (TS, Motif, export and the
  Rust snapshot) and fails on a refusal outside this shape, and on
  `Error invoking remote method`, an errno prefix or `media:job_complete` in
  any result text (an errno prefix is allowed in an export `detail`, the
  lower layer's words). It also sends every export fault kind as a failed
  job, a job awaiting retry and a refusal, and checks each option names a
  catalog tool with arguments it takes, or a listed resource.
- JSON-RPC errors are reserved for faults of the request: an unknown tool name
  (`-32602`), a failing `resources/read` or `prompts/get` (no `isError`
  slot; a gated resource read is `InvalidRequest` with the no-project message;
  a URI that names nothing is MCP's resource-not-found, `-32002`).
- Arguments are checked before dispatch on every route: TS parsers, or the
  advertised schema for motif and Rust-parsed tools, so all missing fields are
  named at once in the tool's own vocabulary.

## Speech (optional, user-supplied)

Speech-to-text runs over pluggable backends — OpenAI Whisper and ElevenLabs
Scribe (cloud), whisper.cpp and FunASR sidecars (local), and `byo_endpoint`, any
OpenAI-compatible transcription server (ADR 0036). Keys live in `safeStorage`;
main injects the selected model's config into every call that resolves an
engine, so the Rust resolver is stateless. Transcription uses the model
selected in Settings → Transcription (a picker that activates a model only
after its downloads install and a minimal inference succeeds); nothing is
substituted (ADR 0064). When it cannot run and the call names no `backend`,
the refusal says it is the model selected in Settings, names what is missing,
and lists the options: repair or reselect it, a ready local engine to pass as
`backend`, or an engine that uploads (`openai`, `elevenlabs`, `byo_endpoint`) —
only with the user's consent. Voiceover runs the provider selected in
Settings → Voiceover (OpenAI `tts-1`, or ElevenLabs with the model chosen
there: `eleven_v4`, `eleven_multilingual_v2` or `eleven_flash_v2_5`), injected as
`voiceover_backend` and `voiceover_model`; none selected refuses naming that
setting, and a key saved for transcription never selects it (ADR 0184).
Unconfigured speech tools stay listed and refuse naming the Settings panel.

- `transcribe_clip { layer_ids }` — one timeline-absolute envelope per layer,
  in order: `{ source { layer_id, signature }, backend, segments (with
  words), language, word_timing }`, ready for `apply_transcripts`; a
  layer that refuses goes to `failed` with its message. A VideoClip is read
  through its linked Audio member, the audio that plays (the rule
  `detect_pauses`, `remove_pauses` and `extract_clip_audio` share).
  `word_timing` is `exact` (engine token offsets) or `interpolated_from_cue`.
  Retimed times are projected by the playback rate. `language` is BCP-47 (the
  engine gets its primary subtag); a model whose catalog entry lists its
  languages (`paraformer-zh`: `zh`) refuses a requested or detected language
  outside them, `LanguageNotCovered`, with the ready engines that cover it.
  Network engines get long audio in pieces cut at the quietest 200 ms near
  each mark: 10 min for `openai` and `byo_endpoint`, 24 min for `elevenlabs`. `backend` is a **strict** override (that engine or an error
  naming the missing piece). `word_timestamps` defaults to true;
  `normalize_audio` (default false) applies constant gain toward −3 dBFS
  (≤ +24 dB) to a private copy and reports it. A retry after a client timeout
  joins the running job.
- `extract_clip_audio` — for an agent with its own speech model: a JSON block
  plus a base64 mono 16 kHz 16-bit WAV of the **original source audio** (before
  gain, effects, mix), ≤ 60 s of source per call; the block's window is
  `t_start_us`/`t_end_us` and `src_in_us`/`src_out_us` with `rate {num, den}`,
  so offset `w` maps to `t_start_us + w / rate`. Resolves no backend, uploads nothing, needs
  nothing configured.
- `list_voices` — the selected voiceover provider's facts and voices:
  `{ provider, model, max_chars, format, voices: [{ id, name, labels,
  preview_url }] }`. OpenAI's six voices are
  static; ElevenLabs lists the account's (`GET /v2/voices`). The Voiceover
  dialog reads the same through `list_voices_compute`.
- `synthesize_speech { voice }` — `voice` is an id from `list_voices`, kept as
  given; the provider refuses one it lacks and text over `max_chars`. It takes
  no `speed`: pace is set on the placed layer with `retime_layers`, which keeps
  pitch, on every provider (`eleven_v4` has no speed control). Cached at
  `Cache/voiceover/<hash>.<format>`, keyed by provider, model, voice, format
  and text, and pooled as `Media/Voiceover/voiceover-<hash8>.<format>`
  (needs an open project;
  the same bytes reuse one file and one media item), placed as a voiceover Audio layer in `composition_id` (root by
  default; start: that composition's end; lane: `target_track_id`, else the
  topmost unlocked track whose audio lane is free across the clip, else a new
  "Voiceover" track). One placement or none: a refused placement takes the
  new pool row back out. `cached` means no API call was billed.
- `byo_endpoint` posts multipart WAV to the user's full URL, asks for
  `verbose_json` with word and segment timestamps, retries once as `srt` on
  400/415/422 or a missing `segments` array, and remembers the working format
  per URL for the process. Per-model request timeout 10–3600 s, defaulting to
  the local sidecars' guard (60 s + 10 s per audio second).

Human entries use the same code: main serves `transcribe_clip`,
`detect_pauses` and `describe_clip` to the renderer through
`callClipComputeTool` (`main/mcp/server.ts`), and `apply_subtitles` /
`synthesize_speech` are hybrid channels shared with MCP. `drop_shot_markers`,
`apply_shot_cuts` and `mark_pauses` are renderer-only hybrids because agents
compose them from existing tools; `remove_pauses` has a tool because its
splits, deletes and gap closing must be one recorded edit.

## Video understanding (optional, user-supplied)

The twin of Speech for what is in a shot: a `SceneDescriber` trait with
Qwen3-VL and MiniCPM-V (`llama-mtmd-cli` sidecars) and an OpenAI-compatible
endpoint (a hosted VLM is the same describer with another URL). All get the
same sampled frames with `<t s>` markers.

- `describe_clip` — `{ backend, model, summary?, media_id, mapping?,
  segments: [{ src_start_us, src_end_us, text, tags }] }` for a source window
  (`src_start_us`/`src_end_us`, default the whole item, or the source the
  layer plays), sampled at `fps` everywhere in the window (never sparser
  for longer windows), described in chunks (16 frames locally; 1–64 and up to
  8 concurrent for an endpoint). Over 3600 frames is refused naming the longest
  window that fits. `fps`, `focus` and `language` default to the app's
  settings, injected by main into calls and into both description resources.
  The app's `purpose` `clip` (default) or `shot` keep separate caches (not an
  MCP argument): describing a clip does not mark its shots described, and
  legacy mixed-purpose entries are ignored. `byo_endpoint` uploads frames;
  the two local engines do not.
- Results are cached as runs of finished chunks, resumable after a cancel or
  failure; `refresh` redoes an exact window (ADR 0147). Runs read tidied, and a
  `clip` window longer than one request gets a `summary`
  ([notes](notes/descriptions-vlm-facts.md#long-clips-tidy-and-summary-2026-10-27)).
  The cache key includes backend, model, fps, focus, language and prompt
  version.
- The selected model serves the call; `backend` is a strict override. Neither
  ever substitutes another engine, so a local choice never uploads
  (ADR 0064). Endpoint requests retry 408/429/5xx
  (≤ 3 attempts in 45 s) and are bounded per chunk by the model's request
  timeout (default 300 s + 20 s per frame). Timeout, frames per request and
  concurrency are run tuning, outside the cache key.
- Settings → Video understanding has its own `vlm_endpoint` key; local
  engines are app-managed downloads (ADR 0039).

## Observability

MCP calls flow through the `LogBus` into the status-bar console
([status-log.md](status-log.md)): a `Started` + `Ok/Err` pair per call sharing
one `op_id`, truncated args/result/error in `details`, filterable by category
`Mcp` and source `Agent { client }`.
