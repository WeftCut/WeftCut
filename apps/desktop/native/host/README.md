# weftcut-host

The desktop host of the playback engine: the worker program and what it
supplies. Where it sits among the playback crates is in
[`docs/architecture.md`](../../../../docs/architecture.md#native-playback-stack);
why, in [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md).

The Viewer reader turns JSON lines into typed engine events and stamps clock
observations when they arrive. The host's `Governor` translates engine plans,
capacity requests and retired slots to the existing wire messages. The
renderer output implements `weftcut_engine::serve::Sink`; session reports stay
JSON lines. A `stats` line reports the current session counters as
`{"cancelled":0,"late":0,"published":0,"recoveryUs":null,"replaced":0,"skipped":0,"type":"stats"}`.

A shared-output grant carries `viewer: {"pid":123,"handles":["1","2","3"]}`.
A shared picture line carries its output index, for example
`{"type":"picture","epoch":1,"ticket":2,"positionUs":33333,"slot":1}`;
RGBA picture lines keep their byte payload and have no slot.

The inspection path does not use the live producer loop. It continues to plan
one project snapshot, open a renderer and render requested timestamps.
While playing, the renderer asks active decoders for the next picture after it
has issued the current picture's imports.
