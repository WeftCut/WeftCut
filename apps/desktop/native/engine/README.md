# weftcut-engine

GPU composition and the live playback loop, as a library. Where it sits among
the playback crates is in
[`docs/architecture.md`](../../../../docs/architecture.md#native-playback-stack);
why, in [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md).

## Live producer

`serve::new` returns a loop, a cloneable typed event sender and its monotonic
clock without starting a thread. Run the loop on a thread chosen by the host.
Send an `Observation` stamped with that clock, a release, park, stage, grant or
input fault. A stage carries a `weftcut-video` `SceneDescription`; the engine
builds its `Snapshot`.

The loop calls three host interfaces on its caller's thread:

- `Governor` receives plans, grants decoder capacity and receives retired
  slots. The host answers a plan by sending `Event::Grant`.
- `Sink` is notified after a renderer opens or changes and consumes borrowed
  pictures with their epoch and ticket.
- `SessionReports` receives unsupported, ready and parked reports.

The loop owns decoder admission, lookahead preparation, snapshot replacement
and the platform wait used between frame deadlines. Hosts own project
adaptation, resource policy, output transport and session reporting.

## Direct rendering

`video::Renderer` remains available for inspection and other single-frame
consumers. Construct a `Snapshot` from a typed description, quote a
`Budget`, then open and render requests from `weftcut-playback`.
