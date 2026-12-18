---
status: accepted
---

# The playback engine is a hosted library

Date: 2026-12-18

## Context

Issue #363 asks for playback as a module that produces frames whatever surface
shows them, so that it can serve more than one platform and take over from the
Pixi renderer one feature at a time.

The first native preview was one worker program. It read the desktop project
JSON, opened FFmpeg decoders, read environment variables, ran the frame loop on
a thread it started and spoke a JSON pipe to the Electron main process. Each of
these tied the renderer to this app's shell: export, a test or another shell
could reach it only by speaking that pipe.

The pipe also carries pictures, while
[ADR 0179](0179-frames-cross-processes-on-two-carriers.md) gives frames two
carriers and tells a new producer to bring a driver, not a protocol.

## Decision

- **The engine is a library, and a host is whatever calls it.** The desktop
  worker is one host. What hosts differ in belongs to the host: how frames are
  decoded, which format describes a project, where settings come from, how a
  picture reaches a screen, and which process and thread the engine runs in.
- **The crates depend in one direction**, and
  `scripts/native-layers.test.mjs` holds every edge, because Cargo accepts any
  dependency that compiles.

  | Crate | Depends on | Never reaches |
  |---|---|---|
  | `eval`, `color` | nothing of ours | |
  | `playback` | `eval` | N-API, wgpu, FFmpeg |
  | `video` | `eval`, `color`, `playback` | N-API, FFmpeg, JSON |
  | `engine` | `video`, `color`, `playback` | N-API, FFmpeg, JSON, `media`, `project` |
  | `media` | `color` | N-API, wgpu |
  | `project` | `video` | wgpu, FFmpeg, N-API |
  | `host` | `engine`, `media`, `project` and the crates below them | |

  On Windows `engine`, `media` and `host` also use `d3d` for shared textures.
  No crate depends on `host`. The engine stays clear of FFmpeg so that a host
  can decode with whatever its platform has; `media` stays clear of wgpu so
  that decoding serves callers with no GPU; `video` plans and evaluates a scene
  without a graphics API, which only its `wgpu` feature brings in.
- **Scene boundary: a typed description.** The engine plans a
  `SceneDescription`: compositions, layers, animation and media with typed
  colour. Only `project` reads the desktop project format and its
  `schema_version`. It fills what a file leaves out and refuses what the engine
  cannot draw, so the engine holds no defaults and parses no names
  ([ADR 0198](0198-the-playback-engine-carries-declared-colour-through-one-transform-chain.md)).
  Another format is another adapter.
- **Frame boundary: `FrameSource`.** The host opens one source per decoder the
  engine admits and declares the layout and colour of its frames. The engine
  asks for the frame at a source time, then uploads and converts it. A frame
  is CPU planes or a texture the platform can share.
- **Loop boundary: events in, three traits out.** `serve::new` returns an event
  sender, the clock and the loop. The host sends typed events (a clock
  observation, a released picture, park, a staged description, a grant, a
  fault) and implements `Governor` (the engine states what a session needs and
  asks before it takes more decoders), `Sink` (each finished picture, which
  carries its own size, pixel format and colour) and `SessionReports`
  (unsupported, ready, parked). Seek cancellation, decoder admission and frame
  pacing are in the loop, so every host plays the same way.
- **Clock boundary: the engine's clock is the only time base in the loop.** A
  host reads that clock when its transport observation arrives and sends the
  two together. The engine never compares against a clock it did not define.
- **The engine starts no thread and reads no environment.** The host runs the
  loop on a thread it chooses and passes configuration as arguments. A loop
  that owned its thread would force `Send + 'static` on every host object and
  need a way to wake calls blocked in the host.
- **The Viewer pipe is the desktop host's private transport.** It lives in
  `weftcut-host` with one client, `src/main/playback/resident.ts`, and exists
  only in unpackaged builds. It is not an engine interface and not a third
  carrier: no other producer or consumer adopts it, and it takes no new
  purpose. ADR 0179 stays the rule for frames that cross processes in the
  shipped app.

Not decided here:

- **Where the engine runs in Electron**: inside main through N-API, or in its
  own process. A separate process cannot hand over a texture on macOS or Linux
  by the means Electron offers, so trials there come first.
- **Target present time and a look-ahead queue.** They need a sink that can
  schedule presentation and a measured drop rate to compare against.
- **Composition and output size per request.** Until Group preview and
  down-sampled preview need them, the staged description's root and size are
  the request.

## Rejected

- **A renderer library with the loop left in each host.** The loop is where
  playback behaviour lives; a second host would copy it and drift.
- **Colour as names across the scene boundary.** Each frame source parsed them
  again, and an unknown name surfaced when a decoder opened instead of when
  the project was staged.

## Consequences

- A second host (export, preview inside main, another shell) builds a
  `SceneDescription`, writes a `FrameSource`, a `Governor` and a `Sink`, and
  never speaks the pipe.
- A new layer kind is added in three places: the description, the adapter and
  the planner.
- A new edge between these crates fails CI until the rule changes with this
  ADR.
- Nothing shipped changes: the native Viewer stays an opt-in of unpackaged
  builds.
