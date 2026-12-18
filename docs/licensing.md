# Licensing

WeftCut's own code — TypeScript, Rust, shaders, docs — is **MIT** (root
[`LICENSE`](../LICENSE)). Packaged installers additionally bundle third-party
binaries with their own licenses; [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md)
enumerates them. This doc explains why the MIT license holds next to GPL/LGPL
FFmpeg components and which build gates enforce it.

## Two FFmpeg lanes, two license boundaries

| Lane | What ships | License | Boundary that protects MIT |
|---|---|---|---|
| In-process decode | Shared libraries (`libav*`) dynamically linked by `@weftcut/native-decode` | LGPL 2.1+ | The libraries are an **LGPL-only build** — decode needs no GPL component |
| Encode/transcode sidecar | Stock `ffmpeg`/`ffprobe` CLI binaries | GPL v3 | **Process boundary** — subprocess + pipes is mere aggregation; GPL does not propagate across it |

Two rules keep the boundaries honest:

- **The addon split is NOT a license boundary.** A dynamically loaded,
  function-calling addon forms a combined work with its host (FSF plugin
  doctrine). `@weftcut/native-decode` may only ever link LGPL-clean builds;
  moving GPL code in-process would contaminate the app regardless of which
  addon carries it.
- **`@weftcut/core` never links libav.** The only crate that links
  `ffmpeg-next` is `weftcut-media`, reached by the decode component and the
  playback engine; everything else talks to FFmpeg over the sidecar's CLI/stdio.

## LGPL lane (in-process decode)

Distribution runtime staged by `apps/desktop/scripts/fetch-ffmpeg-lgpl.mjs`:
BtbN `-lgpl-shared` builds on Windows/Linux; macOS builds from the pinned,
SHA-256-verified FFmpeg source tarball (no LGPL-shared mac prebuilt exists).

LGPL §6 obligations and how they're met:

- **Dynamic linking, separate files** — the DLLs/`.so`/`.dylib` ship as
  discrete, user-replaceable files beside the addon (PATH prepend on Windows,
  `$ORIGIN` RUNPATH on Linux, `@loader_path` on macOS).
- **License text** — `resources/native-decode/LICENSE.txt` in the package
  (FFmpeg's `COPYING.LGPLv2.1`).
- **Exact source pointer** — `resources/native-decode/manifest.json` records
  asset, URL, SHA-256, and the full `configuration:` banner.

`assertLgplBanner()` (rejects `--enable-gpl` / `--enable-nonfree`, requires
`--enable-shared`) gates at three points: fetch, addon build
(`napi-build-decode.mjs`), and pack (`after-pack-licensing.mjs`).

Linux additionally bundles libva (MIT) for VA-API copy-back; its notice ships
as `resources/native-decode/LIBVA-LICENSE.txt` and the pack gate asserts it.

## GPL lane (encode/transcode sidecar)

Binaries staged by `apps/desktop/scripts/fetch-ffmpeg.mjs` (gyan.dev on
Windows, BtbN GPL on Linux, martin-riedl.de on macOS) and only ever executed
as subprocesses. The GPL covers **those binaries**, not WeftCut — but
*distributing* them owes GPLv3 compliance for the binaries themselves:

- **License text** — `resources/ffmpeg/LICENSE.txt` in the package (from the
  repo-tracked `apps/desktop/resources/licenses/GPL-3.0.txt`).
- **Provenance** — `resources/ffmpeg/manifest.json` records the version
  string, full `configuration:` banner, and download URL, captured from the
  actual fetched binary.
- **Corresponding source** — `resources/ffmpeg/SOURCE-OFFER.txt` points at
  the exact upstream FFmpeg source and the builder's build scripts, plus a
  fallback offer via the project issue tracker.

`assertSidecarBanner()` rejects `--enable-nonfree` — nonfree builds (e.g.
with fdk-aac compiled in) are non-redistributable under **any** license and
must never ship. GPL flags are expected here: x264/x265 power the proxy and
export lanes.

## The `weftcut` binary

`resources/cli/weftcut[.exe]` is WeftCut's own Go code (MIT) linked statically
with the Go runtime and standard library, which are BSD 3-Clause: permissive,
with one obligation for a binary distribution, the licence text. It ships as
`resources/cli/GO-LICENSE.txt` from the repo-tracked
`apps/desktop/resources/licenses/Go-BSD-3-Clause.txt`. The module takes no
third-party dependency (`go.mod` has no `require`), so there is no further
notice to carry; adding one adds its licence here and in
`THIRD-PARTY-NOTICES.md`.

## Pack-time enforcement

`apps/desktop/scripts/after-pack-licensing.mjs` (run from the `afterPack` hook
`after-pack.mjs`) re-reads both packaged manifests and re-asserts both banners
plus every compliance file inside the built distributable, so a swapped
runtime or a staging regression fails the build instead of shipping.
`after-pack-cli.mjs`, from the same hook, refuses a package without the
`weftcut` binary or without the Go licence beside it.

## Supply-chain rules

- Gyan publishes **no LGPL builds** — a dev machine's `Gyan.FFmpeg.Shared`
  (`full_build-shared`) is GPL, dev-only, and must never be the distribution
  decode runtime.
- Any new binary source must pass the banner gates; prefer version-pinned
  URLs with SHA-256 over rolling "latest" endpoints. App-managed content
  downloads (models) follow the same rule and record license provenance.
- **ML background removal is license-blocked, not merely unbuilt.** RVM is
  GPL-3.0 and `@imgly/background-removal` is AGPL/commercial — both
  incompatible with this MIT distribution, and neither can hide behind the
  sidecar's process boundary, because the model would run in-process. A
  license-clean model is a prerequisite for the feature, not a detail of it.
- **No shader code may be ported from OBS or Natron** (both GPL). Keyer and
  filter math comes from public literature only. The renderer has no process
  boundary at all, so a single ported GLSL snippet contaminates the app.
