import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sharedTexture, type WebFrameMain } from 'electron'
import { importAndSend, sendSharedPicture, trackSharedOutput } from './sharedTextureImport'

vi.mock('electron', () => ({ sharedTexture: { importSharedTexture: vi.fn(), sendSharedTexture: vi.fn() } }))

const frame = { frame: 'main' } as unknown as WebFrameMain
const texture = { handle: Buffer.alloc(8), width: 64, height: 32, format: 'bgra' as const }
let release: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  release = vi.fn()
  vi.mocked(sharedTexture.importSharedTexture).mockReturnValue({ release } as unknown as ReturnType<typeof sharedTexture.importSharedTexture>)
  vi.mocked(sharedTexture.sendSharedTexture).mockResolvedValue()
})

describe('importAndSend', () => {
  it('sends the import to the frame with its tag, and resolves with the import', async () => {
    const onAllReleased = vi.fn()
    const imported = await importAndSend(frame, texture, { key: 'k', slot: 2 }, onAllReleased)
    const [[options, tag]] = vi.mocked(sharedTexture.sendSharedTexture).mock.calls
    expect(options).toEqual({ frame, importedSharedTexture: imported })
    expect(tag).toEqual({ key: 'k', slot: 2 })
    expect(release).not.toHaveBeenCalled()
    expect(vi.mocked(sharedTexture.importSharedTexture).mock.calls[0]![0].allReferencesReleased).toBe(onAllReleased)
  })

  it('imports with the byte order it is given, sRGB passthrough, over the whole texture', async () => {
    await importAndSend(frame, texture, { key: 'k', slot: 0 }, () => {})
    const [[{ textureInfo }]] = vi.mocked(sharedTexture.importSharedTexture).mock.calls
    expect(textureInfo).toMatchObject({
      codedSize: { width: 64, height: 32 },
      visibleRect: { x: 0, y: 0, width: 64, height: 32 },
      pixelFormat: 'bgra',
      colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
    })
  })

  it('runs onAllReleased itself, once, when the import fails, and sends nothing', async () => {
    vi.mocked(sharedTexture.importSharedTexture).mockImplementation(() => { throw new Error('import refused') })
    const onAllReleased = vi.fn()
    await expect(importAndSend(frame, texture, { key: 'k', slot: 0 }, onAllReleased)).rejects.toThrow('import refused')
    expect(onAllReleased).toHaveBeenCalledOnce()
    expect(sharedTexture.sendSharedTexture).not.toHaveBeenCalled()
  })

  it('releases its import once when the send fails, leaving onAllReleased to Electron', async () => {
    vi.mocked(sharedTexture.sendSharedTexture).mockRejectedValue(new Error('send timed out'))
    const onAllReleased = vi.fn()
    await expect(importAndSend(frame, texture, { key: 'k', slot: 0 }, onAllReleased)).rejects.toThrow('send timed out')
    expect(release).toHaveBeenCalledOnce()
    expect(onAllReleased).not.toHaveBeenCalled()
  })
})

describe('sendSharedPicture', () => {
  it('releases main ownership after the send resolves and the ticket only after all references release', async () => {
    const events: string[] = []
    let allReleased!: () => void
    const imported = { release: vi.fn(() => events.push('main-release')) }
    const importTexture = vi.fn((options: Parameters<typeof sharedTexture.importSharedTexture>[0]) => {
      allReleased = options.allReferencesReleased!
      return imported as unknown as ReturnType<typeof sharedTexture.importSharedTexture>
    })
    let resolveSend!: () => void
    const sendTexture = vi.fn(() => new Promise<void>(resolve => {
      resolveSend = () => { events.push('send-resolved'); resolve() }
    }))
    const onTicketReleased = vi.fn(() => events.push('ticket-release'))
    const tag = { type: 'nativeVideo:picture', key: 'k', revision: 2, epoch: 3, positionUs: 4, ticket: 5 }
    const pending = sendSharedPicture(importTexture, sendTexture, frame, texture, tag, onTicketReleased)
    expect(events).toEqual([])
    expect(onTicketReleased).not.toHaveBeenCalled()
    resolveSend()
    await pending
    expect(sendTexture).toHaveBeenCalledWith({ frame, importedSharedTexture: imported }, tag)
    expect(events).toEqual(['send-resolved', 'main-release'])
    allReleased()
    allReleased()
    expect(events).toEqual(['send-resolved', 'main-release', 'ticket-release'])
    expect(imported.release).toHaveBeenCalledOnce()
    expect(onTicketReleased).toHaveBeenCalledOnce()
  })

  it('releases main ownership after a destroyed frame rejects the send, then releases its ticket from the callback', async () => {
    let allReleased!: () => void
    const imported = { release }
    const destroyedFrame = { isDestroyed: () => true } as unknown as WebFrameMain
    const importTexture = vi.fn((options: Parameters<typeof sharedTexture.importSharedTexture>[0]) => {
      allReleased = options.allReferencesReleased!
      return imported as unknown as ReturnType<typeof sharedTexture.importSharedTexture>
    })
    const sendTexture = vi.fn(async ({ frame: target }: Parameters<typeof sharedTexture.sendSharedTexture>[0]) => {
      if (target.isDestroyed()) throw Error('frame destroyed')
    })
    const onTicketReleased = vi.fn()
    await expect(sendSharedPicture(importTexture, sendTexture, destroyedFrame, texture, { ticket: 4 }, onTicketReleased))
      .rejects.toThrow('frame destroyed')
    expect(release).toHaveBeenCalledOnce()
    expect(onTicketReleased).not.toHaveBeenCalled()
    allReleased()
    expect(onTicketReleased).toHaveBeenCalledOnce()
  })
})

it('keeps output textures open until the worker and every import have released them', () => {
  const close = vi.fn()
  const output = trackSharedOutput(close)
  const releaseFirstTicket = vi.fn()
  const releaseSecondTicket = vi.fn()
  const releaseFirstImport = output.retain(releaseFirstTicket)
  const releaseSecondImport = output.retain(releaseSecondTicket)
  output.releaseWorker()
  expect(close).not.toHaveBeenCalled()
  releaseSecondImport()
  expect(releaseSecondTicket).toHaveBeenCalledOnce()
  expect(close).not.toHaveBeenCalled()
  releaseFirstImport()
  releaseFirstImport()
  expect(releaseFirstTicket).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

it('imports a viewer IOSurface as RGBA with its CF reference and no NT handle', async () => {
  const { importIOSurface } = await import('./sharedTextureImport')
  const handle = Buffer.alloc(8, 9)
  const done = vi.fn()
  await sendSharedPicture(importIOSurface(sharedTexture.importSharedTexture, handle),
    sharedTexture.sendSharedTexture, frame, texture, {}, done)
  const [{ textureInfo, allReferencesReleased }] = vi.mocked(sharedTexture.importSharedTexture).mock.calls[0]
  expect(textureInfo.handle).toEqual({ ioSurface: handle })
  expect(textureInfo.pixelFormat).toBe('rgba')
  expect(textureInfo.colorSpace).toMatchObject({ transfer: 'srgb', matrix: 'rgb' })
  expect(done).not.toHaveBeenCalled()
  allReferencesReleased!()
  expect(done).toHaveBeenCalledOnce()
})
