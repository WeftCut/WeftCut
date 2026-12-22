import { readFileSync } from 'node:fs'
import type { Endpoint } from '../model'

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface Example {
  name: string
  from: Endpoint
  frame: Buffer
}

function read(file: string): Example[] {
  return readFileSync(`native/host/tests/corpus/${file}.jsonl`, 'utf8').trim().split('\n').map(line => {
    const row: unknown = JSON.parse(line)
    if (!object(row) || typeof row.name !== 'string' || typeof row.frame !== 'string'
      || (row.from !== 'main' && row.from !== 'worker')) throw new Error('Invalid corpus line')
    return { name: row.name, from: row.from, frame: Buffer.from(row.frame, 'hex') }
  })
}

export const records = read('records')
export const conversation = read('conversation')
export const corpus = [...records, ...conversation]

export function frame(name: string) {
  const row = corpus.find(row => row.name === name)
  if (!row) throw new Error(name)
  return row.frame
}

export const limits = { maxHeaderBytes: 65536, maxPayloadBytes: 4096n }
export const launch = { worker: 29n, mode: 'viewer', transport: 'planes', limits } as const

export function json(bytes: Buffer) {
  return bytes.toString('utf8', 24, 24 + bytes.readUInt32LE(12))
}

export function withJson(bytes: Buffer, text: string) {
  const prefix = Buffer.from(bytes.subarray(0, 24))
  prefix.writeUInt32LE(Buffer.byteLength(text), 12)
  return Buffer.concat([prefix, Buffer.from(text), bytes.subarray(24 + bytes.readUInt32LE(12))])
}

export function outsideProject(bytes: Buffer) {
  const text = json(bytes)
  const start = text.indexOf('"project":') + '"project":'.length
  const end = text.lastIndexOf(',"requireHardware":')
  if (end <= start) throw new Error('Missing project delimiters')
  return withJson(bytes, text.slice(0, start) + '{}' + text.slice(end))
}
