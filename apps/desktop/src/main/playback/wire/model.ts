// Protocol 11.0. Keep the table aligned with native/host/src/wire/mod.rs
// and the nested shapes with schema.rs.

export const maxSoftwareThreads = 16

type Fields = Record<string, Field>
export type Field = 'U' | 'I' | 'u16' | 'u32' | 'divisor' | 'number' | 'string' | 'bool' | 'project' | 'paths'
  | { list: Field } | { nullable: Field } | { fields: Fields }
  | { units: readonly string[], cases: Fields }
  | { tag: string, variants: Record<string, Fields> }

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Members<F> = { -readonly [K in keyof F]: Value<F[K]> }
type Value<T> =
  T extends 'U' | 'I' ? bigint :
  T extends 'u16' | 'u32' | 'divisor' | 'number' ? number :
  T extends 'bool' ? boolean :
  T extends 'string' ? string :
  T extends 'project' ? Record<string, Json> :
  T extends 'paths' ? Record<string, string> :
  T extends { list: infer F } ? Value<F>[] :
  T extends { nullable: infer F } ? Value<F> | null :
  T extends { fields: infer F } ? Members<F> :
  T extends { units: readonly (infer S)[], cases: infer F } ?
    S | { [K in keyof F]: Record<K, Value<F[K]>> }[keyof F] :
  T extends { tag: infer D extends string, variants: infer F } ?
    { [K in keyof F]: Record<D, K> & Members<F[K]> }[keyof F] : never

const list = <const T extends Field>(list: T) => ({ list })
const nullable = <const T extends Field>(nullable: T) => ({ nullable })
const object = <const T extends Fields>(fields: T) => ({ fields })
const variants = <const T extends Fields, const S extends string[]>(cases: T, ...units: S) => ({ units, cases })
const choice = <const S extends string[]>(...units: S) => variants({}, ...units)

const mode = choice('viewer', 'inspection')
const format = choice('rgba8', 'working')
const delivery = choice('bytes', 'shared-d3d11', 'shared-iosurface')
const denial = choice('sessions', 'area', 'bytes', 'resource', 'threads', 'refused')
const origin = choice('resolver', 'admission', 'worker', 'decoder', 'renderer', 'output',
  'transport', 'main', 'preload', 'page', 'displayDevice', 'benchmark')
const stageError = choice('overflow', 'extent', 'allocation', 'grant')
const violation = choice('magic', 'version', 'kind', 'flags', 'limit', 'payload', 'json', 'serial', 'seen',
  'feature', 'mode', 'delivery', 'handshake', 'worker', 'direction', 'graph', 'answer', 'credits', 'binding', 'closed')

const decodePath = { tag: 'lane', variants: {
  sw: {}, d3d11va: {}, nvdec: {}, vaapi: { device: 'string' }, videotoolbox: {},
} } as const
const source = object({
  path: 'string', version: nullable('string'), decodePath,
  phase: choice('open', 'seek', 'receive', 'transfer', 'convert', 'ahead', 'prepare'),
  kind: choice('io', 'decode', 'negotiation', 'surface', 'descriptor'), message: 'string',
})
const still = object({
  path: 'string', reason: variants({ io: 'string' }, 'decode', 'format', 'extent', 'colour', 'precision'),
})
const reason = variants({
  refused: variants({ still, other: 'string', picture: object({ key: 'U', reason: 'string' }), absent: object({ key: 'U', layer: 'string', ranges: list(object({ start: 'u32', end: 'u32' })) }), pictureExtent: 'U', missingPictures: list('string') }, 'transport', 'descriptor', 'adapter'),
  invalidStage: stageError, source, admissionDenied: denial, deviceLost: 'string', render: 'string',
  output: variants({ failed: 'string', deviceLost: 'string' }, 'cancelled'),
  host: 'string', protocol: 'string', decoderOwnerLost: 'U', internal: choice('panic', 'state', 'wait'),
}, 'parked', 'replaced', 'shutdown', 'hostGone', 'identityExhausted')

const viewer = {
  outputSet: 'U', width: 'u32', height: 'u32', format: choice('rgba8'), reservationIds: list('U'),
} as const
const outputs = { tag: 'kind', variants: {
  bytes: { ...viewer, alpha: choice('straight'), count: 'u16', bytesPerOutput: 'U' },
  'shared-iosurface': { ...viewer, alpha: choice('premultiplied') },
  'shared-d3d11': { ...viewer, alpha: choice('premultiplied'), adapterLuid: 'string', ownerPid: 'u32', handles: list('U') },
  inspection: { outputSet: 'U', count: 'u16' },
} } as const

