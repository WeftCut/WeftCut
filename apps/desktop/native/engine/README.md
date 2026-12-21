# weftcut-engine

The engine schedules pictures for a scene, asks the host for resources and delivers committed copies to the host. It uses the clock and session from `weftcut-playback` and immutable snapshots from `weftcut-video`. See [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md) for the library boundary.

The [analysis example](examples/analyze.rs) supplies a synthetic NV12 clip, requests successive paused frames and prints a checksum of the rendered pixels. It works with a software Vulkan adapter. Use `AdapterPolicy::RequireHardware` to reject software devices. Producers share one process-wide wgpu instance. Each producer initializes its own graphics device on the producing thread during its first supported plan. The device, queue and compatible pipelines survive park and replacement. Scene textures and decoder cursors are released on retirement.

On Windows the producer requires the high-resolution waitable timer available on Windows 10 version 1803 or later. If the event or timer cannot be created, `create` returns `ConfigError::Wait`. There is no fallback timer.

## A minimal host

1. Build a `Snapshot` from a typed scene. Choose `Timing` and `Policy`. Time values are microseconds. Use a positive playing observation expiry and a positive cut horizon if enabling preparation.
2. Call `create` with the decoder factory. It returns a producer, control endpoint and clock. The factory checks support without opening media. It must honor the named decode path and cooperate with interruption.
3. Use `MemoryGovernor::new(bytes, decoders)` and `Consume::new(copy, publish)` for synchronous analysis. The governor budgets direct textures, aligned readback scratch and one packed output, with a separate decoder count. Budget provider-private memory separately. The copy closure returns an owned value. The publish closure receives it only after playback revalidates the frame. The sink returns the lease automatically.
4. Run `producer.run` once on a thread you choose. You can submit a stage and a paused observation before entering it. For continuous playback, keep the control and observation endpoints on your input thread. The governor, sink and reports run on the producer thread. Use `()` for reports if only the last final report matters.
5. Submit a `Stage` through `control.stage`. Keep the latest intent on `Busy` and resubmit when the pending command settles. Send observations through the returned writer using the engine clock at sampling time. Start epoch and sequence at one. Increase the epoch on seeks or mode changes. A replacement needs its own observation.
6. Park the session to release its resources. Wait for the parked notification if your next action depends on cleanup. Shutdown ends the loop. Dropping the last control endpoint signals host loss. Inspect `LoopExit` for the final attempt, fatal cause and reporting failure.

From the native workspace run `cargo run -p weftcut-engine --example analyze`.

## Sources and pictures

Declare each source's exact input in `supports`. The engine opens and drops each cursor on the same decoder thread, which can also serve other cursors. Supply tightly packed NV12 or little-endian I420p10 and keep the descriptor stable. Select at or before the requested time. Reuse a content ID only for the same materialized picture. Record seeks, vetoes and decoded frames in the per-call `DecodeWork`, including on interruption or error. Leave unknown quantities at zero. Decode-ahead and preparation settings are accepted but have no effect.

An inactive slot keeps its decoder and credit until the scene ends, unless a later clip reuses the slot. Rebinding closes the old cursor before opening its replacement. Inactive slots still count against `Grant::max_active_decoders`. If a new foreground batch would exceed that limit, the engine counts a capacity request and a denial without calling `Governor::capacity`. The scene ends with `AdmissionDenied(Denial::Sessions)`. If the governor itself denies a batch, its denial reason is preserved. The engine does not retry the batch. Reclaiming inactive slots is deferred to job 3B. The governor receives `retired` for held credits after the owners have joined.

Choose `OutputFormat::Working` for premultiplied working-space RGBA half floats and call `Picture::read_working`. Choose `OutputFormat::Rgba8` for premultiplied RGBA bytes and call `Picture::read_rgba`. These methods return independent vectors. To reuse storage across pictures, pass a mutable vector to `Picture::read_working_into` (half-float bits in `Vec<u16>`) or `Picture::read_rgba_into` (`Vec<u8>`). Each method replaces the contents and grows the vector only when needed. The engine reuses an aligned staging buffer for the lifetime of the target. To keep a picture on the device, allocate a texture with `Target::allocate` at bind time and use `Picture::copy_to` in the copy callback.

On Windows, shared transport uses keyed RGBA8 surfaces on the producer's DX12 adapter. Supply an owned NT handle and its adapter LUID. For shared output bind each destination using `SharedOutput::bind`, call `write` during copy, and drop the bindings in `unbind`. The shared input is already eight-bit opaque working RGB. Use the plane route to retain ten-bit input precision.

## Asynchronous hosts

A governor can move a reply to another thread. Answer each request once or deny it. A withdrawn answer returns its resources. Capacity is a batch of distinct reservations in demand order. Keep those reservations until retirement. The plan quotes resource maxima before any decoder opens. Add the chosen output count, host storage, optional spare and backend-specific costs to the quote.

Bind independent outputs per generation. Copy must finish all synchronization needed to secure the destination. Borrowed pictures expire when copy returns. A copy may be discarded before publication. Publish transfers a unique release capability to the consumer. Call `release` only after the last reader finishes, including across seeks and retirement. Losing a capability leaves the output unavailable. Keep retired storage alive while consumers still refer to it.

Callbacks must return promptly and must never wait for the producer or a consumer. Device calls can delay retirement. During retirement the producer cancels the scene scope. The renderer then waits without a timeout for owner replies and thread joins. Sources must check `Cancel` during open and decode, interrupt or bound blocking I/O, return from outstanding calls and finish destruction on the owner thread. A stuck source can block park, replacement and shutdown indefinitely. Hosts needing a hard deadline must isolate providers and enforce that deadline themselves.

A preflight refusal leaves the current scene usable. After destructive replacement begins, failures retire the affected renderer. Each accepted attempt gets one `ended` callback during the run, including refusals. The report distinguishes playback commits from successful sink publications and records cleanup failures separately.

When the producer detects device loss as the terminal cause, it closes ingress, interrupts all sessions, drains their resources and returns `EndReason::DeviceLost` in `LoopExit::fatal`. Further `Control::stage` calls return `SubmitError::Closed` with the stage. Observation writers on retired sessions return `Rejected::Closed`, and parking a retired session returns `Closed`. The host must call `create` to obtain a new producer and control endpoint, then stage the scene again.
