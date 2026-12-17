/** A JSON line can announce one tightly packed RGBA payload. Pipe reads
 * may split either part or include the start of the following message. */
export function viewerMessages(
  pictureBytes: () => number | undefined,
  receive: (header: unknown, pixels?: Uint8Array<ArrayBuffer>) => void,
) {
  let line = Buffer.alloc(0)
  let payload: { header: unknown; pixels: Uint8Array<ArrayBuffer>; offset: number } | undefined
  return (chunk: Buffer) => {
    let cursor = 0
    while (cursor < chunk.length) {
      if (payload) {
        const { header, pixels, offset } = payload
        const count = Math.min(chunk.length - cursor, pixels.length - offset)
        pixels.set(chunk.subarray(cursor, cursor + count), offset)
        cursor += count
        payload.offset += count
        if (payload.offset === pixels.length) {
          payload = undefined
          receive(header, pixels)
        }
        continue
      }
      const end = chunk.indexOf(10, cursor)
      const part = chunk.subarray(cursor, end < 0 ? chunk.length : end)
      if (line.length + part.length > 1024 * 1024) throw Error('Oversized native event')
      line = Buffer.concat([line, part])
      if (end < 0) break
      cursor = end + 1
      const header = JSON.parse(line.toString('utf8'))
      line = Buffer.alloc(0)
      if (header.type !== 'picture') { receive(header); continue }
      const bytes = pictureBytes()
      if (bytes !== header.bytes) throw Error('Native picture does not match its target')
      if (bytes === undefined) receive(header)
      else payload = { header, pixels: new Uint8Array(bytes), offset: 0 }
    }
  }
}