const scope = object({ view: 'U', revision: 'U', session: 'U' })
const policy = object({
  pictureLead: 'u32', pictureBehind: 'u32', leadFrames: 'u32', observationExpiryUs: 'U', cutLookaheadUs: 'U',
  decodeAhead: 'bool', prepareNext: 'bool', gpuTimeoutMs: 'u32',
})
const slots = list(object({ slot: 'u32', sourceKind: choice('planes', 'd3d11'), width: 'u32', height: 'u32', codedPixels: 'U', inputBytes: 'U' }))
const clips = list(object({
  clipIndex: 'u32', layerId: 'string', slot: 'u32', mediaId: 'string', path: 'string',
  version: nullable('string'), decodePath, startUs: 'I', endUs: 'I',
}))
const observation = {
  epoch: 'U', sequence: 'U', audibleUs: 'I', playing: 'bool', pageObservedUs: nullable('U'), mainSendUs: nullable('U'),
} as const
const sample = nullable(object({ ...observation, observedUs: 'U' }))
const request = object({ epoch: 'U', index: 'U', positionUs: 'I' })
const publication = object({ ...request.fields, outputSet: 'U', output: 'u16', ticket: 'U' })
const published = {
  scope, publication, observation: sample,
  selections: list(object({
    clipIndex: 'u32', slot: 'u32', owner: 'U', requestedSourceUs: 'I', ptsUs: 'I', durationUs: nullable('I'),
  })),
  timing: object({ copyStartedUs: 'U', copyCompletedUs: 'U', publishedUs: 'U' }),
} as const
const scheduling = object({
  observationsAccepted: 'U', observationsRejected: 'U', observationsCoalesced: 'U', predictionExpiries: 'U',
  predictionResumptions: 'U', discontinuities: 'U', dispatched: 'U', completed: 'U', cancelled: 'U',
  obsoleteCompletions: 'U', lateAtCompletion: 'U', lateWaitingForOutput: 'U', lateDuringCopy: 'U',
  skippedGridFrames: 'U', recoveryEntries: 'U', recoveryExits: 'U', published: 'U',
  firstObservationUs: nullable('U'), firstDispatchUs: nullable('U'), firstCompletionUs: nullable('U'),
  firstPublicationUs: nullable('U'), recoveryStartObservedUs: nullable('U'), recoveryPublicationUs: nullable('U'),
  overflow: 'bool', identityExhausted: 'bool',
})
const decoder = object({
  stillsDecoded: 'U', stillsReused: 'U', opens: 'U', closes: 'U', activeOwners: 'U', peakOwners: 'U',
  seekAttempts: 'U', seekVetoes: 'U', framesDecoded: 'U', aheadIssued: 'U', aheadMatched: 'U',
  aheadCancelled: 'U', aheadFailed: 'U', prepareRequested: 'U', prepareDenied: 'U', prepareOpened: 'U',
  preparePromoted: 'U', prepareCancelled: 'U', prepareFailed: 'U', decodeWaitTotalUs: 'U',
  mutexWaitTotalUs: 'U', drawRecordSubmitTotalUs: 'U', readbackWaitTotalUs: 'U', overflow: 'bool',
})
const counters = object({
  scheduling, decoder, capacityRequests: 'U', capacityDenials: 'U', creditsRetained: 'U', creditsTransferred: 'U',
  creditsGranted: 'U', creditsRetired: 'U', outputCopies: 'U', published: 'U', released: 'U',
  outstandingLeases: 'U', peakOutstandingLeases: 'U', abandonedLeases: 'U', outputStarvedUs: 'U',
  publicationWaitTotalUs: 'U', overflow: 'bool',
})
const limits = object({ maxHeaderBytes: 'u32', maxPayloadBytes: 'U' })
const handshake = { major: 'u16', minor: 'u16', mode, features: list('string'), limits } as const
const frame = object({ x: 'number', y: 'number', width: 'number', height: 'number' })
const grid = object({ num: 'u32', den: 'u32' })
const sequences = list(object({ layerId: 'string', sequence: nullable(object({
  key: 'U', directory: 'string', width: 'u32', height: 'u32', frames: 'u32', grid,
  startUs: object({ num: 'I', den: 'U' }),
  rate: object({ num: 'U', den: 'U' }),
})) }))
const pictures = list(object({ layerId: 'string', picture: nullable(object({ key: 'U', width: 'u32', height: 'u32', frame: nullable(frame) })) }))
const quote = { scope, command: 'U', request: 'U', plan: 'U' } as const
const rejection = { scope, command: 'U', previousSceneUsable: 'bool' } as const

