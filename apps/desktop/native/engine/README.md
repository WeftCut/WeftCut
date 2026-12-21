# weftcut-engine

The engine schedules pictures for a scene, asks the host for resources and delivers committed copies to the host. It uses the clock and session from `weftcut-playback` and immutable snapshots from `weftcut-video`. See [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md) for the library boundary.

**This build has no graphics backend.** A valid grant reaches `Refusal::RendererUnavailable`. The [analysis example](examples/analyze.rs) runs through terminal reporting. Pixel access, adapter checks, decoder owners and shared output binding require the renderer.

On Windows the producer requires the high-resolution waitable timer available on Windows 10 version 1803 or later. If the event or timer cannot be created, `create` returns `ConfigError::Wait`. There is no fallback timer.

## A minimal host

1. Build a `Snapshot` from a typed scene. Choose `Timing` and `Policy`. Time values are microseconds. Use a positive playing observation expiry and a positive cut horizon if enabling preparation.
2. Call `create` with the decoder factory. It returns a producer, control endpoint and clock. The factory checks support without opening media. It must honor the named decode path and cooperate with interruption.
3. Use `MemoryGovernor::new(bytes, decoders)` and `Consume::new(copy, publish)` for synchronous analysis. The governor budgets direct textures, aligned readback scratch and one packed output, with a separate decoder count. Budget provider-private memory separately. The copy closure returns an owned value. The publish closure receives it only after playback revalidates the frame. The sink returns the lease automatically.
4. Run `producer.run` once on a thread you choose. You can submit a stage and a paused observation before entering it. For continuous playback, keep the control and observation endpoints on your input thread. The governor, sink and reports run on the producer thread. Use `()` for reports if only the last final report matters.
5. Submit a `Stage` through `control.stage`. Keep the latest intent on `Busy` and resubmit when the pending command settles. Send observations through the returned writer using the engine clock at sampling time. Start epoch and sequence at one. Increase the epoch on seeks or mode changes. A replacement needs its own observation.
6. Park the session to release its resources. Wait for the parked notification if your next action depends on cleanup. Shutdown ends the loop. Dropping the last control endpoint signals host loss. Inspect `LoopExit` for the final attempt, fatal cause and reporting failure.

From the native workspace run `cargo run -p weftcut-engine --example analyze`.

## Asynchronous hosts

A governor can move a reply to another thread. Answer each request once or deny it. A withdrawn answer returns its resources. Capacity is a batch of distinct reservations in demand order. Keep those reservations until retirement. The plan quotes resource maxima before any decoder opens. Add the chosen output count, host storage, optional spare and backend-specific costs to the quote.

Bind independent outputs per generation. Copy must finish all synchronization needed to secure the destination. Borrowed pictures expire when copy returns. A copy may be discarded before publication. Publish transfers a unique release capability to the consumer. Call `release` only after the last reader finishes, including across seeks and retirement. Losing a capability leaves the output unavailable. Keep retired storage alive while consumers still refer to it.

Callbacks must return promptly and must never wait for the producer or a consumer. Device calls and foreign decoders can delay retirement. Check `Cancel` during blocking work. Hosts needing a hard deadline must isolate providers and enforce that deadline themselves.

A failed preflight leaves the current scene usable. After destructive replacement begins, failures retire the affected renderer. Each accepted attempt gets one `ended` callback during the run, including refusals. The report distinguishes playback commits from successful sink publications and records cleanup failures separately.
