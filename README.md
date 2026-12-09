<p align="center">
  <img src="apps/desktop/src/renderer/public/icons/icon.svg" alt="WeftCut" width="112" height="112" />
</p>

<h1 align="center">WeftCut</h1>

<p align="center">
  <strong>The video editor your AI agent can drive like you do. Free and open-source.</strong><br/>
  Connect Claude, Codex, Cursor or any MCP client, and every edit lands on your timeline during playback. Code renders as video, so your agent can write editable motion graphics.
</p>

> [!NOTE]
> WeftCut is still under active development, so some features and UI/UX may change before v1.0.0. Join us to improve the project: start with the [contributing guide](CONTRIBUTING.md).

<p align="center">
  <a href="https://github.com/WeftCut/WeftCut/releases/latest"><img alt="Download the latest release" src="https://img.shields.io/github/v/release/WeftCut/WeftCut?style=flat-square&label=Download&labelColor=475569&color=6696E6&logo=github&logoColor=white" /></a>
  <img alt="Runs on Windows, macOS and Linux" src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-5B7196?style=flat-square&labelColor=475569" />
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/WeftCut/WeftCut?style=flat-square&label=License&labelColor=475569&color=5B7196" /></a>
  <a href="https://discord.gg/SjsFCpzDe"><img alt="Join the WeftCut Discord community" src="https://img.shields.io/badge/Discord-Join%20the%20community-5865F2?style=flat-square&labelColor=475569&logo=discord&logoColor=white" /></a>
  <a href="https://glama.ai/mcp/servers/WeftCut/WeftCut"><img alt="Glama MCP server score" src="https://glama.ai/mcp/servers/WeftCut/WeftCut/badges/score.svg" /></a>
</p>

<p align="center">
  <a href="https://www.producthunt.com/products/weftcut?embed=true&amp;utm_source=badge-featured&amp;utm_medium=badge&amp;utm_campaign=badge-weftcut" target="_blank" rel="noopener noreferrer"><img alt="WeftCut - The open-source video editor your AI agent can drive | Product Hunt" width="250" height="54" src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1266067&amp;theme=neutral&amp;t=1791466936489" /></a>
</p>

![Edits from an MCP client landing on the WeftCut timeline during playback](docs/assets/agent-live.gif)

<p align="center"><em>Every edit is auditable. Over MCP, the title is restyled, the B roll trimmed, a music bed removed,<br/>
a closing title added and two Tacks pinned. Yellow is changed, green is new, red is gone.</em></p>

Most editors bolt AI on as a generate button or a sidebar. WeftCut hands your agent the editor itself: a local MCP server exposes every editing tool, from trimming and keyframes to captions, mixing and export. No AI model is bundled — use the agent you already have, and edit anything by hand.

## Quick start

