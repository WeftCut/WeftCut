import { kinds, type Endpoint, type Field, type From, type Header, type Kind, type Limits, type Violation } from './model'

export class WireError extends Error {
  constructor(readonly violation: Violation, readonly path: string) {
    super(`${violation} at ${path}`)
    this.name = 'WireError'
  }
}

function invalid(path: string): never {
  throw new WireError('json', path || 'header')
}

function object(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof FloatToken)
}

function string(v: unknown, path: string) {
  if (typeof v !== 'string' || /[\uD800-\uDFFF]/u.test(v)) invalid(path)
  return v
}

// JSON.parse rounds tokens such as 1.00000000000000001 to integers.
// Only frame coordinates and project numbers may use fractional or exponent notation.
class FloatToken {
  constructor(readonly value: number) {}
}

function token(_key: string, v: unknown, context?: { source?: string }) {
  return typeof v === 'number' && !/^\d+$/.test(context?.source ?? '') ? new FloatToken(v) : v
}

// serde_json permits 127 nested containers. The enclosing Stage header uses one.
export const maxProjectDepth = 127 - 1

function project(v: unknown, path: string, depth: number): void {
  if (typeof v === 'string') string(v, path)
  else if (v !== null && typeof v === 'object') {
    if (depth > maxProjectDepth) invalid(path)
    for (const key of Object.keys(v)) {
      const child: unknown = Reflect.get(v, key)
      if (child instanceof FloatToken) Reflect.set(v, key, child.value)
      project(child instanceof FloatToken ? child.value : child, path + '.' + string(key, path), depth + 1)
    }
  } else if (v !== null && typeof v !== 'boolean' && !Number.isFinite(v)) invalid(path)
}

function decimal(value: unknown, path: string, signed: boolean, writing: boolean) {
  if (!writing) {
    if (typeof value !== 'string' || value.length > 20 || !/^(0|-?[1-9]\d*)$/.test(value)) invalid(path)
    value = BigInt(value)
  }
  if (typeof value !== 'bigint' || (signed ? BigInt.asIntN(64, value) : BigInt.asUintN(64, value)) !== value) invalid(path)
  return writing ? value.toString() : value
}

function fields(shape: Record<string, Field>, value: unknown, path: string, writing: boolean) {
  if (!object(value)) invalid(path)
  const prefix = path ? path + '.' : ''
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(shape, key)) invalid(prefix + key)
  }
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(shape).sort()) {
    if (!Object.hasOwn(value, key)) invalid(prefix + key)
    result[key] = convert(shape[key], value[key], prefix + key, writing)
  }
  return result
}

function convert(field: Field, value: unknown, path: string, writing: boolean): unknown {
  switch (field) {
    case 'U': case 'I': return decimal(value, path, field === 'I', writing)
    case 'number': {
      const n = value instanceof FloatToken ? value.value : value
      return Number.isFinite(n) ? n : invalid(path)
    }
    case 'divisor': case 'u16': case 'u32':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < (field === 'divisor' ? 1 : 0)
        || value >= (field === 'u32' ? 2 ** 32 : 2 ** 16)) invalid(path)
      return value
    case 'string': return string(value, path)
    case 'bool': return typeof value === 'boolean' ? value : invalid(path)
    case 'project':
      if (!object(value)) invalid(path)
      project(value, path, 1)
      return value
    case 'paths':
      if (!object(value)) invalid(path)
      for (const [key, v] of Object.entries(value)) string(v, path + '.' + string(key, path))
      return value
  }
  if ('nullable' in field) return value === null ? null : convert(field.nullable, value, path, writing)
  if ('list' in field) {
    if (!Array.isArray(value)) invalid(path)
    return Array.from(value, (item: unknown, i) => convert(field.list, item, `${path}[${i}]`, writing))
  }
  if ('fields' in field) return fields(field.fields, value, path, writing)
  if ('tag' in field) {
    if (!object(value)) invalid(path)
    const tag = value[field.tag]
    if (typeof tag !== 'string' || !Object.hasOwn(field.variants, tag)) invalid(path + '.' + field.tag)
    return fields({ ...field.variants[tag], [field.tag]: 'string' }, value, path, writing)
  }
  if (typeof value === 'string' && field.units.includes(value)) return value
  if (!object(value)) invalid(path)
  const keys = Object.keys(value)
  for (const key of keys) {
    if (!Object.hasOwn(field.cases, key)) invalid(path + '.' + key)
  }
  if (keys.length !== 1) invalid(path)
  const key = keys[0]
  return { [key]: convert(field.cases[key], value[key], path + '.' + key, writing) }
}

export const prefixSize = 24
export const version = { major: 10, minor: 0 } as const

export interface Prefix<K extends Kind = Kind> {
  kind: K
  headerBytes: number
  payloadBytes: bigint
}

function known(name: string): name is Kind {
  return Object.hasOwn(kinds, name)
}
const byCode = new Map<number, Kind>(Object.keys(kinds).filter(known).map(k => [kinds[k][0], k]))

// Must match weftcut_video::MAX_PICTURE_BYTES even when Picture uses shared delivery.
export const maxSupplyBytes = 64n * 1024n * 1024n

