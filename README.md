<p align="center">
  <img src="apps/desktop/src/renderer/public/icons/icon.svg" alt="WeftCut" width="112" height="112" />
</p>

<h1 align="center">WeftCut</h1>

<p align="center">
  <strong>The video editor your AI agent can drive, while you watch.</strong><br/>
  Connect Claude, Codex, Cursor or any MCP client. Its edits land on your timeline<br/>
  as the video plays, and you decide what stays.
</p>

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

<p align="center"><em>Playback never stops. Over MCP, the title is restyled, the B-roll trimmed, a music bed removed,<br/>
a closing title added and two Tacks pinned. Yellow is changed, green is new, red is gone.</em></p>

## Get started in three steps

1. **Install WeftCut.** On macOS: `brew install --cask weftcut`. On Windows, Linux or macOS without Homebrew, grab the installer from the [latest release](https://github.com/WeftCut/WeftCut/releases/latest).
2. **Connect your agent.** Open **Settings → Agent**, click **Copy setup prompt** and paste it into your agent's chat. It sets up the connection itself.
3. **Ask for an edit.** Watch it happen on the timeline, then keep it or roll it back.

WeftCut bundles no AI model. The agent you already use is the brain; WeftCut gives it the editor's hands: every tool you have, from trim and keyframe to captions, mixing and export.

## Your agent edits. You stay the editor.

### It works on the project you are watching

No export-and-reimport, no hidden copy. The agent edits the timeline in front of you, every change shows up while the video plays, and each step lands in your undo history. A longer session starts from a checkpoint you can restore in one click.

### Review its work like a pull request

![The Changes tab listing clips the agent added, removed and modified, with Approve all and Revert all](docs/assets/agent-changes.webp)

**Agent view** puts the preview next to everything the agent did. **Changes** lists each clip it added, removed or modified, with before and after. Play the changed spots, then **Approve all** to keep the result or **Revert all** to undo it in one step.

### Talk it through on the timeline

![A Tack thread: the agent asks whether to hold the sunrise longer, the user answers, and the agent replies](docs/assets/agent-tacks.webp)

**Tacks** pin a note, question or issue to a stretch of time. The agent leaves them where it wants your call; you play the passage and reply. Spot something yourself? Press **N** and drag across the timeline to leave your own. Tacks follow the content they cover and flag themselves as outdated when it changes.

> **Try:** *"Find the pauses in this interview and leave Tacks on the ones worth cutting. Let me review them before you edit."*

### Motifs: graphics your agent writes

![A lower-third Motif on the timeline, with its Title, Subtitle, Accent and Align controls in the inspector](docs/assets/motif.webp)

A **Motif** is an animated overlay written as a small web page: a lower third, a countdown, a title card, anything HTML, CSS, SVG or WebGL can draw. Coding agents are good at writing web pages, so yours can make a new one for the shot in front of it instead of picking from a catalog. Its controls show up in the inspector for you to tweak, and it renders frame for frame the same in preview and export.

Built in: Lower Third, Countdown, Text FX, and the Clipping set (Headline, Stamp, Paper, Sticker).

## A complete editor, with or without an agent

![The WeftCut editor: media pool, preview with a lower third and caption, inspector, and a five-track timeline](docs/assets/editor.webp)

<table>
  <tr>
    <td width="50%"><img src="docs/assets/curves.webp" alt="An opacity keyframe curve under a B-roll clip" /><br/><b>Keyframes and curves.</b> Animate any parameter with bézier easing, a curve editor and motion paths.</td>
    <td width="50%"><img src="docs/assets/captions.webp" alt="The caption panel with three cues and the style toolbar" /><br/><b>Captions.</b> Transcribe on your machine (whisper.cpp, FunASR) or with a cloud provider, or import SRT, VTT and ASS.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/mixer.webp" alt="The Role Mixer metering dialogue, music and SFX during playback" /><br/><b>Audio by role.</b> Mix dialogue, music, SFX and voiceover with live meters, crossfades and one-step pause removal.</td>
    <td width="50%"><img src="docs/assets/search.webp" alt="The Ctrl+K palette finding media, clips and captions for 'ridge'" /><br/><b>Find anything.</b> One <code>Ctrl+K</code> palette over commands, media, clips, captions and markers.</td>
  </tr>
</table>

Also in the box:

- **Timeline**: A/B-roll rows with filmstrips and waveforms, frame-accurate trims, ripple delete, linked audio and video, groups and nested compositions.
- **Footage understanding**: shot-change detection and plain-language descriptions of what a clip shows, so an agent can cut on content.
- **Titles, effects and transitions**: styled text, effect stacks with chroma key, and transitions between clips.
- **Export**: H.264, HEVC, AV1 and ProRes, up to 10-bit, on hardware or software encoders.
- **Portable projects**: a project is one folder. Pack it into a single `.wcpk` file, media and fonts included, and open it on another machine.

## Things to ask your agent

- *"Cut the dead air out of this interview, but leave a breath after each sentence."*
- *"Transcribe the A roll and put the captions on the timeline."*
- *"Split the B-roll at every shot change and tell me what's in each shot."*
- *"Make a lower third for the guest's name in our brand blue."*
- *"Bring the music down 6 dB and crossfade between the scenes."*
- *"Export a 1080p H.264 for YouTube."*

## FAQ

**Is it free?** Yes. WeftCut is open source under the MIT license. FFmpeg ships under its own LGPL/GPL terms.

**Which agents can connect?** Any MCP client: Claude Desktop, Claude Code, Codex, Cursor, or your own.

**Where does the AI run?** In your agent. WeftCut bundles no model weights. Speech and vision features use local engines you choose to download, or cloud providers you configure.

**Which systems does it run on?** Windows 10 or 11 (x64), macOS 13 or newer on Apple silicon, and x86_64 Linux with glibc 2.28 or newer (Ubuntu 22.04 and later).

> [!NOTE]
> WeftCut is under active development, so features and UI may change before v1.0.0.

## For developers

- **[Build from source](docs/setup.md)**: Node 24, Rust and Go, then `npm install`, `npm run bootstrap`, `npm run dev`.
- **[Architecture](docs/architecture.md)**: the system map and the tech stack.
- **[MCP server and agent UX](docs/mcp.md)**: the tools, resources and multi-agent rules.
- **[Motif authoring](docs/motif-authoring.md)**: write your own Motif. **[Motifs](docs/motifs.md)** covers how they render.
- **[Contributing](CONTRIBUTING.md)**: read this before opening an issue or pull request.

<details>
<summary>All documentation</summary>

- **[Data model](docs/data-model.md)**: project state schema, history, persistence, validation.
- **[Render](docs/render.md)**: PixiJS + WebCodecs renderer architecture.
- **[Preview](docs/preview.md)**: interactive preview surface and transport.
- **[Export](docs/export.md)**: export pipeline, settings and range, audio, finalization, export jobs and presets.
- **[Captions](docs/captions.md)** · **[Audio](docs/audio.md)**: caption ingestion and the audio engine.
- **[Conformance](docs/conformance.md)**: E2E gates that export real media and check frame alignment, audio sync and colour.
- **[Features](docs/features.md)**: the concrete behavior of each editor capability.
- **[Status / log system](docs/status-log.md)**: the bottom-of-editor log bus.
- **[Licensing](docs/licensing.md)**: MIT app plus the two FFmpeg lanes and their build-time compliance gates.
- **[Design decisions](docs/adr/)**: the architecture decision records.
- **[v1 target](https://github.com/WeftCut/WeftCut/issues/11)**: release scope and open work.

</details>

## Community

Join the [Discord](https://discord.gg/SjsFCpzDe) to share feedback, ideas and questions. Bugs and feature requests go to [GitHub Issues](https://github.com/WeftCut/WeftCut/issues) so they can be tracked.

## Maintainer

WeftCut is built and maintained by [UncleChair](https://github.com/UncleChair). I wanted an editor an agent could actually drive, with a timeline I could keep watching while it did, so the MCP side is the part I use every day, not a demo on the side. It lives under the [WeftCut](https://github.com/WeftCut) organization for a stable home, but it is a one-person project: every issue and pull request reaches me.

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

WeftCut is licensed under the [MIT License](LICENSE). Packaged installers bundle FFmpeg under its own licenses (LGPL shared libraries for decoding, GPL command-line tools run as a separate process); see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [docs/licensing.md](docs/licensing.md).
