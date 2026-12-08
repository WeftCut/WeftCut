import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MotifReaderService, type MotifReaderWorkspace } from './readerService'
import { createMotifConsumers } from './consumers'
import { MOTIF_DEADLINES } from '../../shared/motifs/tuning'

const { readerRestartMinMs, readerRestartMaxMs, readerStableMs } = MOTIF_DEADLINES

const hash = 'b'.repeat(32)

let nextPid = 1000
class Child extends EventEmitter {
  pid: number | undefined = nextPid++
  postMessage = vi.fn()
  // Never called: present so a regression to killing the utility is caught.
  kill = vi.fn(() => true)
}
class Port { constructor(readonly name: string) {} close = vi.fn() }
class Contents extends EventEmitter {
  destroyed = false
  isDestroyed = () => this.destroyed
  postMessage = vi.fn()
  send = vi.fn()
}

function fixture() {
  vi.useFakeTimers()
  const children: Child[] = []
  const fork = vi.fn(() => { const child = new Child(); children.push(child); return child })
  const channels: { port1: Port; port2: Port }[] = []
  const channel = vi.fn(() => {
    const pair = { port1: new Port(`port1-${channels.length}`), port2: new Port(`port2-${channels.length}`) }
    channels.push(pair)
    return pair
  })
  let workspace: MotifReaderWorkspace = { generation: 1, root: 'root-1' }
  const reportMiss = vi.fn()
  const log = vi.fn()
  const guard = vi.fn((_pid: number) => true)
  const release = vi.fn()
  const service = new MotifReaderService({ fork, channel, workspace: () => workspace, reportMiss, guard, release, log })
  const controls = (child: Child) => child.postMessage.mock.calls.map(([message]) => message)
  // The utility attached `port1` of `id`.
  const ack = (child: Child, id: number) => child.emit('message', { type: 'port-ready', id })
  return {
    service, fork, children, channels, reportMiss, guard, release, log, controls, ack,
    setWorkspace(next: MotifReaderWorkspace) { workspace = next; service.workspaceChanged() },
  }
}
afterEach(() => vi.useRealTimers())

