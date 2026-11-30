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
    const send = vi.fn().mockRejectedValue(new Error('no Notification support'))
    vi.stubGlobal('window', { api: { notification: { send }, backend: { invoke: vi.fn() } } })
    expect(() => sendNotification({ title: 'x' })).not.toThrow()
  })
})
