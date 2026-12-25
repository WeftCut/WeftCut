import type { Readable, Writable } from 'node:stream'
import type { Body, Launch as WireLaunch, Message, Scope, WireError } from '../wire'

export interface Launch extends Pick<WireLaunch, 'onPictureRead'> {
  worker: bigint
  mode: Body<'HelloAck'>['mode']
  delivery: Body<'Stage'>['delivery']
  maxHeaderBytes: bigint
  maxPayloadBytes: bigint
  lifecycle: number
  progress: number
  pictures: number
  pictureBytes: bigint
  storeBytes?: bigint
  progressUs: bigint
  retirementMs: bigint
  softwareThreads: number
  seekSeedUs: bigint
  seekMinUs: bigint
  seekMaxUs: bigint
  seekHistoryWeight: number
}

export interface Child {
  pid?: number
  stdin: Writable
  stdout: Readable
  stderr: Readable
  once(event: 'spawn', run: () => void): unknown
  on(event: 'error', run: (error: Error) => void): unknown
  once(event: 'exit' | 'close', run: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  kill(signal: NodeJS.Signals): boolean
}

export interface Lease { release(): void }
export type Outputs = { lease: Lease } & (
  | { kind: 'bytes', views: Uint8Array[] }
  | { kind: 'inspection' }
  | { kind: 'shared-iosurface', count: number, send(reservations: bigint[]): void }
  | { kind: 'shared-d3d11', ownerPid: number, adapterLuid: string, handles: bigint[] }
)
type Shared = { sessions: number, area: number }
/** The layers to stage in software when a plan's own shared slots exceed a pool maximum. */
export interface Degradation {
  bounds: (keyof Shared)[]
  asked: Shared
  limits: Shared
  layerIds: string[]
}
/** Only reason and detail cross the wire. */
export type Denial = Pick<Body<'DenyPlan'>, 'reason' | 'detail'> & { degrade?: Degradation }
export type Grant = Pick<Body<'Grant'>, 'decoderThreads' | 'maxActiveDecoders' | 'allowSpare' | 'retainedCredits'> & {
  fixed: Lease
  outputs: Outputs
}
export interface Governor {
  plan(quote: Body<'Planned'>, existing: ReadonlyMap<bigint, Lease>): Grant | Denial
  capacity(question: Body<'Capacity'>): Lease[] | Denial
}

export class PictureRefusal extends Error {}

type Raster = Pick<Body<'PictureRequest'>, 'key' | 'width' | 'height'>
export type SuppliedPicture = Raster & {
  frame?: NonNullable<Body<'Stage'>['pictures'][number]['picture']>['frame']
}

export type StoredSequence = NonNullable<Body<'Stage'>['sequences'][number]['sequence']>
export type Spec = Omit<Body<'Stage'>, 'command' | 'delivery' | 'policy' | 'pictures' | 'sequences'> & {
  sequences?: Readonly<Record<string, StoredSequence | null>>
  pictures?: Readonly<Record<string, SuppliedPicture | null>>
  policy: Omit<Body<'Stage'>['policy'], 'gpuTimeoutMs'> & { gpuTimeoutMs: bigint }
}
export interface Worker {
  /** sent runs when the stage becomes a wire attempt. An accepted intention can still be superseded before then. */
  stage(spec: Spec, sent?: (command: bigint) => void): boolean
  park(): boolean
  observe(sample: Omit<Body<'Observe'>, 'scope'>): boolean
  fault(problem: Body<'Fault'>): boolean
  shutdown(reason: string): boolean
}

export type Exit =
  | { kind: 'clean' | 'setup' | 'lost' | 'protocol' | 'stream' | 'stuck' | 'runtime', code: number }
  | { kind: 'signal', signal: NodeJS.Signals }
  | { kind: 'spawn', error: Error }
export type Failure =
  | { kind: 'deadline', operation: 'handshake' | 'stage' | 'picture' | 'park' | 'shutdown' | 'exit', command?: bigint }
  | { kind: 'queue', records: number, bytes: bigint }
  | { kind: 'protocol', error: WireError }
  | { kind: 'peer', body: Body<'ProtocolError'> }
  | { kind: 'io' | 'spawn' | 'host' | 'send', error: Error }
  | { kind: 'boundary' | 'truncated' }
export type Failed = { kind: 'Failure', reason: Failure }

export interface Attempt {
  command: bigint
  view: bigint
  revision: bigint
  scope?: Scope
  planDenial?: Denial
  terminal?: Message<'Refused' | 'Invalid' | 'Ended' | 'Fault'> | Failed
  complete: boolean
  finalCounters?: Body<'Ended'>['finalCounters']
  progress?: Body<'Progress'>
}
export interface Archive {
  attempts: Attempt[]
  exit: Exit
  bye?: Body<'Bye'>
  diagnosis?: Failure
  stderr: string
  retained: Pick<Body<'Picture'>, 'scope' | 'publication'>[]
}
export type Event =
  | { kind: 'HelloAck', body: Omit<Body<'HelloAck'>, 'limits'> & { limits: Pick<Launch, 'maxHeaderBytes' | 'maxPayloadBytes'> } }
  | Message<'SourceFailed' | 'Planned' | 'Ready' | 'Invalid' | 'Progress' | 'Inspection' | 'Parked' | 'Bye'>
  | (Message<'Refused' | 'Ended'> & { planDenial?: Denial })
  | { kind: 'Picture', body: Body<'Picture'>, release(): void, bytes?: Uint8Array }
  | { kind: 'Unsent', view: bigint, revision: bigint, error: WireError }
  | { kind: 'GuardError', hook: 'guard' | 'release', error: Error }
  | Failed
  | { kind: 'Exit', exit: Exit }
  | { kind: 'Settled', archive: Archive }

export interface Host {
  binary: string
  env: NodeJS.ProcessEnv
  launch: Launch
  /** Called once per requested key. Discard work when the signal aborts. */
  pullPicture?(picture: Readonly<Raster>, signal: AbortSignal): Uint8Array | null | Promise<Uint8Array | null>
  rendezvous?: { name: string, accept(pid: number): void, close(): void }
  spawn?(file: string, args: string[], options: { env: NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }): Child
  guard?(pid: number): boolean | void
  release?(pid: number): boolean | void
  after(ms: bigint, run: () => void): () => void
  deadlines: Record<'handshake' | 'graph' | 'shutdown' | 'exit', bigint>
  /** Refuse Observe before acceptance while the pipe is backed up. */
  sampleOnBackpressure?: boolean
  queue: { records: number, bytes: bigint }
  tailBytes: bigint
  stderr(line: string, truncated: boolean): void
  governor: Governor
  event(event: Event): void
}
