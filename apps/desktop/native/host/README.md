# weftcut-host

The host owns desktop integration around the portable playback engine:
environment configuration, FFmpeg and D3D11 frame sources, project JSON
adaptation, the inspection worker and the private Viewer wire protocol.

The Viewer reader turns JSON lines into typed engine events and stamps clock
observations when they arrive. The host's `Governor` translates engine plans,
capacity requests and retired slots to the existing wire messages. The
renderer output implements `weftcut_engine::serve::Sink`; session reports stay
JSON lines.

The inspection path does not use the live producer loop. It continues to plan
one project snapshot, open a renderer and render requested timestamps.