export type Endpoint = 'main' | 'worker'
export const kinds = {
  Hello: [1, 'main', { ...handshake, deliveries: list(delivery) }],
  Stage: [3, 'main', {
    command: 'U', view: 'U', revision: 'U', project: 'project', paths: 'paths',
    pictures, sequences, renderDivisor: 'divisor', delivery, output: format, requireHardware: 'bool', policy,
  }],
  Grant: [4, 'main', {
    ...quote, decoderThreads: 'u32', softwareThreads: 'u32', maxActiveDecoders: 'u32', allowSpare: 'bool',
    retainedCredits: list('U'), fixedReservation: 'U', outputs,
  }],
  DenyPlan: [5, 'main', { ...quote, reason: denial, detail: 'string' }],
  CapacityAnswer: [6, 'main', {
    scope, request: 'U', decision: variants({ granted: list('U'), denied: object({ reason: denial, detail: 'string' }) }),
  }],
  Observe: [7, 'main', { scope, ...observation }],
  Release: [8, 'main', { scope, epoch: 'U', outputSet: 'U', output: 'u16', ticket: 'U' }],
  Park: [9, 'main', { command: 'U', target: variants({ scope, stageCommand: 'U' }) }],
  Fault: [10, 'main', {
    scope: nullable(scope), origin, message: 'string',
    kind: choice('transport', 'protocol', 'deviceLost', 'import', 'delivery', 'presentation', 'host'),
  }],
  Shutdown: [11, 'main', { command: 'U', reason: 'string' }],
  PictureAnswer: [12, 'main', { request: 'U', width: 'u32', height: 'u32', reason: nullable('string') }],
  PictureRequest: [118, 'worker', { scope, request: 'U', key: 'U', width: 'u32', height: 'u32' }],
  PictureReceived: [119, 'worker', { request: 'U' }],
  PictureOwner: [120, 'worker', { request: 'U', scope }],
  HelloAck: [101, 'worker', { ...handshake, delivery }],
  Planned: [103, 'worker', {
    sequences: nullable(object({ pictureLead: 'u32', pictureBehind: 'u32', pictureBytes: 'U',
      layers: list(object({ layerId: 'string', key: 'U', frames: 'u32', width: 'u32', height: 'u32' })) })),
    ...quote, width: 'u32', height: 'u32', rate: grid, durationUs: 'I',
    adapterLuid: nullable('string'),
    output: format, delivery, slots, clips, retained: list(object({ slot: 'u32', owner: 'U', credit: 'U' })),
    sceneBytes: 'U', targetBytes: 'U', candidatePeakBytes: 'U', outputBytes: 'U', readbackBytes: 'U',
    spareBytes: 'U', codedPixels: 'U', preparationPossible: 'bool', requireHardware: 'bool',
  }],
  Capacity: [104, 'worker', { scope, request: 'U', plan: 'U', spare: 'bool', slots }],
  Withdrawn: [105, 'worker', { scope, request: 'U', kind: choice('plan', 'capacity', 'picture') }],
  Retired: [106, 'worker', { scope, credits: list('U'), fixedReservations: list('U') }],
  Ready: [107, 'worker', {
    scope, command: 'U', plan: 'U', outputSet: 'U', outputCount: 'u16', decoderThreads: 'u32', delivery,
  }],
  Picture: [108, 'worker', { ...published, delivery,
    inputs: nullable(object({ drawn: 'u32', hits: 'u32', peak: 'u32', overflow: 'bool',
      arrivals: list(nullable(object({ key: 'U', frame: 'u32', firstUse: 'U', margin: 'I', totalUs: 'U',
        uploadUs: 'U', file: nullable(object({ waitUs: 'U', readUs: 'U' })) }))) })),
  }],
  Inspection: [109, 'worker', published],
  Progress: [110, 'worker', {
    scope, reportSequence: 'U', atUs: 'U', counters, lastObservation: sample, lastPublication: nullable(publication),
  }],
  Refused: [111, 'worker', { ...rejection, reason }],
  Invalid: [112, 'worker', {
    ...rejection, error: variants({ project: 'string', host: 'string', engine: stageError }),
  }],
  Ended: [113, 'worker', {
    scope, command: 'U', origin, reason, secondary: list(reason), terminalUs: 'U', endedUs: 'U', finalCounters: counters,
    lastObservation: sample, lastRequest: nullable(request), lastCompletion: nullable(request),
    lastPublication: nullable(publication), outstanding: object({ leased: 'U', abandoned: 'U' }),
  }],
  Parked: [114, 'worker', { command: 'U', scope, retiredOutputSet: nullable('U') }],
  ProtocolError: [115, 'either', { offendingSerial: nullable('U'), kind: violation, message: 'string', scope: nullable(scope) }],
  SourceFailed: [117, 'worker', { scope, source }],
  Bye: [116, 'worker', {
    command: 'U', reason: 'string', lastSession: nullable('U'), fatal: nullable(reason), reportingFailed: 'bool',
  }],
} as const satisfies Record<string, readonly [number, Endpoint | 'either', Fields]>

export type Kind = keyof typeof kinds
export type From<E extends Endpoint> = {
  [K in Kind]: (typeof kinds)[K][1] extends E | 'either' ? K : never
}[Kind]
export type Body<K extends Kind> = Members<(typeof kinds)[K][2]>
export type Message<K extends Kind = Kind> = { [P in K]: { kind: P, body: Body<P> } }[K]
export type Intent = Message<Exclude<From<'main'>, 'Hello' | 'ProtocolError'>>
export type Header<K extends Kind = Kind> = {
  [P in K]: Message<P> & { worker: bigint } & (P extends 'Hello' | 'HelloAck' ? {} : { serial: bigint, seen: bigint })
}[K]
export type Limits = Value<typeof limits>
export type Scope = Value<typeof scope>
export type Violation = Value<typeof violation>
