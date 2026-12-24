# weftcut-iosurface

The [worker](../host/README.md#macos-shared-variant) and the separate
[N-API addon](addon/) both use this macOS library.
From the native workspace, build the release targets with the worker's
[FFmpeg environment](../video/README.md#build-the-worker-and-inspect-the-live-editor).

```sh
cargo build --locked --release -p weftcut-host -p weftcut-iosurface-addon
cp target/release/libweftcut_iosurface_addon.dylib target/release/weftcut-iosurface.node
```

Main registers a fresh random bootstrap name and passes it at launch.
The worker pins its parent PID and sends a right to a private inbox before
HelloAck. At HelloAck main takes the introduction whose kernel audit
trailer identifies the child it spawned. It then closes the bootstrap
inbox. Only the private inbox carries surface rights.

For each grant main allocates one packed RGBA surface per slot and keeps
the CF references. Electron receives a buffer containing the local reference
for each import. Main sends each right with its nonzero reservation ID
before enqueueing Grant. The worker checks the audit PID against the
pinned parent and matches the tag before looking up the surface from
the right. Both receives are nonblocking. Foreign messages are destroyed
with their rights. An authenticated tag mismatch fails the binding.
The worker drains even a withdrawn grant in pipe order.

The worker sets the private inbox limit to 1024 messages. A withdrawn
answer can cross its replacement. Before a third plan can be quoted the
reader must consume the first grant to reach the next Stage. This leaves
room for two grants of up to 512 rights each (`MAX_OUTPUTS`). Pool
allocation refuses a larger set with a Mach grant limit error before
sending anything.

The provider closes a pool after worker ownership and all Chromium reads
end. Closing the channel alone never drops a pool.
