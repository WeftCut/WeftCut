// Example projects (ADR 0204): the wire contract between main's example
// service (`main/exampleProjects.ts`) and the renderer. Pure types and
// constants. The packs themselves are content catalog items
// (`content-catalog.ts`, kind `example-project`) under the same ids.

import type { PackRefusal } from './projectPack'

export const EXAMPLE_IDS = ['threads-finished', 'threads-materials'] as const
export type ExampleId = (typeof EXAMPLE_IDS)[number]

export function isExampleId(value: unknown): value is ExampleId {
  return typeof value === 'string' && (EXAMPLE_IDS as readonly string[]).includes(value)
}

/** The walkthrough's place in one example: the step shown last, and whether the
 *  user closed it. */
export interface ExampleWalkthroughState {
  step: number
  closed: boolean
}

/** What app settings keep per example (`example_projects`): the folder the
 *  last unpack made and the pack version it came from. Nothing about an
 *  example is written into the project itself. */
export interface ExampleRecord {
  version: string
  folder: string
  walkthrough?: ExampleWalkthroughState
}

/** One stored record, or null when `value` is not one (a hand edit, a
 *  future shape). */
export function readExampleRecord(value: unknown): ExampleRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.version !== 'string' || v.version === '' || typeof v.folder !== 'string' || v.folder === '') return null
  const record: ExampleRecord = { version: v.version, folder: v.folder }
  const walkthrough = v.walkthrough as Record<string, unknown> | null | undefined
  if (walkthrough && typeof walkthrough === 'object' && Number.isInteger(walkthrough.step) && (walkthrough.step as number) >= 0
    && typeof walkthrough.closed === 'boolean') record.walkthrough = { step: walkthrough.step as number, closed: walkthrough.closed }
  return record
}

/** The stored records by example id, unknown ids and unreadable records
 *  left out; undefined when none is left, so the key stays off disk. */
export function readExampleRecords(value: unknown): Partial<Record<ExampleId, ExampleRecord>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Partial<Record<ExampleId, ExampleRecord>> = {}
  for (const [id, raw] of Object.entries(value)) {
    const record = isExampleId(id) ? readExampleRecord(raw) : null
    if (record) out[id as ExampleId] = record
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Where an example's pack stands on this machine. `cached` is a complete,
 *  verified download; a cancelled download keeps its bytes and reads
 *  `absent` until it resumes. */
export type ExamplePackState =
  | { state: 'absent' }
  | { state: 'queued' }
  | { state: 'downloading'; received: number; total: number }
  | { state: 'cached' }
  | { state: 'error'; message: string }

export interface ExampleStatus {
  id: ExampleId
  /** The pack's pinned size. */
  bytes: number
  pack: ExamplePackState
  /** Recorded folder, only while it still holds a project. */
  folder: string | null
  walkthrough: ExampleWalkthroughState | null
}

/** Why an open did not open anything. */
export type ExampleFailure =
  /** The download failed or was refused; `message` is the downloader's. */
  | { kind: 'download'; message: string }
  /** The cached pack no longer matched its pinned hash, and the fresh
   *  download did not either. */
  | { kind: 'verify' }
  /** The unpack refused before writing (another pack runs, no space, …). */
  | { kind: 'unpack'; refusal: PackRefusal }
  /** The unpack or the open failed; `message` is the error's. */
  | { kind: 'failed'; message: string }

export type ExampleOpenResult =
  | { outcome: 'opened'; dir: string }
  | { outcome: 'cancelled' }
  | { outcome: 'failed'; reason: ExampleFailure }

/** `example_projects_status` → `ExampleStatus[]`, in `EXAMPLE_IDS` order. */
export const EXAMPLE_PROJECTS_STATUS = 'example_projects_status'
/** `example_projects_open` `{ id, fresh }` → `ExampleOpenResult`. Downloads
 *  the pack when needed, then opens the recorded folder, or with `fresh` (or
 *  none recorded) unpacks a new copy and opens that. */
export const EXAMPLE_PROJECTS_OPEN = 'example_projects_open'
/** `example_projects_cancel` `{ id }`: stops the example's download (its
 *  bytes stay for a resume) or its unpack. */
export const EXAMPLE_PROJECTS_CANCEL = 'example_projects_cancel'
/** `example_projects_remove_download` `{ id }`: deletes the cached pack.
 *  Unpacked projects stay. */
export const EXAMPLE_PROJECTS_REMOVE_DOWNLOAD = 'example_projects_remove_download'
/** `example_projects_walkthrough` `{ id, step, closed }`: stores the walkthrough's place
 *  for the recorded folder; a no-op with none recorded. */
export const EXAMPLE_PROJECTS_WALKTHROUGH = 'example_projects_walkthrough'

/** Pushed with `ExampleStatus[]` whenever a pack's download moves or a
 *  record changes. */
export const EXAMPLE_PROJECTS_CHANGED_EVENT = 'example_projects:changed'
