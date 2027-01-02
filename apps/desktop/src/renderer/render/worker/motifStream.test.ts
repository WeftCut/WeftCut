import { describe, expect, it, vi } from "vitest";
import { KeptMotifFrames, MotifFrameProducer, MotifFrameInbox, closeMotifPacket, type MotifFramePacket, type MotifFrameSubject, type MotifReadTask } from "./motifStream";
import { thrownFault } from "../../../shared/exportFaultError";
import { decodeExportFault } from "../../../shared/exportFault";
import { MotifError } from "../../../shared/motifs/errors";

const bitmap = () => ({ width: 2, height: 2, close: vi.fn() }) as unknown as ImageBitmap;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const SUBJECT: MotifFrameSubject = { motif_id: "countdown", layer_id: "m", t_us: 0 };

describe("Motif export credits", () => {
  it("stops admission immediately if transferring a packet fails", () => {
    const plan = vi.fn(() => []), fail = vi.fn();
    const producer = new MotifFrameProducer({ totalFrames: 1000, plan, fail,
      send: () => { throw new Error('worker terminated'); },
    });
    producer.start();
    expect(fail).toHaveBeenCalledOnce();
    expect(plan).toHaveBeenCalledOnce();
  });
  it("starts before later reads finish and budgets reading, transferred and retained frames together", async () => {
    const reads = Array.from({ length: 1000 }, () => deferred<ImageBitmap>());
    // The frames whose read began, in order. Not plan calls: the producer plans
    // a frame before checking its budget.
    const started: number[] = [];
    const send = vi.fn(), fail = vi.fn(), plan = vi.fn(index => [{
      layerId: 'm', frame: index, bytes: 16, subject: SUBJECT, read: () => { started.push(index); return reads[index]!.promise; },
    }]);
    const producer = new MotifFrameProducer({ totalFrames: 1000, maxBytes: 64, maxFrames: 3, plan, send, fail });
    producer.start();
    // Two 16-byte frames, each reserving a second surface, fill the 64-byte budget.
    expect(started).toEqual([0, 1]);
    reads[0]!.resolve(bitmap());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].index).toBe(0);
    expect(producer.stats.peakBytes).toBe(64);
    reads[1]!.resolve(bitmap());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    // Transfer is not a release. It must not admit frame 2 before consumption.
    expect(started).toEqual([0, 1]);
    producer.release(0);
    expect(started).toEqual([0, 1, 2]);
    reads[2]!.resolve(bitmap());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(producer.stats.peakBytes).toBe(64);
    producer.dispose();
    for (const [p] of send.mock.calls) closeMotifPacket(p);
    expect(fail).not.toHaveBeenCalled();
  });

  it("cancels during a read, closes late results and never starts another task", async () => {
    const wait = deferred<ImageBitmap>(), late = bitmap(), readNext = vi.fn(async () => bitmap());
    const send = vi.fn(), fail = vi.fn();
    const producer = new MotifFrameProducer({ totalFrames: 2, maxFrames: 1, send, fail,
      plan: () => [{ layerId: 'a', frame: 0, bytes: 16, subject: SUBJECT, read: () => wait.promise },
        { layerId: 'b', frame: 0, bytes: 16, subject: SUBJECT, read: readNext }],
    });
    producer.start(); producer.dispose(); wait.resolve(late);
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    expect(readNext).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); expect(fail).not.toHaveBeenCalled();
  });

  it("closes partial and concurrent packets when one capture fails", async () => {
    const first = bitmap(), late = bitmap(), wait = deferred<ImageBitmap>();
    const fail = vi.fn(), send = vi.fn();
    const producer = new MotifFrameProducer({ totalFrames: 2, send, fail,
      plan: index => index === 0 ? [
        { layerId: 'a', frame: 0, bytes: 16, subject: SUBJECT, read: async () => first },
        { layerId: 'b', frame: 0, bytes: 16, subject: SUBJECT, read: async () => { throw new Error('capture failed'); } },
      ] : [{ layerId: 'c', frame: 0, bytes: 16, subject: SUBJECT, read: () => wait.promise }],
    });
    producer.start();
    await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
    wait.resolve(late);
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    expect(first.close).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled();
  });

  it("rejects an oversized frame before allocating or reading it", () => {
    const send = vi.fn(), fail = vi.fn(), read = vi.fn(async () => bitmap());
    const producer = new MotifFrameProducer({ totalFrames: 2, maxBytes: 1, send, fail,
      plan: index => [{ layerId: 'a', frame: index, bytes: 16, subject: SUBJECT, read }],
    });
    producer.start();
    expect(fail).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('memory target') }));
    expect(send).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    expect(producer.stats.peakBytes).toBe(0);
  });
});