describe('MotifReaderService', () => {
  it('starts the utility on the first connect and hands the document its end once the utility has the other', () => {
    const f = fixture()
    f.setWorkspace({ generation: 1, root: 'root-1' })
    expect(f.fork).not.toHaveBeenCalled()
    const owner = new Contents()
    f.service.connect(owner)
    expect(f.fork).toHaveBeenCalledTimes(1)
    // Nothing reaches the process before it has spawned, and no channel exists yet.
    expect(f.children[0].postMessage).not.toHaveBeenCalled()
    expect(f.channels).toHaveLength(0)
    f.children[0].emit('spawn')
    expect(f.children[0].postMessage.mock.calls).toEqual([
      [{ type: 'workspace', generation: 1, root: 'root-1' }, undefined],
      [{ type: 'port', id: 1 }, [f.channels[0].port1]],
    ])
    // The document waits for the utility's acknowledgement.
    expect(owner.postMessage).not.toHaveBeenCalled()
    f.ack(f.children[0], 1)
    expect(owner.postMessage.mock.calls).toEqual([['motif:reader-port', null, [f.channels[0].port2]]])

    const other = new Contents()
    f.service.connect(other)
    expect(f.fork).toHaveBeenCalledTimes(1)
    expect(f.children[0].postMessage).toHaveBeenLastCalledWith({ type: 'port', id: 2 }, [f.channels[1].port1])
    expect(other.postMessage).not.toHaveBeenCalled()
    f.ack(f.children[0], 2)
    expect(other.postMessage).toHaveBeenCalledWith('motif:reader-port', null, [f.channels[1].port2])
    expect(owner.postMessage).toHaveBeenCalledTimes(1)
  })

  it('drops a connect whose document is destroyed before the acknowledgement', () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    f.children[0].emit('spawn')
    owner.destroyed = true
    f.ack(f.children[0], 1)
    expect(owner.postMessage).not.toHaveBeenCalled()
    expect(f.channels[0].port2.close).toHaveBeenCalled()
    expect(f.controls(f.children[0])).toContainEqual({ type: 'retire', id: 1 })
  })

  it('pushes the root and generation on each change, with no root in a transition', () => {
    const f = fixture()
    f.service.connect(new Contents())
    const child = f.children[0]
    child.emit('spawn')
    f.setWorkspace({ generation: null, root: null })
    f.setWorkspace({ generation: 2, root: 'root-2' })
    f.setWorkspace({ generation: null, root: null })
    f.setWorkspace({ generation: 3, root: null })
    expect(f.controls(child).filter(m => m.type === 'workspace')).toEqual([
      { type: 'workspace', generation: 1, root: 'root-1' },
      { type: 'workspace', generation: null, root: null },
      { type: 'workspace', generation: 2, root: 'root-2' },
      { type: 'workspace', generation: null, root: null },
      { type: 'workspace', generation: 3, root: null },
    ])
  })

  it('drops a miss from an older generation and reports a current one', () => {
    const f = fixture()
    f.service.connect(new Contents())
    const child = f.children[0]
    child.emit('spawn')
    f.setWorkspace({ generation: 2, root: 'root-2' })
    child.emit('message', { type: 'miss', generation: 1, hash, frame: 4 })
    expect(f.reportMiss).not.toHaveBeenCalled()
    child.emit('message', { type: 'miss', generation: 2, hash, frame: 4 })
    expect(f.reportMiss).toHaveBeenCalledWith(hash, 4)

    f.setWorkspace({ generation: null, root: null })
    child.emit('message', { type: 'miss', generation: 2, hash, frame: 5 })
    child.emit('message', { type: 'miss', generation: null, hash, frame: 5 })
    f.setWorkspace({ generation: 2, root: 'root-2' })
    child.emit('message', { type: 'miss', generation: 2, hash: '../x', frame: 5 })
    child.emit('message', { type: 'miss', generation: 2, hash, frame: -1 })
    expect(f.reportMiss).toHaveBeenCalledTimes(1)
    // A store that cannot take the report does not break the service.
    f.reportMiss.mockImplementationOnce(() => { throw new Error('No workspace open for Motif preparation') })
    expect(() => child.emit('message', { type: 'miss', generation: 2, hash, frame: 6 })).not.toThrow()
  })

  it('restarts after a crash with backoff, resets live documents, and calms after a stable minute', async () => {
    const f = fixture()
    const a = new Contents()
    const b = new Contents()
    const gone = new Contents()
    f.service.connect(a)
    f.service.connect(b)
    f.service.connect(gone)
    f.children[0].emit('spawn')
    for (const id of [1, 2, 3]) f.ack(f.children[0], id)
    gone.destroyed = true

    f.children[0].emit('exit', 1)
    expect(f.log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`exited \\(code 1\\); restarting in ${readerRestartMinMs} ms`)))
    expect(a.send).toHaveBeenCalledWith('motif:reader-reset')
    expect(b.send).toHaveBeenCalledWith('motif:reader-reset')
    expect(gone.send).not.toHaveBeenCalled()
    // The documents reconnect at once; the process waits for its backoff.
    f.service.connect(a)
    expect(f.fork).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(readerRestartMinMs - 1)
    expect(f.fork).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.fork).toHaveBeenCalledTimes(2)
    f.children[1].emit('spawn')
    expect(f.controls(f.children[1])).toEqual([
      { type: 'workspace', generation: 1, root: 'root-1' },
      { type: 'port', id: 4 },
    ])

    // Repeated crashes double the wait up to the cap, and stay there.
    const expected: number[] = []
    for (let n = 1; expected.filter(d => d === readerRestartMaxMs).length < 3; n++) {
      expected.push(Math.min(readerRestartMinMs * 2 ** n, readerRestartMaxMs))
    }
    const delays: number[] = []
    for (let i = 1; i <= expected.length; i++) {
      f.children[i].emit('exit', 1)
      const delay = Number(/restarting in (\d+) ms/.exec(f.log.mock.lastCall![0])![1])
      delays.push(delay)
      f.service.connect(a)
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(f.fork).toHaveBeenCalledTimes(i + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.fork).toHaveBeenCalledTimes(i + 2)
    }
    expect(delays).toEqual(expected)

    // A process that ran a stable stretch restarts quickly again.
    const last = f.children[expected.length + 1]
    last.emit('spawn')
    await vi.advanceTimersByTimeAsync(readerStableMs)
    last.emit('exit', 1)
    expect(f.log.mock.lastCall![0]).toMatch(new RegExp(`restarting in ${readerRestartMinMs} ms`))
  })

  it('does not restart with no live document, and starts on the next connect once the backoff is over', async () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    f.children[0].emit('spawn')
    owner.destroyed = true
    f.children[0].emit('exit', 1)
    await vi.advanceTimersByTimeAsync(readerRestartMinMs * 4)
    expect(f.fork).toHaveBeenCalledTimes(1)
    f.service.connect(new Contents())
    expect(f.fork).toHaveBeenCalledTimes(2)
  })

  it('waits out the backoff on the next connect when no document was live', async () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    f.children[0].emit('spawn')
    owner.destroyed = true
    f.children[0].emit('exit', 1)
    f.service.connect(new Contents())
    expect(f.fork).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(readerRestartMinMs - 1)
    expect(f.fork).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.fork).toHaveBeenCalledTimes(2)
  })

  it('treats a failed fork like a crash and keeps the connect owed', async () => {
    const f = fixture()
    f.fork.mockImplementationOnce(() => { throw new Error('spawn failed') })
    const owner = new Contents()
    f.service.connect(owner)
    expect(f.log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`exited \\(fork failed: .*spawn failed\\); restarting in ${readerRestartMinMs} ms`)))
    expect(owner.send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(readerRestartMinMs)
    expect(f.fork).toHaveBeenCalledTimes(2)
    f.children[0].emit('spawn')
    expect(f.controls(f.children[0])).toContainEqual({ type: 'port', id: 1 })
    f.ack(f.children[0], 1)
    expect(owner.postMessage.mock.calls).toEqual([['motif:reader-port', null, [f.channels[0].port2]]])
    expect(owner.send).not.toHaveBeenCalled()
  })

  it('retires a document port on navigation, reload, crash or destroy', () => {
    const f = fixture()
    const track = createMotifConsumers(owner => f.service.retire(owner))
    const owner = new Contents()
    const frame = { detached: false } as Electron.WebFrameMain
    const asContents = owner as unknown as Electron.WebContents
    const connect = () => { track(asContents, frame); f.service.connect(owner) }

    connect()
    const child = f.children[0]
    child.emit('spawn')
    f.ack(child, 1)
    // Same-document and subframe navigations keep the port.
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    owner.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(f.controls(child)).not.toContainEqual({ type: 'retire', id: 1 })
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(f.controls(child)).toContainEqual({ type: 'retire', id: 1 })

    connect()
    f.ack(child, 2)
    owner.emit('render-process-gone')
    expect(f.controls(child)).toContainEqual({ type: 'retire', id: 2 })
    connect()
    f.ack(child, 3)
    owner.emit('destroyed')
    expect(f.controls(child)).toContainEqual({ type: 'retire', id: 3 })
    // A retired document is not reset after a crash.
    child.emit('exit', 1)
    expect(owner.send).not.toHaveBeenCalled()
  })

  it('supersedes a document connection on reconnect, owed or delivered', () => {
    const f = fixture()
    const owner = new Contents()
    const child = () => f.children[0]
    f.service.connect(owner)
    f.service.connect(owner)
    child().emit('spawn')
    expect(f.controls(child())).toEqual([
      { type: 'workspace', generation: 1, root: 'root-1' },
      { type: 'port', id: 1 },
    ])
    // Superseded while the utility has not acknowledged it: main closes its end.
    f.service.connect(owner)
    expect(f.channels[0].port2.close).toHaveBeenCalled()
    expect(f.controls(child())).toContainEqual({ type: 'port', id: 2 })
    // The late acknowledgement retires it in the utility; the document gets
    // only the current port.
    f.ack(child(), 1)
    expect(f.controls(child())).toContainEqual({ type: 'retire', id: 1 })
    expect(owner.postMessage).not.toHaveBeenCalled()
    f.ack(child(), 2)
    expect(owner.postMessage.mock.calls).toEqual([['motif:reader-port', null, [f.channels[1].port2]]])
    expect(f.channels[1].port2.close).not.toHaveBeenCalled()
    f.service.connect(owner)
    expect(f.controls(child())).toContainEqual({ type: 'retire', id: 2 })
  })

  it('retires an owed connection by dropping it, and its late acknowledgement in the utility', () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    f.service.retire(owner)
    f.children[0].emit('spawn')
    // Not yet sent: nothing reaches the utility.
    expect(f.controls(f.children[0])).toEqual([{ type: 'workspace', generation: 1, root: 'root-1' }])
    expect(f.channels).toHaveLength(0)

    f.service.connect(owner)
    f.service.retire(owner)
    expect(f.channels[0].port2.close).toHaveBeenCalled()
    expect(f.controls(f.children[0])).not.toContainEqual({ type: 'retire', id: 1 })
    f.ack(f.children[0], 1)
    expect(f.controls(f.children[0])).toContainEqual({ type: 'retire', id: 1 })
    expect(owner.postMessage).not.toHaveBeenCalled()
    // Neither is reset after a crash.
    f.children[0].emit('exit', 1)
    expect(owner.send).not.toHaveBeenCalled()
  })

  it('carries a connect the dead utility never acknowledged to the restarted one, without a reset', async () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    const first = f.children[0]
    first.emit('spawn')
    f.ack(first, 1)
    expect(owner.postMessage).toHaveBeenCalledTimes(1)

    // The utility is killed. The page sees its port close before main sees
    // the exit, fails the read once and reconnects; main still thinks the
    // process is alive and sends it the new end.
    f.service.connect(owner)
    expect(f.controls(first)).toEqual(expect.arrayContaining([{ type: 'retire', id: 1 }, { type: 'port', id: 2 }]))
    first.emit('exit', 1)
    expect(f.channels[1].port2.close).toHaveBeenCalled()
    expect(owner.send).not.toHaveBeenCalled()
    expect(owner.postMessage).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(readerRestartMinMs)
    expect(f.fork).toHaveBeenCalledTimes(2)
    const second = f.children[1]
    second.emit('spawn')
    expect(second.postMessage.mock.calls).toEqual([
      [{ type: 'workspace', generation: 1, root: 'root-1' }, undefined],
      [{ type: 'port', id: 3 }, [f.channels[2].port1]],
    ])
    // A stray acknowledgement from the dead process changes nothing.
    f.ack(first, 2)
    expect(owner.postMessage).toHaveBeenCalledTimes(1)
    f.ack(second, 3)
    expect(owner.postMessage.mock.calls).toEqual([
      ['motif:reader-port', null, [f.channels[0].port2]],
      ['motif:reader-port', null, [f.channels[2].port2]],
    ])
    expect(owner.send).not.toHaveBeenCalled()
  })

  it('stops on quit by asking the utility to exit, never by a signal, and does not restart it', async () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    f.children[0].emit('spawn')
    f.service.stop()
    // A signalled utility reaches `child-process-gone` as `killed`: the next
    // start would report this quit as a failed process.
    expect(f.children[0].kill).not.toHaveBeenCalled()
    expect(f.controls(f.children[0]).at(-1)).toEqual({ type: 'stop' })
    expect(f.channels[0].port2.close).toHaveBeenCalled()
    f.children[0].emit('exit', 0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.log).not.toHaveBeenCalled()
    expect(owner.send).not.toHaveBeenCalled()
    f.service.connect(owner)
    expect(f.fork).toHaveBeenCalledTimes(1)
  })

  it('asks a utility that has not spawned yet to stop as well', () => {
    const f = fixture()
    f.service.connect(new Contents())
    f.service.stop()
    expect(f.children[0].kill).not.toHaveBeenCalled()
    expect(f.controls(f.children[0])).toEqual([{ type: 'stop' }])
  })

  it('hands each utility to the guard from its spawn to its exit, restarts included', async () => {
    const f = fixture()
    const owner = new Contents()
    f.service.connect(owner)
    expect(f.guard).not.toHaveBeenCalled()
    f.children[0].emit('spawn')
    expect(f.guard.mock.calls).toEqual([[f.children[0].pid]])
    f.children[0].emit('exit', 1)
    expect(f.release.mock.calls).toEqual([[f.children[0].pid]])
    f.service.connect(owner)
    await vi.advanceTimersByTimeAsync(readerRestartMinMs)
    f.children[1].emit('spawn')
    expect(f.guard.mock.calls).toEqual([[f.children[0].pid], [f.children[1].pid]])
    expect(f.release.mock.calls).toEqual([[f.children[0].pid]])
  })

  it('keeps a utility asked to stop guarded until it exits', () => {
    const f = fixture()
    f.service.connect(new Contents())
    f.children[0].emit('spawn')
    f.service.stop()
    // It may never act on `stop`; only the guard outlives main.
    expect(f.release).not.toHaveBeenCalled()
    f.children[0].emit('exit', 0)
    expect(f.release.mock.calls).toEqual([[f.children[0].pid]])
  })

  it('guards a utility that spawns after the quit asked it to stop', () => {
    const f = fixture()
    f.service.connect(new Contents())
    f.service.stop()
    f.children[0].emit('spawn')
    expect(f.guard.mock.calls).toEqual([[f.children[0].pid]])
  })

  it('serves through a utility the guard cannot hold, and says so', () => {
    const f = fixture()
    f.guard.mockImplementationOnce(() => false)
    f.guard.mockImplementationOnce(() => { throw new TypeError('guardProcess is not a function') })
    for (const n of [0, 1]) {
      const owner = new Contents()
      f.service.connect(owner)
      f.children[n].emit('spawn')
      const pid = f.children[n].pid
      expect(f.log).toHaveBeenLastCalledWith(expect.stringMatching(new RegExp(`utility process ${pid} is not guarded`)))
      const id = (f.controls(f.children[n]).find((m: { type: string }) => m.type === 'port') as { id: number }).id
      f.ack(f.children[n], id)
      expect(owner.postMessage).toHaveBeenCalledWith('motif:reader-port', null, [f.channels.at(-1)!.port2])
      f.children[n].emit('exit', 1)
      vi.runOnlyPendingTimers()
    }
    expect(f.release).not.toHaveBeenCalled()
  })
})
