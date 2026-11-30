import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendNotification } from './notification'

afterEach(() => vi.unstubAllGlobals())

describe('notification bridge', () => {
  it('forwards a notification via the native capability, not the Rust dispatcher', () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const invoke = vi.fn()
    vi.stubGlobal('window', { api: { notification: { send }, backend: { invoke } } })

    sendNotification({ title: 'Export done', body: 'clip.mp4' })

    expect(send).toHaveBeenCalledWith({ title: 'Export done', body: 'clip.mp4' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('swallows a rejected send (best-effort)', () => {
    // The send is fire-and-forget, so "swallowed" means a rejection handler is
    // attached to the promise it returns (`catch` goes through `then`).
    const rejection = Promise.reject(new Error('no Notification support'))
    const onRejected: unknown[] = []
    const then = rejection.then.bind(rejection)
    rejection.then = ((fulfilled, rejected) => { onRejected.push(rejected); return then(fulfilled, rejected) }) as typeof rejection.then
    // A plain function, not vi.fn: a mock subscribes to the promises it returns
    // to record how they settled, which would handle the rejection itself.
    let sends = 0
    const send = () => { sends += 1; return rejection }
    vi.stubGlobal('window', { api: { notification: { send }, backend: { invoke: vi.fn() } } })
    expect(() => sendNotification({ title: 'x' })).not.toThrow()
    expect(sends).toBe(1)
    expect(onRejected.some(handler => typeof handler === 'function')).toBe(true)
  })
})