// ADR 0192: a Motif frame the export could not read names its Motif, its own
// layer id and the frame's timeline time, with the Motif's code as the cause.
describe("a failed Motif frame read", () => {
  const task = (index: number, read: () => Promise<ImageBitmap>) => ({
    layerId: "group/m", frame: index, bytes: 16, read,
    subject: { motif_id: "countdown", layer_id: "m", t_us: index * 1_000_000 },
  });
  /** Runs one frame at a time, consuming each sent frame, until frame
   *  `failAt`'s read rejects with `error`. */
  async function failure(failAt: number, error: unknown) {
    const send = vi.fn(), fail = vi.fn();
    const producer = new MotifFrameProducer({ totalFrames: 10, maxFrames: 1, send, fail,
      plan: index => [task(index, async () => { if (index === failAt) throw error; return bitmap(); })],
    });
    producer.start();
    for (let i = 0; i < failAt; i++) {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(i + 1));
      closeMotifPacket(send.mock.calls[i]![0]);
      producer.release(i);
    }
    await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
    return { error: fail.mock.calls[0]![0] as unknown, sent: send.mock.calls.length };
  }

  it("the first frame: MotifFrameFailed naming the Motif, its own layer id and the frame's time", async () => {
    const { error, sent } = await failure(0, new MotifError("content", "frame(t) threw: boom"));
    expect(sent).toBe(0);
    expect(thrownFault(error)).toEqual({ error: "MotifFrameFailed", motif_id: "countdown", layer_id: "m", t_us: 0, cause: "content", detail: "frame(t) threw: boom" });
  });

  it("a later frame, after earlier ones were sent: the fault names that frame's time", async () => {
    const { error, sent } = await failure(3, new MotifError("timeout", "capture step ran past its deadline"));
    expect(sent).toBe(3);
    expect(thrownFault(error)).toMatchObject({ error: "MotifFrameFailed", layer_id: "m", t_us: 3_000_000, cause: "timeout" });
  });

  it("a capacity refusal stays the resource admission's, and an uncoded failure stays itself", async () => {
    const refused = new MotifError("capacity", 'resource-capacity-exceeded: {"kind":"blocked","reason":"busy","requestedMiB":414,"availableMiB":0,"workMiB":512,"revision":1}');
    const capacity = await failure(0, refused);
    expect(capacity.error).toBe(refused);
    expect(decodeExportFault(capacity.error)).toMatchObject({ error: "ResourceBusy" });
    const plain = new Error("createImageBitmap failed");
    expect((await failure(0, plain)).error).toBe(plain);
  });
});

it("renders in requested order, and rejects waits / closes queued and late packets on teardown", async () => {
  const inbox = new MotifFrameInbox();
  const packet = (index: number): MotifFramePacket => ({ index, frames: { a: { frame: index, bitmap: bitmap() } } });
  const zero = packet(0), one = packet(1), late = packet(3);
  inbox.push(one);
  const waiting = inbox.take(0);
  inbox.push(zero);
  expect(await waiting).toBe(zero);
  closeMotifPacket(zero);
  const rejected = expect(inbox.take(2)).rejects.toThrow('cancelled');
  inbox.dispose(); inbox.push(late);
  await rejected;
  expect(one.frames.a!.bitmap.close).toHaveBeenCalledOnce();
  expect(late.frames.a!.bitmap.close).toHaveBeenCalledOnce();
});

