import type { Availability, PageCondition, SlowReason } from '../../../shared/nativeViewer'
import type { HwLaneResolution } from '../../decode-capability'
import type { MediaItem, Project } from '../../state/model'
import type { FileStat } from '../../state/poolFiles'
import type { Body, Scope } from '../wire'
import type { Degradation, Denial, Event, Launch, Spec, Worker } from '../worker'

export interface ProjectSource {
  snapshot(): Project
  subscribe(change: (event: { new_snapshot: Project, replaced?: true }) => void): () => void
}

export type FileFacts = Pick<MediaItem, 'metadata' | 'file_size' | 'file_mtime'>
type EndReason = Body<'Ended'>['reason']
type Refusal = Extract<EndReason, { refused: unknown }>['refused']
type PictureFailure = Extract<Refusal, { picture: unknown }>['picture']
type Reason = EndReason | { refused: { picture: PictureFailure & { layerId: string } } }
type Identity = Pick<Scope, 'view' | 'revision'>
type Failure = Extract<Event, { kind: 'Failure' | 'Exit' | 'Unsent' | 'Invalid' | 'Ended' | 'Refused' }>

export type DocumentEvent =
  | (Identity & (
    | { kind: 'preparing' }
    | { kind: 'staged', degrade?: Degradation }
    | { kind: 'parked', reason: PageCondition | SlowReason }
    | { kind: 'resumed' }
    | { kind: 'serving', scope: Scope, degrade?: Degradation }
    | { kind: 'refused', reason: Reason }
    | { kind: 'denied', reason: Extract<Reason, { admissionDenied: string }>, planDenial?: Denial }
    | { kind: 'failed', cause: Failure | Error }
  ))
  | Extract<Event, { kind: 'Picture' | 'Inspection' | 'Settled' }>

export interface SequencePlan {
  bindings: NonNullable<Spec['sequences']>
  miss(absence: Extract<Refusal, { absent: unknown }>['absent']): void
}

export interface DocumentHost {
  sequences?(layers: import('./project').Projection['motifs'], signal: AbortSignal): Promise<SequencePlan>
  holdPictures?(pictures: NonNullable<Spec['pictures']>): () => void
  pictures?(compositions: import('./project').Projection['compositions'], signal: AbortSignal): Promise<Spec['pictures']>
  mode: Launch['mode']
  delivery: Launch['delivery']
  /** Shared delivery always requires hardware. */
  requireHardware: boolean
  policy: Spec['policy']
  hardwareLimits(): Degradation['limits']
  /** Run after the synchronous project commit, even at zero delay. */
  defer(run: () => void): void
  /** Cheap proxy cache check in the same units as the probe. */
  stat(path: string, signal: AbortSignal): Promise<FileStat | null>
  probe(path: string, signal: AbortSignal): Promise<FileFacts>
  resolve(request: { path: string, classKey: string }, signal: AbortSignal): Promise<HwLaneResolution>
  /** Supply a fresh process identity and forward all supervisor events, including synchronous launch failures. */
  launch(options: Pick<Launch, 'mode' | 'delivery'>, send: (event: Event) => void): Worker
  /** Synchronous, nonthrowing. The recipient owns each forwarded Picture until release(). */
  event(event: DocumentEvent): void
}

export interface DocumentAttachment {
  /** Replaces any previous view. Returns the new view identity. */
  attach(project: ProjectSource): bigint
  detach(): void
  /** Explicit re-entry with the current snapshot. Session hardware failures still apply. */
  reset(): void
  setRenderDivisor(divisor: number): void
  availability(value: Availability): void
  picturesChanged(): void
  pictureRefused(reason: string): void
  capacityChanged(onRetry?: () => void): void
  observe(sample: Parameters<Worker['observe']>[0]): boolean
}