1. **Install.** On macOS: `brew install --cask weftcut`. On Windows, Linux or macOS without Homebrew, grab the installer from the [latest release](https://github.com/WeftCut/WeftCut/releases/latest).
2. **Connect.** Open **Settings → Agent**, click **Copy setup prompt** and paste it into your agent's chat. It sets up the connection itself.
3. **Ask and enjoy.** Request an edit, watch it land on the timeline, then keep it or roll it back.

Release builds run on Windows 10 or 11 (x64), macOS 13 or newer on Apple silicon, and x86_64 Linux with glibc 2.28 or newer. If your system isn't listed, build from source.

## Ask your agent

- *"Cut the dead air out of this interview, but leave a breath after each sentence."*
- *"Make a lower third for the guest's name in our brand blue."*
- *"Bring the music down 6 dB and crossfade between the scenes."*
- *"Export a 1080p H.264 for YouTube."*

## Agent editing

Your agent works directly on the open project: no file round-trips, no separate background copy. Every edit lands in your undo history, and an agent work session starts with a checkpoint you can restore in one click.

### Timeline diff

![The Changes tab listing clips the agent added, removed and modified, with Approve all and Revert all](docs/assets/agent-changes.webp)

**Agent view** focuses on what changed and how the result looks. **Changes** lists every added, removed or modified clip with before-and-after details. **Timeline** marks every affected time range as a **diff**. Choose and play the changed spots to review each change, then **Approve all** or **Revert all** in one click.

### Tacks

![A Tack thread: the agent asks whether to hold the sunrise longer, the user answers, and the agent replies](docs/assets/agent-tacks.webp)

**Tacks** pin a note, question or issue to a stretch of time. The agent leaves them where it wants your call; you check and reply with what it should do. Spot something yourself? Press **N** and drag across the timeline to leave your own Tack. Tacks follow the content they cover and flag themselves as outdated when it changes.

> **Try:** *"Find the pauses in this interview and leave Tacks on the ones worth cutting. Let me review them before you edit."*

## Code as motion

![A lower-third Motif on the timeline, with its Title, Subtitle, Accent and Align controls in the inspector](docs/assets/motif.webp)

A **Motif** is an animated overlay written in code: a lower third, a countdown, or even a 3D model, anything HTML, CSS, SVG or WebGL can draw. Coding agents can already write code; with WeftCut, they can now write motion graphics instead of picking from a catalog, and you can still adjust the details yourself.

WeftCut drives each Motif frame by frame, so the same frame always produces the same pixels, whether you scrub, preview or export.

Built in: Lower Third, Countdown, Text FX, and the Clipping set (Headline, Stamp, Paper, Sticker). Write your own with the [authoring guide](docs/motif-authoring.md).

## A/B Roll view

![The default A/B Roll view: Captions, B roll and A roll rows, with the Playhead panel listing the five clips playing at 5 seconds](docs/assets/ab-roll.webp)

<p align="center"><em>The default A/B Roll view, with the Playhead panel listing every clip playing at the current frame.</em></p>

WeftCut opens in **A/B Roll view**, organized the way stories are cut: an **A roll** for your main footage, a **B roll** for cutaways (each with its linked audio), and a captions row. Titles, Motifs and music stay out of the way while they keep playing: the **Playhead panel** lists everything around the playhead, and you can reorder clips inside it to change what sits on top.

> Switch to **View → All Tracks** for the full multi-track timeline if you prefer a traditional layout.

## Full editor

![The WeftCut editor in All Tracks view: media pool, preview with a lower third and caption, inspector, and a five-track timeline](docs/assets/editor.webp)

<p align="center"><em>The same project in All Tracks view: captions, titles, music, B roll and A roll each on their own track.</em></p>

<table>
  <tr>
    <td width="50%"><img src="docs/assets/curves.webp" alt="An opacity keyframe curve under a B roll clip" /><br/><b>Keyframes and curves.</b> Animate any parameter with bézier easing, a curve editor and motion paths.</td>
    <td width="50%"><img src="docs/assets/captions.webp" alt="The caption panel with three cues and the style toolbar" /><br/><b>Captions.</b> Transcribe on your machine (whisper.cpp, FunASR) or with a cloud provider, or import SRT, VTT and ASS.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/mixer.webp" alt="The Role Mixer metering dialogue, music and SFX during playback" /><br/><b>Audio by role.</b> Mix dialogue, music, SFX and voiceover with live meters, crossfades and one-step pause removal.</td>
    <td width="50%"><img src="docs/assets/search.webp" alt="The Ctrl+K palette finding media, clips and captions for 'ridge'" /><br/><b>Find anything.</b> One <code>Ctrl+K</code> palette over commands, media, clips, captions and markers.</td>
  </tr>
</table>

- **Timeline**: filmstrips and waveforms, frame-accurate trims, ripple delete, linked audio and video, groups and nested compositions.
- **Footage understanding**: shot-change detection and plain-language descriptions of what a clip shows, so an agent can cut on content.
- **Titles, effects and transitions**: styled text, effect stacks with chroma key, and transitions between clips.
- **Export**: H.264, HEVC, AV1 and ProRes, up to 10-bit, on hardware or software encoders.
- **Portable projects**: a project is one folder. Pack it into a single `.wcpk` file, media and fonts included, and open it on another machine.

## Tech stack

| Layer               | Stack                                                        |
| ------------------- | ------------------------------------------------------------ |
| **Shell**           | Electron 44 · TypeScript 7 · electron-vite · Vite 8 · Node 24 |
| **UI**              | React 19 · Zustand · Immer · Tailwind CSS v4 · Base UI · shadcn/ui · Dockview · lucide · i18next (`en-US` / `zh-CN`) · fuzzysort |
| **Preview**         | PixiJS v8 · WebGPU / WebGL · WebCodecs `VideoDecoder` pool · mediabunny · own YUV→RGB shaders · Web Audio clock |
| **Export**          | Worker + `OffscreenCanvas` · GPU YUV pack pass · PBO readback · rawvideo over IPC · native ffmpeg sink · WebCodecs encoder (pin) · stream-copy mux |
| **Native core**     | Rust · napi-rs 3 · Tokio · imbl · serde · schemars · blake3 · reqwest · ffmpeg-sidecar |
| **Native decode**   | `@weftcut/native-decode` · ffmpeg-next · software + GPU lanes · `sharedTexture` (Windows) |
| **Shared math**     | `weftcut-eval` crate · native + wasm32 · snap · keyframe eval · envelope · role gate |
| **ffmpeg**          | GPL CLI sidecar (jobs, encode, mux) · LGPL shared libs (in-process decode) |
| **Agent surface**   | MCP · streamable HTTP on localhost · stdio through the `weftcut` binary (Go, standard library only) · `@modelcontextprotocol/sdk` · bearer token · TS + Rust tool catalog |
| **Motifs**          | Offscreen BrowserWindow · Chrome DevTools Protocol · `motif:` scheme · CSP `default-src 'none'` |
| **Speech & vision** | Cloud providers over reqwest · whisper.cpp · FunASR · on-demand model download |
| **Tests & CI**      | Vitest · cargo test · go test · Playwright · `node --test` · Stryker · GitHub Actions (Windows / macOS / Linux) |

Design decisions: [ADRs](docs/adr/).

## Build from source

Prerequisites: **Node 24+**, **Rust** (version pinned by `rust-toolchain.toml`, installed via `rustup`), **Go** (version named by `apps/desktop/cli/go.mod`), and your platform's C/C++ build tools and libclang — per-OS commands in [docs/setup.md](docs/setup.md).

```sh
npm install       # JS dependencies
npm run bootstrap # one-time: fetch ffmpeg + build the Rust addons
npm run dev       # start the editor
```

Also useful: `npm run typecheck`, `npm test`, `npm run e2e`, `npm run build`, `npm run package` (installers).

## Documentation

Start with **[architecture](docs/architecture.md)** for the system map, or **[MCP server & agent UX](docs/mcp.md)** for the tool surface, resources and multi-agent behavior. **[Motifs](docs/motifs.md)** and **[motif authoring](docs/motif-authoring.md)** cover the overlay engine and its contract.

<details>
<summary>Everything else</summary>

- **[Data model](docs/data-model.md)** — project state schema, history, persistence, validation.
- **[Render](docs/render.md)** — PixiJS + WebCodecs renderer architecture.
- **[Preview](docs/preview.md)** — interactive preview surface and transport.
- **[Export](docs/export.md)** — export pipeline, settings and range, audio, finalization, export jobs and presets.
- **[Captions](docs/captions.md)** · **[Audio](docs/audio.md)** — caption ingestion and the audio engine.
- **[Conformance](docs/conformance.md)** — E2E gates that export real media and check frame alignment, audio sync and colour.
- **[Features](docs/features.md)** — the concrete behavior of each editor capability: selection, links, groups, ripple delete, markers, shot review, pauses, search, gizmo, crop.
- **[Status / log system](docs/status-log.md)** — the bottom-of-editor log bus.
- **[Setup](docs/setup.md)** — per-OS toolchain prerequisites and first-run flow.
- **[Licensing](docs/licensing.md)** — MIT app plus the two FFmpeg lanes and their build-time compliance gates.
- **[v1 target](https://github.com/WeftCut/WeftCut/issues/11)** — release scope and open work, tracked as an issue: `docs/` describes what exists today.

</details>

## Community

Join the [WeftCut Discord community](https://discord.gg/SjsFCpzDe) to share feedback, discuss feature ideas, and get help. Please use [GitHub Issues](https://github.com/WeftCut/WeftCut/issues) for bug reports and feature requests so they can be tracked. Before opening a pull request, read the [contributing guide](CONTRIBUTING.md).

## Maintainer

WeftCut is built and maintained by [UncleChair](https://github.com/UncleChair).

> It exists to speed up my own video work. I wanted an editor an agent could actually drive, and a reliable human review process — so the MCP surface is the part I use daily, not a demo bolted onto the side. Motifs came from the other half of that: the overlays I wanted were easier to *write* than to find, and an agent that can write a web page can write one for the shot in front of it.
>
> The project sits under the [WeftCut](https://github.com/WeftCut) organization so the name, domain and releases have a stable home; issues and pull requests all reach me.

## Star History

<p align="center">
  <a href="https://www.star-history.com/?repos=WeftCut%2FWeftCut&amp;type=date&amp;legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=WeftCut/WeftCut&amp;type=date&amp;theme=dark&amp;legend=top-left" />
      <img alt="WeftCut GitHub Star History Chart" src="https://api.star-history.com/chart?repos=WeftCut/WeftCut&amp;type=date&amp;legend=top-left" />
    </picture>
  </a>
</p>

## License

WeftCut is licensed under the [MIT License](LICENSE). Packaged installers bundle FFmpeg binaries under their own licenses (LGPL shared libraries for in-process decode, GPL command-line tools run as a separate process) — see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [docs/licensing.md](docs/licensing.md) for the full model.

The MIT license covers the code, not the WeftCut name or logo — see [TRADEMARKS.md](TRADEMARKS.md).
