# Testing

Where WeftCut's tests live, why they're split the way they are, and how to run
each layer. There is **no single `tests/` directory** — that's deliberate (see
[Why not one directory](#why-not-one-directory)). Tests are grouped by *runner*,
not scattered by neglect.

## Before a PR

`npm run check` (repo root) runs, in order, rustfmt, both addon builds, the Go
gates (gofmt, `go vet`, `go test`), the typecheck, oxlint (`npm run lint`), knip, build-script tests, the MCP
catalog check, the `weftcut` binary's build, unit tests, Clippy and every
Rust test, with the environment each one needs. It runs every step, lists the
failures at the end, and needs a finished `npm run bootstrap`. `npm run check -- --skip-rust` runs the
Go and TypeScript half against the addons already built, so a stale addon fails or passes
it wrongly (see [below](#the-addon-is-rebuilt-by-nothing-but-napibuild)). E2E stays
separate: run the specs your change touches.

## The layers

| Layer | Location | Runner | Command (cwd) |
|---|---|---|---|
| **Unit (TS)** | colocated next to source: `apps/desktop/src/{renderer,main,preload,shared}/**/*.{test,spec}.{ts,tsx}` | Vitest | `npm test` (repo root) · `npm run test:watch` (`apps/desktop`) |
| **Build scripts** | colocated: `apps/desktop/scripts/*.test.mjs` and `apps/desktop/e2e/**/*.test.mjs` (the fixture generator's own suite), plus `apps/desktop/bench/**/*.test.mjs` (the bench checklist and task-file lint) | `node:test` | `npm run test:scripts` (repo root or `apps/desktop`) |
| **Rust** | `native/**` — inline `#[cfg(test)]` + `native/tests/` | cargo | see [Rust](#rust) (repo root) |
| **Go** | `apps/desktop/cli/*_test.go` — the `weftcut` binary's own units (wire framing, SSE, profile and app lookup) | `go test` | `go test ./...` (`apps/desktop/cli`), with `gofmt -l .` and `go vet ./...` |
| **The `weftcut` binary, black box** | `apps/desktop/src/cli/integration.test.ts` (+ `shimHarness.ts`): `weftcut mcp` on real stdio against an app on real Streamable HTTP. `inbox.integration.test.ts`: `weftcut inbox` against the listener the app hosts, matched by this OS's process table | Vitest, part of the unit run | `npm run build:cli`, then `npm test -- src/cli` (`apps/desktop`) |
| **E2E** | `apps/desktop/e2e/electron/*.spec.ts` | Playwright driving the **real Electron app** | `npm run e2e` (repo root or `apps/desktop`) · add `-- --full` for the `@matrix` tier |
| **Mutation / PBT** | mutates `src/main/state/**` (config: `apps/desktop/stryker.config.mjs`) | StrykerJS (Vitest runner) | `npm run pbt:stryker` (`apps/desktop`) |
| **Agent bench** (local, not CI, costs model spend) | `apps/desktop/bench/` (tasks in `bench/tasks/*.json`) | Playwright with its own config, driving the real app (here, or on a Windows host over ssh with `--remote <alias>`) and a headless agent client | `npm run bench -- --task <id\|glob> --model <id>[,<id>]` (`apps/desktop`) |

The `apps/desktop` unit script excludes `**/*.browser.test.ts`; there are none
today — it's a standing guard for a pattern that would need a browser runner.

Stryker does not use `.gitignore` when preparing its sandbox. Its
`ignorePatterns` exclude generated Rust build directories, app bundles, E2E
media and reports, so mutation runs do not copy machine-local caches or race
bundle replacement. Keep unit fixtures, native addons, shipped FFmpeg resources
and `evalWasm.generated.ts` available: the Vitest tests consume them. The
`weftcut` binary sits in the excluded `out/`, so `stryker.config.mjs` names the
built one to the suite by path.

**The black-box cases run a built binary**, `out/cli/weftcut[.exe]`, which
nothing but `npm run build:cli` (and `npm run build`, which calls it) produces.
Without it the file fails by name; after a change under `apps/desktop/cli/`,
rebuild first or the cases judge the old program. `WEFTCUT_CLI_BIN` names another
binary by absolute path. What only a packaged app shows (the RunAsNode fuse, a
config written for the JS shim being refused) is checked on the packaged app
by `scripts/check-packaged-cli.mjs`, in CI's package step on each OS.

**Build-script tests are a separate command on purpose.** `vitest.config.ts`
pins `include` to the three `src/` roots, so `scripts/*.test.mjs` is invisible to
`npm test` — and they are `node:test`, not Vitest, so widening the glob would
not help. They are *not* folded into `npm test` because that script forwards
extra argv (`npm test -- src/foo.test.ts`), and a `&&`-chained second command
would swallow those args. CI runs both as adjacent steps on the Windows leg.
Note the quoted glob in the script: `node --test` expands it internally, so it
behaves the same under `cmd.exe` and `sh` — an unquoted glob or a bare directory
argument does not work.

### Rust

The compiler is pinned in `rust-toolchain.toml` for reproducible releases.
Upgrade it together with the explicit toolchain versions in
`.github/actions/rust-artifacts/action.yml` and `.github/workflows/electron-ci.yml`,
and validate all three platforms' Clippy gates before releasing. A floating
`stable` changed from 1.98.1 to 1.99.0 between v0.2.1 candidate runs and introduced
new `async_trait` macro lint failures without any Rust source change.

The Rust workspace under `apps/desktop/native/` includes the root `weftcut` crate,
`eval`, `conversion`, `color`, `media`, `engine`, `host`, `project`, `decode`, `d3d`, `playback`, `video` and `reaper`. Run from **`apps/desktop`** — both CI and the commands below
resolve `native/Cargo.toml` and `resources/` relative to it, not the repo root.
The `test-noop` feature stubs the `napi_*` / ThreadsafeFunction symbols a
standalone `cargo test` can't link:

```bash
cargo test -p weftcut-eval --manifest-path native/Cargo.toml           # eval crate (pure)
cargo test -p weftcut-color --manifest-path native/Cargo.toml          # color math (pure)
cargo test -p weftcut-playback --manifest-path native/Cargo.toml       # headless session and clock
cargo test -p weftcut-video --manifest-path native/Cargo.toml          # picture plans and source selection
cargo test -p weftcut-project --manifest-path native/Cargo.toml        # desktop project adapter and support refusals
cargo test -p weftcut-media --manifest-path native/Cargo.toml          # FFmpeg decode and seek
cargo test -p weftcut-engine --manifest-path native/Cargo.toml         # frame source seam and output
cargo test -p weftcut-host --manifest-path native/Cargo.toml           # desktop worker and replay example
cargo test -p weftcut-conversion --manifest-path native/Cargo.toml     # offline fitting (pure)
cargo test -p weftcut-reaper --manifest-path native/Cargo.toml         # child reaper
cargo test --manifest-path native/Cargo.toml --lib --bins --features test-noop # root napi crate + conformance analyzer
# media and host tests — need FFMPEG_DIR to build
# and the bundled libav*.so on the loader path at run.
FFMPEG_DIR="$PWD/resources/ffmpeg-lgpl/linux" \
  LD_LIBRARY_PATH="$PWD/resources/ffmpeg-lgpl/linux/lib" \
  cargo test -p weftcut-media --manifest-path native/Cargo.toml
FFMPEG_DIR="$PWD/resources/ffmpeg-lgpl/linux" \
  LD_LIBRARY_PATH="$PWD/resources/ffmpeg-lgpl/linux/lib" \
  cargo test -p weftcut-host --manifest-path native/Cargo.toml
# decode crate — needs FFMPEG_DIR to build
# AND the bundled libav*.so on the loader path at run (its cargo-test binary has
# no RPATH, unlike the .node addon, so LD_LIBRARY_PATH is required — omit it and
# the binary links but fails at startup with `libavcodec.so.62: cannot open …`).
FFMPEG_DIR="$PWD/resources/ffmpeg-lgpl/linux" \
  LD_LIBRARY_PATH="$PWD/resources/ffmpeg-lgpl/linux/lib" \
  cargo test --manifest-path native/decode/Cargo.toml --features test-noop
```

The engine's `tests/serve.rs` drives the live producer through its public
event sender, `Governor`, `Sink` and session-report callbacks. It uses an
in-memory frame source and shares the adapter-dependent ignore rule with the
engine's pixel tests. On a host with a wgpu adapter, run both suites with:

```bash
cargo test -p weftcut-engine --manifest-path native/Cargo.toml -- --include-ignored --test-threads=1
```

Linux CI includes ignored engine and host tests on software Vulkan. The local
`check-plan` intentionally leaves adapter-dependent tests ignored.

(Windows/macOS swap the `ffmpeg-lgpl/<os>` dir + loader var — DLLs already on
`PATH` on Windows, `DYLD_FALLBACK_LIBRARY_PATH` on macOS; see `electron-ci.yml`.
All three systems compile the media, engine and host crates. Windows adds `-- --show-output`.
macOS also appends `-- --test-threads=1`: VideoToolbox sessions are finite.)

Lint gate — CI runs both on every OS with `-D warnings`, and the baseline is
zero, so a new warning is a red build rather than noise:

```bash
cargo fmt --check --all --manifest-path native/Cargo.toml
# Same FFMPEG_DIR / libclang as the decode tests. Clippy never links, so no
# `test-noop`; `--all-targets` lints the tests as well.
cargo clippy --manifest-path native/Cargo.toml --workspace --all-targets -- -D warnings
```

### Headless clock replay

From `apps/desktop`, run
`cargo run --manifest-path native/Cargo.toml -p weftcut-playback --example replay -- clock.json`.
Each run is an uninterrupted 1× interval. Each sample contains monotonic
microseconds, audible composition microseconds and the clock source.

```json
{"num":60,"den":1,"durationUs":1000000,"runs":[[[0,0,"output-timestamp"],[50000,49990,"output-timestamp"],[100000,99995,"output-timestamp"]]]}
```

The virtual producer wakes at frame boundaries and uses observations at
least 100 ms apart for clock correction. The report compares every sample
after the first with its prediction before correction. GPU work has zero
simulated duration. This measures scheduling error only.

### The addon is rebuilt by nothing but `napi:build`

`npm run build:e2e` and the dev server rebuild the TS bundle only; the addon the
app loads (`native/index.*.node`) changes only when `npm run napi:build` runs.
After any change under `native/`, run it before an e2e spec or a dev-app check.
A stale addon is not detected at launch — it fails the first call whose wire
shape changed, refusing to deserialize a project it no longer recognises, and
that failure is reported by whichever feature happened to cross the boundary
first, so it reads as a bug in that feature.

## Hardware run before a release

The hosted Windows and Linux runners have no GPU, so every test that needs one
passes there by skipping (the Rust ones print `skipping: no ... on this host`,
shown in the `rust-test` log); the macOS runner's VideoToolbox tests do run.
Before a release, run the Windows ones on the Windows test PC, which has a GPU.

**Rust.** `WEFTCUT_REQUIRE_HW=1` turns each skip into a failure naming the
missing hardware (`native/d3d/src/test_support.rs`). From `apps/desktop` in Git
Bash, with the LGPL ffmpeg DLLs on `PATH` as in `electron-ci.yml`:

```bash
export WEFTCUT_REQUIRE_HW=1
export FFMPEG_DIR="$(cygpath -m "$PWD")/resources/ffmpeg-lgpl/win"
export LIBCLANG_PATH="C:\\Program Files\\LLVM\\bin"
cargo test -p weftcut-d3d -p weftcut-media --manifest-path native/Cargo.toml
cargo test -p weftcut-engine --manifest-path native/Cargo.toml -- --include-ignored
cargo test -p weftcut-host --manifest-path native/Cargo.toml -- --include-ignored
cargo test --manifest-path native/decode/Cargo.toml --features test-noop
```

**E2E no CI job runs.** About 60 tests start on CI and skip for want of a GPU
or a fixture CI never generates. With the native-decode addon built,
`npm run e2e` turns on `WEFTCUT_DECODE_E2E` by itself (`scripts/run-e2e.mjs`).
`WEFTCUT_REQUIRE_HW_VARIANTS=d3d11va-h264` makes a missing D3D11VA lane fail
rather than skip (`e2e/lib/hardware-evidence.mjs`). On the Windows test PC,
from `apps/desktop`:

```bash
node e2e/scripts/gen-order-fixture.mjs   # needs an ffmpeg with libx265 (PATH or $FFMPEG)
WEFTCUT_REQUIRE_HW_VARIANTS=d3d11va-h264 npm run e2e -- \
  preview-hw-color.spec.ts preview-hw-conformance.spec.ts decode-engine.spec.ts \
  preview-reopen-stress.spec.ts preview-gpu-order.spec.ts \
  motif-bake.spec.ts motif-frame-reader.spec.ts motif-frame-transport.spec.ts
```

The Motif texture tests in the last three files have no such switch: read
their report for skips, which mean Chromium reported no D3D shared images.
Those files' other lanes need other machines: `nvdec` and `vaapi` cells a Linux
GPU host, ProRes in `preview-hw-conformance` an M1 Pro/Max or later Mac, and
the `videotoolbox` cells of `preview-reopen-stress` a Mac with
`WEFTCUT_DECODE_E2E=1`.

## Why not one directory

- **Unit tests are colocated on purpose.** They sit beside the module (short
  relative imports, move/delete together, coverage gaps visible at a glance).
  `apps/desktop/vitest.config.ts` pins `include` to the three `src/` roots.
- **E2E can't run under Vitest.** The specs boot a real Electron app via
  Playwright; `vitest.config.ts` explicitly keeps Vitest from scooping up
  `e2e/**/*.spec.ts` (they fail under it). Different runner, different process
  model.
- **Rust tests belong to their crates** — cargo owns discovery.

So "all tests in one folder" has no clean endpoint here; the boundaries are the
three runners.

## Assert the intent, not a measurement

A test states a property of the product: an order, a cause, an owner, or a bound
the product itself enforces. A number observed on one machine (a duration, a
memory delta, a call or frame count) is not such a property: a test built on one
fails on a slower runner with no defect behind it, and can keep passing after the
behaviour is gone. CI retries hide it as flaky until both attempts fail.

- **Name the property.** The title or assertion message says what must hold. If
  the only way to phrase it is "about N", find the property behind N first.
- **Read order and cause from a record.** Log the events (a hook, an intercepted
  call, content painted into the output) and assert positions in the log. Two
  snapshots taken a fixed time apart race the thing they observe.
- **Ownership is membership.** Assert that the identifier is in the set (a pid in
  the counted tree, a key in the plan), not that a total moved by an expected
  amount: a total carries everything else on the machine.
- **A bound comes from the product.** Compare against the constant, plan or budget
  the code enforces, imported or read at run time. A literal copied from it keeps
  passing after the product's limit changes. A module-private TypeScript constant
  a test needs moves to `src/shared/tuning.ts` and is imported from there by its
  owner and the test (ADR 0189).
- **Wait for a witness.** Wait on something that proves the step was processed
  (an answered request, a state change), then assert. See
  `apps/desktop/e2e/README.md` § Waiting inside a spec, including its two
  exceptions.
- **A timeout is a liveness bound.** It says "this never happened", so make it
  generous; elapsed time is never the assertion. Where a duration is the product's
  contract, derive the bound from the product's constant.
- **Time-dependent logic runs on a fake clock.** Debounces, holds, retries and
  deadlines are unit-tested with injected or fake time; the same test in real time
  measures the runner.
- **A count is exact only when the product fixes it.** Otherwise assert the
  invariant (at least one, never above the pool size, one per input) rather than
  the count a tuning value happened to produce.
- **Performance numbers belong to benchmarks.** A threshold measured on one
  machine gates nothing in the test suite; a bench records it with its machine and
  compares runs.
- **A seam is a product change.** When the property cannot be observed, first try
  an existing boundary from the test side (intercept the IPC call, wrap the native
  function). A new hook, field or exported constant in product code is named in
  the issue or PR and agreed before it is written.
- **Prove the test bites.** Break the behaviour the test names and see it fail on
  the intended assertion before relying on it; say so in the PR. A test that
  cannot fail for its reason only adds run time.

One of these is checked mechanically. `npm run test:scripts` counts, per E2E spec
and unit test, the waits written with a bare duration (`waitForTimeout(500)`,
`setTimeout(resolve, 200)`, `sleep(300)`) against
`apps/desktop/scripts/fixed-waits.json`, and fails when a count differs. After
adding a pacing interval or a quiet window, or removing a wait, regenerate the
table with `node scripts/fixed-waits.mjs --write` (from `apps/desktop`) and commit
it, which puts the new wait in front of the reviewer. A wait named by a constant
is not counted: the constant is where its reason is written.

## Pixel equality

GPU rasterisation of anti-aliased content is not stable: another project or launch
can put an edge pixel of a Motif's text a level away, without any code change. A test
of the frame pipeline (capture, store, read, transfer) therefore compares byte for byte
on content the GPU draws the same way every time: integer-aligned rectangles, no
text, no curves (`RASTER_STABLE_MOTIF` in `motif-bake.spec.ts`). It also checks that
neighbouring frames differ, so equality cannot pass on a static picture. No tolerance:
a tolerance hides the off-by-one a pipeline bug produces. Solid fills alone do not
test colour or alpha handling, so keep translucent rectangles in the fixture.

## Fixtures — two trees, on purpose

Regression fixtures must use synthetic or anonymized content. Do not copy actual
project manuscripts, names, brands, identifiers, paths or timestamps into tests;
preserve the failure pattern with invented examples instead.

- **`apps/desktop/fixtures/`** — small, **committed** inputs for the Vitest unit
  tests. `media/` holds tiny clips (e.g. the `tiny.mp4`/`tiny.mkv` container
  parity pair); `mcp/` holds `rust-catalog-snapshot.json`. See
  `apps/desktop/fixtures/README.md`.
- **`apps/desktop/e2e/fixtures/`** — real-codec media for the conformance
  harness, **generated** by `generate-fixtures.mjs` (needs ffmpeg). The `media/`
  and `decode-bench/` subtrees are gitignored and rebuilt on checkout; point
  elsewhere with `WEFTCUT_TEST_MEDIA`.

Keep them separate: unit fixtures stay tiny and committed, e2e fixtures are
large and generated. Merging them would recouple the two and bloat the repo.

## Isolation between unit tests

`vitest.config.ts` gives every unit test the same starting state, so one test's
leftovers cannot decide another's outcome or pile up on the machine.

### Temp files

Make a scratch directory with `tempDir(prefix)` from
`src/main/testing/tempDir.ts`. It is removed when its test file finishes, pass or
fail, so it works from `beforeAll`, `beforeEach` or a test body; there is no
cleanup to write. Behind it, the run's `globalSetup`
(`src/main/testing/vitestRunTempRoot.ts`) points `TMPDIR`/`TEMP`/`TMP` at a root of
its own and removes it when the run ends. Temp files made by product code under
test, or by a worker that died, go with it, and the next run sweeps a root whose
run was killed. Windows never empties its temp dir, so without this every leak
stays on a long-lived test host. `WEFTCUT_TEST_KEEP_TMP=1` keeps both for
debugging, until a run without the flag sweeps them. Removal is best effort: a
file Windows still holds is left for that sweep rather than failing the run. The
E2E driver's `tmpDir` does the same for specs (`e2e/README.md`).

### Stubs, spies and timers

`restoreMocks`, `unstubEnvs` and `unstubGlobals` are on, and the shared setup
file switches back to real timers after each test. Everything made with
`vi.spyOn`, `vi.stubEnv` or `vi.stubGlobal` is undone before the next test
starts. So set them in the test or its `beforeEach`; one made in `beforeAll` or at
module scope is gone by the first test. A `vi.fn()` keeps its implementation.

## Generated output (gitignored — not clutter to tidy, not committable)

These appear in a working tree but are never tracked; they're rebuilt locally or
in CI: `apps/desktop/bench/results/`, `determinism-artifacts/`, `test-results/`, `playwright-report/`,
`e2e-report/`, `apps/desktop/e2e/fixtures/media/`,
`apps/desktop/e2e/fixtures/decode-bench/`, `reports/`, `.stryker-tmp/`.

## Deeper docs

- `apps/desktop/e2e/README.md` — authoring/running the E2E suite, the isolation
  model, and known flakes.
- `apps/desktop/bench/README.md` — the agent bench (ADR 0046): task format,
  output files, and what the Claude driver can and cannot isolate.
- `docs/conformance.md` — the Rust `media_conformance` analyzer behind the
  export/color/audio gates.
- `docs/decode-bench.md` — the decode-strategy benchmark.
- `docs/playback-perf.md` — the multi-track preview playback benchmark (harness,
  flags, validity rules).
- `docs/performance-settings.md` § Computer test — the experimental Windows
  H.264 4K/60 calibration.
- `docs/platform-codecs.md` — platform capability evidence, hosted-CI limits,
  and where remaining hardware verification is tracked.
