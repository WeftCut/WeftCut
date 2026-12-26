import { expect, test } from 'vitest'
import { decode, encode, maxSupplyBytes, readPrefix, version, WireError } from './codec'
import { kinds, type Field } from './model'
import { corpus, frame, json, limits, object, outsideProject, withJson, type Example } from './testing/corpus'

test('Rust frames round trip byte for byte outside the opaque project', () => {
  for (const { name, from, frame } of corpus) {
    const { header, payload } = decode(from, frame, limits)
    const encoded = encode(from, header, limits, payload)
    if (header.kind === 'Stage') {
      expect(decode(from, encoded, limits), name).toEqual({ header, payload })
      expect(outsideProject(encoded), name).toEqual(outsideProject(frame))
    } else expect(encoded.equals(frame), name).toBe(true)
    if (header.kind !== 'ProtocolError') {
      expect(() => decode(from === 'main' ? 'worker' : 'main', frame, limits)).toThrowError(
        expect.objectContaining({ violation: 'direction', path: 'kind' }))
    }
  }
})

test('the Stage fixture preserves fractional clocks, exact rates and empty placements', () => {
  const { header } = decode('main', frame('stage.pictures'), limits)
  if (header.kind !== 'Stage') throw new Error('expected Stage')
  expect(header.body.sequences).toEqual([
    { layerId: 'card', sequence: {
      key: 73n, directory: 'cache/card', width: 17, height: 9, frames: 49, grid: { num: 24000, den: 1001 },
      startUs: { num: -2001n, den: 4n }, rate: { num: 3n, den: 2n },
    } },
    { layerId: 'skip', sequence: null },
  ])
  expect(decode('main', encode('main', header, limits), limits).header).toEqual(header)
})

test('obsolete transport fields and the old protocol major are rejected in both directions', () => {
  for (const row of corpus) {
    const fields = JSON.parse(json(row.frame))
    if (!('delivery' in fields || 'deliveries' in fields)) continue
    const old = 'delivery' in fields ? 'transport' : 'transports'
    reject(row, JSON.stringify({ ...fields, [old]: 'planes' }), old)
    const obsolete = Buffer.from(row.frame)
    obsolete.writeUInt16LE(7, 4)
    expect(() => decode(row.from, obsolete, limits)).toThrowError(expect.objectContaining({ violation: 'version' }))
  }
})

test('project order and number spellings belong to the application', () => {
  const bytes = frame('stage.empty')
  const stage = decode('main', withJson(bytes, json(bytes).replace('"project":{}', '"project":{"z":1.0,"a":1e0}')), limits)
  expect(json(encode('main', stage.header, limits))).toContain('"project":{"z":1,"a":1}')
})

function reject(row: Example, text: string, path: string) {
  try {
    decode(row.from, withJson(row.frame, text), limits)
  } catch (e) {
    if (e instanceof WireError && e.path === path) return
    throw new Error(`${row.name} expected ${path}, got ${String(e)}`)
  }
  throw new Error(`${row.name} accepted invalid ${path} in ${text}`)
}

function child(shape: Field, value: unknown, key: string): Field {
  if (shape === 'paths') return 'string'
  if (typeof shape === 'object') {
    if ('nullable' in shape) return child(shape.nullable, value, key)
    if ('fields' in shape) return shape.fields[key]
    if ('list' in shape) return shape.list
    if ('cases' in shape) return shape.cases[key]
    if ('tag' in shape && object(value)) {
      const tag = String(value[shape.tag])
      return key === shape.tag ? { units: [tag], cases: {} } : shape.variants[tag][key]
    }
  }
  throw new Error('Unexpected container')
}

function checkTree(row: Example, root: unknown, value: unknown, shape: Field, path = '') {
  if (shape === 'project' || (!object(value) && !Array.isArray(value))) return
  const closed = object(value) && shape !== 'paths'
  if (closed) {
    value.extra = null
    reject(row, JSON.stringify(root), path ? path + '.extra' : 'extra')
    delete value.extra
  }
  for (const [key, original] of Object.entries(value)) {
    const member = Array.isArray(value) ? `${path}[${key}]` : path ? path + '.' + key : key
    const bad = (replacement: unknown, expected = member) => {
      Reflect.set(value, key, replacement)
      reject(row, JSON.stringify(root), expected)
      Reflect.set(value, key, original)
    }
    if (closed) {
      // An empty externally tagged union has lost the name of its variant.
      const external = typeof shape === 'object' && 'cases' in shape
      bad(undefined, external ? path : member)
      if (external) {
        value[key + '!'] = original
        bad(undefined, member + '!')
        delete value[key + '!']
      }
    }
    bad(typeof original === 'boolean' ? [] : true)
    const spec = child(shape, value, key)
    const field = typeof spec === 'object' && 'nullable' in spec ? spec.nullable : spec
    if (field === 'U' || field === 'I') {
      for (const v of [1, '01', '+1', '-0', '1.0', '1e0', ' 1', '1 ',
        ...(field === 'I' ? ['9223372036854775808', '-9223372036854775809'] : ['-1', '18446744073709551616'])]) bad(v)
    } else if (field === 'u16' || field === 'u32' || field === 'divisor') {
      for (const v of ['1', -1, 0.5, 2 ** (field === 'u32' ? 32 : 16)]) bad(v)
      if (field === 'divisor') bad(0)
    } else if (typeof original === 'string' && typeof field === 'object' && 'units' in field) {
      bad(original + '!')
    }
    checkTree(row, root, original, field, member)
  }
}