describe("a stored frame held across output frames", () => {
  /** Producer, inbox and Worker holder wired as the export wires them, one
   * frame consumed at a time. `keys[i]` lists frame i's layers and stored
   * frames; null leaves the layer out. Returns what each frame composited. */
  async function run(keys: Record<string, string | null>[], opts: { maxBytes?: number; maxFrames?: number } = {}) {
    const inbox = new MotifFrameInbox(), kept = new KeptMotifFrames();
    const reads: { index: number; layerId: string; bitmap: ImageBitmap }[] = [];
    const producer = new MotifFrameProducer({
      totalFrames: keys.length, maxBytes: opts.maxBytes ?? 1024, maxFrames: opts.maxFrames ?? 3,
      plan: index => Object.entries(keys[index]!).flatMap(([layerId, pixelKey]): MotifReadTask[] => pixelKey === null ? [] : [{
        layerId, pixelKey, frame: index, bytes: 16, subject: SUBJECT,
        read: async () => { const b = bitmap(); reads.push({ index, layerId, bitmap: b }); return b; },
      }]),
      send: packet => inbox.push(packet),
      fail: error => inbox.dispose(error as Error),
    });
    producer.start();
    const shown: Record<string, { frame: number; bitmap: ImageBitmap }>[] = [];
    for (let index = 0; index < keys.length; index++) {
      const packet = await inbox.take(index);
      kept.bind(packet);
      for (const { bitmap: b } of Object.values(packet.frames)) expect(b.close, "a composited bitmap is open").not.toHaveBeenCalled();
      shown.push({ ...packet.frames });
      kept.settle(packet);
      producer.release(index);
    }
    return { shown, reads, producer, kept };
  }

  it("reads a run of equal stored frames once and shows that bitmap with each frame's own layer index", async () => {
    const { shown, reads, producer, kept } = await run(
      [{ m: "a" }, { m: "a" }, { m: "a" }, { m: "b" }, { m: null }, { m: "b" }]);
    // A changed key, or a frame without the layer, ends the run.
    expect(reads.map(r => r.index)).toEqual([0, 3, 5]);
    expect(producer.stats).toMatchObject({ framesRead: 3, framesReused: 2 });
    expect(shown.map(f => f.m?.bitmap)).toEqual([reads[0]!.bitmap, reads[0]!.bitmap, reads[0]!.bitmap, reads[1]!.bitmap, undefined, reads[2]!.bitmap]);
    expect(shown.map(f => f.m?.frame)).toEqual([0, 1, 2, 3, undefined, 5]);
    // Each closes once its run ends; the last is held by nothing after the last frame.
    expect(reads[0]!.bitmap.close).toHaveBeenCalledOnce();
    expect(reads[1]!.bitmap.close).toHaveBeenCalledOnce();
    kept.dispose();
    expect(reads[2]!.bitmap.close).toHaveBeenCalledOnce();
  });

  it("never shares a bitmap between layers that show the same stored frame", async () => {
    const { shown, reads } = await run([{ "a/m": "x", "b/m": "x" }, { "a/m": "x", "b/m": "x" }]);
    expect(reads).toHaveLength(2);
    expect(shown[1]!["a/m"]!.bitmap).toBe(shown[0]!["a/m"]!.bitmap);
    expect(shown[1]!["a/m"]!.bitmap).not.toBe(shown[1]!["b/m"]!.bitmap);
  });

  it("charges the next frame for a kept bitmap, so reuse admits nothing the budget would not", async () => {
    // One 16-byte layer reserves 32 bytes: the budget holds a single frame.
    const inbox = new MotifFrameInbox(), sent: number[] = [];
    const producer = new MotifFrameProducer({ totalFrames: 3, maxBytes: 32, maxFrames: 3,
      plan: index => [{ layerId: "m", pixelKey: "a", frame: index, bytes: 16, subject: SUBJECT, read: async () => bitmap() }],
      send: packet => { sent.push(packet.index); inbox.push(packet); }, fail: vi.fn() });
    producer.start();
    await inbox.take(0);
    await Promise.resolve();
    expect(sent).toEqual([0]);
    producer.release(0);
    await inbox.take(1);
    expect(sent).toEqual([0, 1]);
    expect(producer.stats.peakBytes).toBe(32);
    producer.dispose();
  });

  it("closes a kept bitmap once when the export ends between frames, and the other layers at once", () => {
    const kept = new KeptMotifFrames(), held = bitmap(), other = bitmap();
    kept.settle({ index: 0, keep: ["m"], frames: { m: { frame: 0, bitmap: held }, n: { frame: 0, bitmap: other } } });
    expect(other.close).toHaveBeenCalledOnce();
    expect(held.close).not.toHaveBeenCalled();
    kept.dispose();
    kept.dispose();
    expect(held.close).toHaveBeenCalledOnce();
  });

  it("refuses a packet that reuses a bitmap nothing kept", () => {
    expect(() => new KeptMotifFrames().bind({ index: 4, reuse: { m: 4 }, frames: {} })).toThrow(/out of step/);
  });
});