function check(from: Endpoint, prefix: Prefix, limits: Limits) {
  const { kind, headerBytes, payloadBytes } = prefix
  if (!known(kind)) throw new WireError('kind', 'kind')
  const sender = kinds[kind][1]
  if (sender !== 'either' && sender !== from) throw new WireError('direction', 'kind')
  if (headerBytes > limits.maxHeaderBytes || headerBytes > 0xffffffff) throw new WireError('limit', 'headerBytes')
  const ceiling = kind === 'PictureAnswer' ? maxSupplyBytes : limits.maxPayloadBytes
  if (payloadBytes > ceiling || payloadBytes > 0x7fffffffffffffffn) throw new WireError('limit', 'payloadBytes')
  if (kind !== 'Picture' && kind !== 'PictureAnswer' && payloadBytes !== 0n) throw new WireError('payload', 'payloadBytes')
}

export function readPrefix<E extends Endpoint>(from: E, bytes: Buffer, limits: Limits): Prefix<From<E>>
export function readPrefix(from: Endpoint, bytes: Buffer, limits: Limits): Prefix {
  if (bytes.length < prefixSize) throw new WireError('limit', 'prefix')
  if (!bytes.subarray(0, 4).equals(Buffer.from('WCVP'))) throw new WireError('magic', 'magic')
  if (bytes.readUInt16LE(4) !== version.major) throw new WireError('version', 'major')
  if (bytes.readUInt16LE(6) !== version.minor) throw new WireError('version', 'minor')
  const kind = byCode.get(bytes.readUInt16LE(8))
  if (!kind) throw new WireError('kind', 'kind')
  if (bytes.readUInt16LE(10) !== 0) throw new WireError('flags', 'flags')
  const prefix = { kind, headerBytes: bytes.readUInt32LE(12), payloadBytes: bytes.readBigUInt64LE(16) }
  check(from, prefix, limits)
  return prefix
}

function envelope(kind: Kind): Record<string, Field> {
  return kind === 'Hello' || kind === 'HelloAck' ? { worker: 'U' } : { worker: 'U', serial: 'U', seen: 'U' }
}

function validate(kind: Kind, body: Record<string, unknown>, bytes: bigint) {
  if (kind === 'PictureAnswer' && body.reason !== null && bytes) throw new WireError('payload', 'reason')
  if (kind === 'Picture' && (body.delivery === 'bytes') !== (bytes > 0n)) throw new WireError('payload', 'delivery')
  if (kind === 'Hello' || kind === 'HelloAck') {
    if (body.major !== version.major) throw new WireError('version', 'major')
    if (body.minor !== version.minor) throw new WireError('version', 'minor')
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function readHeader<K extends Kind>(prefix: Prefix<K>, bytes: Uint8Array): Header<K>
export function readHeader({ kind, payloadBytes }: Prefix, bytes: Uint8Array): unknown {
  let body: unknown
  try { body = JSON.parse(utf8.decode(bytes), token) }
  catch { invalid('header') }
  if (!object(body)) invalid('header')
  const common: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(envelope(kind))) {
    common[key] = convert(field, body[key], key, false)
    delete body[key]
  }
  const decoded = fields(kinds[kind][2], body, '', false)
  validate(kind, decoded, payloadBytes)
  return { kind, body: decoded, ...common }
}

/** Decode exactly one complete frame. The payload borrows the input buffer. */
export function decode<E extends Endpoint>(from: E, bytes: Buffer, limits: Limits) {
  const prefix = readPrefix(from, bytes, limits)
  const end = prefixSize + prefix.headerBytes
  if (bytes.length < end) throw new WireError('limit', 'headerBytes')
  if (BigInt(bytes.length - end) !== prefix.payloadBytes) throw new WireError('payload', 'payloadBytes')
  return { header: readHeader(prefix, bytes.subarray(prefixSize, end)), payload: bytes.subarray(end) }
}

// JSON.stringify reorders integer keys. Paths is a Rust BTreeMap with arbitrary UTF-8 keys.
function paths(map: Record<string, string>) {
  const keys = Object.keys(map).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return '{' + keys.map(k => JSON.stringify(k) + ':' + JSON.stringify(map[k])).join(',') + '}'
}

/** Validate before producing bytes. Worker frames use the same codec as main frames. */
export function encode(from: Endpoint, header: Header, limits: Limits, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const { kind, body, ...common } = header
  const payloadBytes = BigInt(payload.byteLength)
  if (!known(kind)) throw new WireError('kind', 'kind')
  const data = fields(kinds[kind][2], body, '', true)
  validate(kind, data, payloadBytes)
  const stamp = envelope(kind)
  const checked = fields(stamp, common, '', true)
  const members = Object.entries(data).map(([key, value]) => JSON.stringify(key) + ':' +
    (header.kind === 'Stage' && key === 'paths' ? paths(header.body.paths) : JSON.stringify(value)))
  for (const key of Object.keys(stamp)) members.push(JSON.stringify(key) + ':' + JSON.stringify(checked[key]))
  const text = '{' + members.join(',') + '}'
  const headerBytes = Buffer.byteLength(text)
  check(from, { kind, headerBytes, payloadBytes }, limits)
  const frame = Buffer.alloc(prefixSize + headerBytes + payload.length)
  frame.write('WCVP')
  frame.writeUInt16LE(version.major, 4)
  frame.writeUInt16LE(version.minor, 6)
  frame.writeUInt16LE(kinds[kind][0], 8)
  frame.writeUInt32LE(headerBytes, 12)
  frame.writeBigUInt64LE(payloadBytes, 16)
  frame.write(text, prefixSize)
  frame.set(payload, prefixSize + headerBytes)
  return frame
}