test('each required field, closed object, variant and integer rejects damage at its path', { timeout: 180000 }, () => {
  for (const row of corpus) {
    const root: unknown = JSON.parse(json(row.frame))
    const { header } = decode(row.from, row.frame, limits)
    checkTree(row, root, root, { fields: { ...kinds[header.kind][2], worker: 'U', serial: 'U', seen: 'U' } })
  }
})

test('small wire integers reject floating tokens even when their values round to integers', () => {
  const bytes = frame('hello.empty')
  for (const raw of ['1.0', '1e0', '1.00000000000000001', '-0']) {
    reject({ name: 'hello', from: 'main', frame: bytes }, json(bytes).replace('"major":' + version.major, '"major":' + raw), 'major')
  }
})

test('invalid UTF-8, lone surrogates, malformed documents and unknown codes are typed failures', () => {
  const bytes = frame('shutdown.complete')
  const invalid = Buffer.from(bytes)
  invalid[invalid.indexOf('complete')] = 255
  for (const bad of [invalid, withJson(bytes, json(bytes).replace('complete', '\\ud800')), withJson(bytes, '{}{}')]) {
    expect(() => decode('main', bad, limits)).toThrowError(WireError)
  }
  for (const kind of [2, 102, 65535]) {
    const bad = Buffer.from(bytes)
    bad.writeUInt16LE(kind, 8)
    expect(() => decode('main', bad, limits)).toThrowError(expect.objectContaining({ violation: 'kind', path: 'kind' }))
  }
})

test('both sides enforce the picture payload kind and exact frame extent', () => {
  const bytes = frame('picture.bytes')
  const { header, payload } = decode('worker', bytes, limits)
  const shared = decode('worker', frame('picture.shared'), limits)
  for (const invalid of [
    () => encode('worker', header, limits),
    () => encode('worker', shared.header, limits, payload),
    () => decode('worker', bytes.subarray(0, -1), limits),
    () => decode('worker', Buffer.concat([bytes, bytes]), limits),
    () => decode('worker', withJson(bytes, json(bytes).replace('"bytes"', '"shared-d3d11"')), limits),
  ]) expect(invalid).toThrowError(expect.objectContaining({ violation: 'payload' }))
})

test('paths sort by UTF-8 bytes including numeric names while project numbers remain JSON', () => {
  const { header } = decode('main', frame('stage.empty'), limits)
  if (header.kind !== 'Stage') throw new Error('Expected stage')
  header.body.paths = { '2': 'b', '10': 'a', '𐀀': 'd', 'Ａ': 'c' }
  expect(json(encode('main', header, limits))).toContain('"paths":{"10":"a","2":"b","Ａ":"c","𐀀":"d"}')
})

test.each(['major', 'minor'] as const)('handshake body %s must match the valid prefix in both directions', key => {
  for (const { from, frame } of corpus) {
    const { header } = decode(from, frame, limits)
    if (header.kind !== 'Hello' && header.kind !== 'HelloAck') continue
    const body = json(frame).replace(`"${key}":${header.body[key]}`, `"${key}":1`)
    const mismatch = expect.objectContaining({ violation: 'version', path: key })
    expect(() => decode(from, withJson(frame, body), limits)).toThrowError(mismatch)
    header.body[key] = 1
    expect(() => encode(from, header, limits)).toThrowError(mismatch)
  }
})

test('render divisors are positive u16 values on both encode and decode', () => {
  const { header } = decode('main', frame('stage.empty'), limits)
  if (header.kind !== 'Stage') throw Error('expected Stage')
  for (const renderDivisor of [1, 2, 4, 65535]) {
    header.body.renderDivisor = renderDivisor
    expect(decode('main', encode('main', header, limits), limits).header).toEqual(header)
  }
  for (const renderDivisor of [0, 0.5, 65536]) {
    header.body.renderDivisor = renderDivisor
    const failure = expect.objectContaining({ violation: 'json', path: 'renderDivisor' })
    expect(() => encode('main', header, limits)).toThrowError(failure)
    const base = frame('stage.empty')
    expect(() => decode('main', withJson(base, json(base).replace('"renderDivisor":1', '"renderDivisor":' + renderDivisor)), limits))
      .toThrowError(failure)
  }
})

test('PictureAnswer ignores the Picture ceiling on both codecs and has its own ceiling', () => {
  const zero = { ...limits, maxPayloadBytes: 0n }
  const supply = frame('pictureAnswer')
  const { header, payload } = decode('main', supply, zero)
  expect(encode('main', header, zero, payload)).toEqual(supply)
  expect(() => decode('worker', frame('picture.bytes'), zero)).toThrowError(expect.objectContaining({ violation: 'limit' }))
  const prefix = Buffer.from(supply)
  prefix.writeBigUInt64LE(maxSupplyBytes, 16)
  expect(readPrefix('main', prefix, zero).payloadBytes).toBe(maxSupplyBytes)
  prefix.writeBigUInt64LE(maxSupplyBytes + 1n, 16)
  expect(() => readPrefix('main', prefix, { ...limits, maxPayloadBytes: maxSupplyBytes + 1n }))
    .toThrowError(expect.objectContaining({ violation: 'limit', path: 'payloadBytes' }))
})

test('a picture refusal cannot also carry bytes', () => {
  const { header } = decode('main', frame('pictureDenied'), limits)
  const bytes = Buffer.concat([frame('pictureDenied'), Buffer.alloc(4)])
  bytes.writeBigUInt64LE(4n, 16)
  expect(() => encode('main', header, limits, Buffer.alloc(4))).toThrowError(expect.objectContaining({ violation: 'payload' }))
  expect(() => decode('main', bytes, limits)).toThrowError(expect.objectContaining({ violation: 'payload' }))
})
