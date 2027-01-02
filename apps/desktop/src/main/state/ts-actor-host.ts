// apps/desktop/src/main/state/ts-actor-host.ts
import { dirname, resolve as resolvePath } from 'node:path'
import { createActor, type ActorHandle, type ChangeEvent } from './actor'
import type { Actor, EntityRef } from './history'
import { uuidV7Gen } from './ids'
import { blankProject, rootComposition } from './model'
import { buildProjectSummary } from './summary'
import { routeChannel } from './router'
import { CommandFailure } from './errors'
import { createAutosave, type AutosaveController, type AutosaveFs, type AutosaveSaveState } from './autosave'
import { openProject, projectFolderOf, saveProjectAs, newWorkspace, makeEnqueueDerivatives, type WorkspaceNapi, type OrchestratorFs, type MissingMotif, type SchemaUpgradeReport } from './workspace-orchestrator'
import type { RelinkFs, RelinkReport } from './relink'
import { ensureGitignore, packFiles, type ProjectContentFs } from './projectContent'
import { createProjectPacker, type PackNative, type PackSource, type ProjectPacker } from './projectPack'
import { PROJECT_PACK_PROGRESS_EVENT } from '../../shared/projectPack'
import { serializeProjectToJson } from './persistence'
import { currentEditTrace, editTraceId, EDIT_TRACE_ARG, runEditTrace } from '../../shared/editTrace'
import { describeGridRepairs, type GridRepair } from './serialize'
import { AgentActivityService } from '../agent/activity'
import { runTackIpc } from '../agent/tackIpc'
import { tackReviewAt } from '../agent/tackReview'
import { mcpActor } from './mcp-actor'
import { AGENT_VIEW_EVENT } from '../../shared/agent-activity'
import { PROJECT_OPENED_EVENT, type ProjectOpenOutcome, type ProjectOpenedPayload } from '../../shared/project-events'
import { SAVE_STATUS_EVENT, type SaveStatus } from '../../shared/save-status'
import { PUBLICATION_BASE_ARG, type ProjectVersion, type ProjectPublication, type PublishedResult } from '../../shared/projectPublication'
import { createPublicationAnswers } from './publicationAnswers'
import { REVIEW_CHANGED_EVENT, type ReviewActivityArgs, type ReviewActivityView, type ReviewActionArgs, type ReviewActionResult, type ReviewChangedPayload, type ReviewSeenArgs, type ReviewVersion, type ReviewView, type ReviewViewArgs, type ReviewViewUnchanged } from '../../shared/review'
import { markStructure } from './playbackComparison'
import { runHybrid, type ComputeNapi, type HybridDeps } from './hybrids'
import { recoverInterruptedImports } from './importRecovery'
import { fillMediaLevels } from './mediaLevels'
import { captureImportSession, createMediaImporter, untilAborted, type MediaImporter } from './mediaImport'
import type { ImportCopies } from './importCopies'
import { createPoolFiles, type PoolFiles, type PoolFilesFs } from './poolFiles'
import { BUILTIN_MANIFESTS, type Manifest } from '../../shared/motifs/catalog'
import { libraryHost, type ProjectMotifs, type UnavailableMotif } from '../../shared/motifs/projectMotifs'
import type { Trash, UserMotifStore } from '../motif/store'
import { runMotifTool } from '../motif/motifTools'
import { legacyMigration } from '../motif/legacyResolve'
import { copyProjectMotifs } from '../motif/projectCopy'
import type { BuiltinMotif } from '../motif/authoring'
import type { MotifResolver } from '../motif/resolver'
import { libraryPackage, libraryPackageOfLineage, type MotifState, type ProjectMotifStore } from '../motif/projectStore'
import { ProjectMotifRecords, projectMotifAccess } from '../motif/projectRecords'
import { ALL_TRUSTED, effectiveState, type MotifTrust, type ProjectTrustState, type ProjectTrustView } from '../motif/trust'
import { motifTrustSummary } from '../motif/trustSummary'
import { revisionConflict } from '../motif/refusal'
import type { MediaItem } from './model'
import type { AppSettingsStore } from '../app-settings'
import type { AppSettingsPatch } from '../../shared/app-settings'
import type { ViewStateStore } from '../view-state'
import { viewStateDefaults, type ViewState } from '../../shared/view-state'
import type { ExportSettingsStore } from '../export-settings'
import type { KeybindingsStore } from '../keybindings'
import type { RecentsStore } from '../recents'
import { tasteView } from '../taste/view'
import { collectExtendedStyle, styleOutsideProject } from '../taste/projectStyles'
import { portabilityReport } from './portability'
import type { PortabilityReport } from '../../shared/portability'
import { trashUntrackedMotifFolder } from './untrackedMotifFolder'
import { AuditStore } from '../lint/audits'
import { playheadView } from '../mcp/playheadView'
import type { WorkspaceStore } from '../workspace'
import { ExportJobError } from '../exportJobs'
import type { PathPlatform } from './projectPathNative'
import type { ProjectFontStore } from '../fonts/projectFonts'
import type { MissingFontUse } from '../fonts/uses'

/** What the host asks of the project font store. */
export type ProjectFontsHost = Pick<ProjectFontStore, 'drain' | 'collectNow' | 'projectChanged' | 'published' | 'missing' | 'uncarried' | 'view' | 'motifFolderChanged'>

export interface TsActorHostDeps {
  exportJobs?: import("../exportJobs").ExportJobs
  /** Where style packages live. Absent (tests) → no taste view. */
  styleDirs?: import("../taste/view").StyleDirs
  /** Ask the editor window where the user is (`mcp/playheadView.ts`). Absent
   *  (tests, no window) → `project://playhead` refuses as not ready. */
  readEditorPlayhead?: () => Promise<import("../../shared/editorPlayhead").EditorPlayheadReport>
  /** Ask the editor window about its own interface (`mcp/editorUi.ts`).
   *  Absent (tests, no window) → `project://ui` and `show_walkthrough` refuse
   *  as not ready. */
  editorUi?: import("../mcp/editorUi").EditorUiHost
  /** The font catalog's families (project `Fonts/` and system), lowercased;
   *  null until the system scan lands. The taste view tells which of a style
   *  slot's families resolve against it. */
  fontFamilies?: () => ReadonlySet<string> | null
  /** The open project's font collector (fonts/projectFonts.ts). Absent
   *  (tests) → nothing is collected and no font is reported missing. */
  fonts?: ProjectFontsHost
  /** The clip-compute job registry (ADR 0121). Absent → plain calls. */
  computeJobs?: import("../compute/jobs").ComputeJobs
  beginImport?: HybridDeps['beginImport']
  onWorkspaceChanging?: () => void
  onWorkspaceOpened?: () => void
  /** mainWindow.webContents.send('evt:'+event, payload) */
  send: (event: string, payload: unknown) => void
  /** notifications/resources/list_changed to every MCP session: the pool's
   *  files or their names changed, and with them the `media://{id}` list; or a
   *  Motif publication was proposed, approved or rejected (`motifs://current`). */
  mcpResourcesChanged?: () => void
  /** Stats of the pool's files (poolFiles.ts) — node:fs in production. */
  poolFs: PoolFilesFs
  /** Combined OrchestratorFs & AutosaveFs adapter — node:fs in production, in-memory in tests. */
  fs: OrchestratorFs & AutosaveFs
  /** Directory-scan/stat/rename shell for the open-time media relink self-heal
   *  (relink.ts). Optional → openProject skips healing when omitted (tests). */
  relinkFs?: RelinkFs
  /** Whose path rules place the media in a project folder: the host's by
   *  default; tests standing in for another OS name it. */
  platform?: PathPlatform
  /** `installFolder()`: no project folder is made inside it. Null or absent
   *  (tests, unpackaged) → nothing is refused. */
  installFolder?: string | null
  /** node:fs/promises — Save As copies the project content through it, and an
   *  upgrade's planned file moves run through it. Optional → neither happens
   *  (tests). */
  contentFs?: ProjectContentFs
  /** node:path.join — injected for testability. */
  join: (...parts: string[]) => string
  /** The backend's pack commands and job cancel (projectPack.ts). Absent
   *  (tests) → Pack project and unpack refuse. */
  packNative?: PackNative
  /** Bytes free for new files in a folder (`fs.statfs`): an unpack refuses
   *  a parent without room for the pack. */
  freeBytes?: (dir: string) => Promise<number>
  /** The app's version, written into each pack's manifest. */
  appVersion?: string
  /** Backend napi facade for workspace bookkeeping. */
  napi: WorkspaceNapi
  /** Rust compute facade for the native-compute → TS-write hybrids. */
  compute: ComputeNapi
  /** Queue the background workspace-copy job (Backend.enqueueWorkspaceCopy). */
  enqueueWorkspaceCopy: (mediaId: string, sourcePath: string) => Promise<string | null | void>
  /** The workspace copies still queued or running (importCopies.ts), which a
   *  pack waits for. Absent (tests): a pack waits only for the imports in
   *  this host. */
  importCopies?: Pick<ImportCopies, 'settled'>
  /** node:fs readFile (utf8) — for the subtitle hybrid. */
  readFile: (p: string) => string
  /** node:fs stat folded to `PathFacts` — `import_media` refuses on it before any write. */
  statPath: HybridDeps['statPath']
  /** node:fs realpath — an import of a file the pool already holds answers that item. */
  realPath?: HybridDeps['realPath']
  /** node:fs stat identity — whether two import paths name one file. */
  fileKey?: HybridDeps['fileKey']
  /** Draws an imported SVG to a PNG (svgRaster.ts). Optional → SVGs are refused. */
  rasterizeSvg?: HybridDeps['rasterizeSvg']
  /** Current workspace directory (cached from backend). Null before first open/newWorkspace. */
  workspaceDir: () => string | null
  /** Emit a diagnostic LogBus pin-row via the Rust log surface.
   *  Optional → no-op when omitted (tests that do not care about logging).
   *  Must never throw — wrap call sites in try/catch; a failing emit must not abort the mutation. */
  emitLog?: (entry: {
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error'
    category: { kind: 'Project' | 'Mcp' | 'System' | string; name?: string }
    source: { kind: 'User' } | { kind: 'Agent'; client: string } | { kind: 'System' }
    message: string
    i18n_key?: string
    i18n_args?: Record<string, unknown>
    details?: Record<string, unknown>
  }) => void
  /** What every `motif://` host serves, its project following the open
   *  workspace: the actor reads and places the project's Motifs through
   *  `project()`, the one store whose revision listeners hear everything.
   *  Absent (tests) → no Motif folder is readable. */
  motifResolver?: MotifResolver
  /** Which project Motif revisions may run on this machine, and the user's
   *  trust of the open project's folder (`trust_project`, `untrust_project`,
   *  `dismiss_project_trust`; ADR 0182); the resolver gates rendering on the
   *  same record. Absent (tests) → every revision is trusted, the summary
   *  answers an untrusted project with nothing to trust, and the other
   *  project trust channels refuse. */
  motifTrust?: Pick<MotifTrust, 'trusted' | 'projectState' | 'trustProject' | 'untrustProject' | 'dismissProject' | 'carryProject'>
  /** The user stopped trusting the open project: what was let render while
   *  it was trusted stops (`MotifCapturer.trustRevoked`). */
  onTrustRevoked?: () => void
  /** Makes the open project's `Motifs/` watcher tell Motif `id`'s next
   *  change even when it ends in the state last told
   *  (`ProjectMotifWatcher.forget`). Absent (tests) → nothing watches. */
  rewatchProjectMotif?: (id: string) => void
  /** On-disk user Motif store (the TS authoring/read/install surface).
   *  Optional → guard in runMotif throws if absent. Tests that don't exercise
   *  motif tools omit this so they don't need a real temp-dir store. */
  motifStore?: UserMotifStore
  /** Moves a folder to the system trash (`shell.trashItem`). Absent → the
   *  portability check's folder cleanup refuses: nothing is removed for good. */
  trash?: Trash
  /** Built-in Motifs ({id, manifest, html}), loaded once at boot from the
   *  relocated served assets. Empty in tests that don't exercise built-ins.
   *  Optional — defaults to [] when absent. */
  motifBuiltins?: BuiltinMotif[]
  /** App-level prefs store (config-dir JSON, owned in TS main). Optional → the
   *  'appSettings' route throws if a renderer hits it without one wired. */
  appSettings?: AppSettingsStore
  /** Per-workspace view.json store (owned in TS main). Optional → the
   *  'viewState' route throws if a renderer hits it without one wired. */
  viewState?: ViewStateStore
  /** Per-workspace export.json store (owned in TS main, opaque value). Optional → the
   *  'exportSettings' route throws if a renderer hits it without one wired. */
  exportSettings?: ExportSettingsStore
  /** Per-user keybinding overrides (config-dir JSON, owned in TS main). Optional → the
   *  'keybindings' route throws if a renderer hits it without one wired. */
  keybindings?: KeybindingsStore
  /** Recent-projects list + startup prefs (config-dir JSON, owned in TS main). Optional → the
   *  'recents' route throws if a renderer hits it without one wired. */
  recents?: RecentsStore
  /** App-level Workspace document (Dock arrangement; config-dir JSON, owned in TS
   *  main). Optional → the 'workspace' route throws if a renderer hits it without
   *  one wired. */
  workspace?: WorkspaceStore
}

interface PersistenceHandlers {
  /** `keepIfOpen`: the folder already open is left as it is rather than
   *  reloaded from disk. */
  open: (path: string, keepIfOpen?: boolean) => Promise<ProjectOpenOutcome>
  saveAs: (dir: string) => Promise<void>
  newWorkspace: (args: { parentFolder: string; name: string; width: number; height: number; fpsNum: number; fpsDen: number }) => Promise<string>
  save: () => Promise<void>
  close: () => Promise<void>
}

/** The project the USER has open: set where the UI's Open / New / Save As
 *  land, cleared by Close. Not the workspace slot — that is set before a
 *  failed open's swap and survives Close — and not the actor's state, which
 *  always holds a project (a startup placeholder, or the one just closed). */
export interface OpenedProject { dir: string }

/** What the MCP session view says about projects: the one open (its name read
 *  from the actor, so a rename cannot go stale) and where one can come from. */
export interface ProjectStatus {
  /** `trusted`: whether the user trusts the project's folder on this
   *  machine, so its Motifs run (ADR 0182). */
  project: { name: string; dir: string; trusted: boolean } | null
  /** The Recents list, newest first — what the start screen shows. */
  recent_projects: Array<{ name: string; path: string }>
  /** Where the New Project dialog would create one. */
  default_parent_folder: string | null
}

/** What an agent's open / create answers: the project now open, and the one
 *  it replaced (flushed to disk first), if any. */
/** `already_open`: `open_project` named the folder already open, so nothing
 *  was flushed or reloaded and the undo history stands. */
export interface ProjectOpened { name: string; dir: string; replaced: string | null; already_open?: boolean }

export interface TsActorHost {
  exportJobs?: import("../exportJobs").ExportJobs
  computeJobs?: import("../compute/jobs").ComputeJobs
  projectOperationPending?: () => boolean
  actor: ActorHandle
  agent: AgentActivityService
  /** The project the user has open, or null on the start screen. What the MCP
   *  surface gates project work on (`server.ts`). */
  openedProject: () => OpenedProject | null
  projectStatus: () => ProjectStatus
  /** The open project's merged style tokens (`project://taste`); the default
   *  style alone on the start screen. Read fresh: TASTE.md is the user's file. */
  taste?: () => import("../taste/view").TasteView
  /** `project://playhead`: the editor's view at this moment, with what lies
   *  under the playhead read from the project as it stands after the answer. */
  playhead?: () => Promise<Record<string, unknown>>
  /** `project://ui` and `show_walkthrough`: answered by the editor window. */
  editorUi?: import("../mcp/editorUi").EditorUiHost
  /** The last `check_composition` result per composition, for freshness. */
  audits: import("../lint/audits").AuditStore
  /** MCP's `open_project` / `create_project`: the start screen's Open and New,
   *  plus the event that brings the editor along. A `WorkspaceFailure` throws
   *  through untouched, leaving the open record as it was. */
  projects: {
    /** True once `shutdown` ran: an agent cannot open anything while the app
     *  quits. */
    shuttingDown: () => boolean
    open: (dir: string) => Promise<ProjectOpened>
    create: (args: { parentFolder: string; name: string; width: number; height: number; fpsNum: number; fpsDen: number }) => Promise<ProjectOpened>
  }
  handleInvoke: (channel: string, args: Record<string, unknown>) => Promise<unknown>
  /** Full published view; reads during replacement retain the last settled view. */
  publication: () => ProjectPublication<ReturnType<typeof buildProjectSummary>>
  /** The Review view (ADR 0115) against the published project — what
   *  `review_view` serves. Empty while no project is
   *  open. */
  reviewView: () => ReviewView
  /** Preserve the raw operation result and add a renderer-only view barrier. */
  published: <T>(run: () => Promise<T>) => Promise<PublishedResult<T>>
  /** Host-level MCP call: delegates to actor.mcpCall, then emits the appropriate
   *  LogBus pin-row for restore_checkpoint / create_checkpoint / begin_agent_session on success.
   *  The emit is best-effort (try/catch) and never blocks or fails the call.
   *  server.ts calls this instead of actor.mcpCall directly for the 'ts' route. */
  mcpCall: (name: string, argsJson: string, client?: string) => import('./mcp-commands.js').McpCallResult
  /** Hybrid deps (native-compute → TS-write). Exposed so the MCP host's hybrid
   *  branch can `runHybrid(name, args, tsHost.hybridDeps)` (server.ts). */
  hybridDeps: HybridDeps
  /** The host's one importer: the renderer's and every agent's imports of the
   *  same file join through it (server.ts passes the agent as `by`). */
  mediaImporter: MediaImporter
  /** What the disk holds for each pool item, as the summary shows it.
   *  Readers of a source's bytes settle it first (ADR 0153); a change found
   *  by a refresh, recheck or settle republishes. */
  poolFiles: PoolFiles
  /** Host-level Motif tool dispatch (catalog read + authoring + install). Both
   *  the renderer `handleInvoke('motif')` and the MCP `route==='motif'` path
   *  use it; `by` attributes the call's project commits (the MCP caller's
   *  agent), the instance actor without it. */
  motifTool: (name: string, args: Record<string, unknown>, by?: Actor) => unknown
  /** The open project's Motifs that cannot render, by id: a folder that is
   *  gone, whose files make no package, or whose revision is not trusted on
   *  this machine. Empty with no project open. */
  unavailableMotifs: () => UnavailableMotif[]
  /** Families the open project asks for that resolve nowhere, on this
   *  machine as on any other (`project://session` `fonts.missing`). Empty
   *  with no project open. */
  missingFonts?: () => MissingFontUse[]
  /** What the open project still needs from outside its folder
   *  (`project://portability`, `state/portability.ts`), as the folder stands:
   *  it copies nothing. Null with no project open. */
  portability: () => PortabilityReport | null
  /** Pack project and unpack; null without `packNative`. Main
   *  feeds it the backend's `project_pack:progress` events. */
  packer: ProjectPacker | null
  /** The open project's `Motifs/<id>/` changed on disk (`watchProjectMotifs`):
   *  a new revision of a Motif the project records becomes a recorded edit
   *  (`ProjectMotifRecords.folderChanged`). */
  motifFolderChanged: (id: string, state: MotifState) => void
  /** The quit path's close: nothing can be opened from the call on, the
   *  project is flushed, and a write after the flush is refused instead of
   *  answered and then lost. A failed flush rejects with the project, and
   *  every service working for it, as they were. */
  shutdown: () => Promise<void>
  /** The quit path's "Quit without saving", after `shutdown` failed: the gate
   *  shuts as in `shutdown` and nothing more is written. */
  abandon: () => void
  /** Edits not on disk yet. */
  hasUnsavedEdits: () => boolean
  /** Writes the open project's unsaved edits before returning, for the one
   *  caller that cannot await (sessionEnd.ts). A failed write throws. Writes
   *  nothing with no project open, and nothing while a replacement is in
   *  flight: its own flush has run, and until it settles the folder and the
   *  project in memory need not be the same project. */
  saveNow: () => void
  start: () => void
  stop: () => void
}

/** Mints the `project:changed` wire payload the renderer reads. `affected`
 *  carries the refs themselves, so a reader decides from the ids whether an
 *  edit touched what it shows, which a count cannot tell it. */
export function mapChangeEvent(e: ChangeEvent): { op_id: string; actor_kind: 'user' | 'agent'; client: string | null; summary: string; timestamp: string; affected: EntityRef[] } {
  const actor_kind = e.actor.kind === 'Agent' ? 'agent' : 'user'
  const client = e.actor.kind === 'Agent' ? e.actor.client : null
  return { op_id: e.op_id, actor_kind, client, summary: e.summary, timestamp: e.timestamp, affected: e.affected }
}

/** The upgrade row's clause for missing Motifs an older release's draft can
 *  restore: which (the row already lists every missing one), where the
 *  drafts are, and how. Empty when none can. */
function restorableDrafts(missing: readonly MissingMotif[]): string {
  const drafts = missing.filter((m) => m.draft !== undefined)
  if (drafts.length === 0) return ''
  const which = drafts.length < missing.length ? drafts.map((m) => m.id).join(', ') : missing.length === 1 ? 'it' : 'them'
  return `; an earlier version's drafts of ${which} are in ${dirname(drafts[0]!.draft!)}:` +
    " copying a draft's folder into the project's Motifs folder while the project is open restores that Motif"
}

/** `n` and the noun in the number `n` takes. */
const counted = (n: number, one: string, other: string): string => `${n} ${n === 1 ? one : other}`

/** The status-log lines a project open writes when it relinked, repaired or
 *  upgraded what it read. These rows carry no `i18n_key`, so the English here
 *  is what the status bar and the log show. */
export const openReportMessage = {
  relinked: (n: number) => `Relinked ${counted(n, 'media file', 'media files')} by content`,
  missing: (n: number) => `${counted(n, 'media file', 'media files')} missing from the workspace`,
  gridRepaired: (n: number) => `Repaired ${counted(n, 'timeline field', 'timeline fields')} on load`,
  schemaUpgraded: (report: SchemaUpgradeReport) =>
    `Project upgraded from schema v${report.from} to v${report.to}; the original is kept as ${report.backupFile}` +
    (report.bakedPositions?.length ? `; ${counted(report.bakedPositions.length, 'clip', 'clips')} converted to frame-sampled position keys. Existing frame appearance is preserved; interpolation between samples and future retiming may differ.` : '') +
    (report.missingMotifs?.length ? `; ${counted(report.missingMotifs.length, 'Motif', 'Motifs')} could not be copied into the project's Motifs folder: ${report.missingMotifs.map(m => m.id).join(', ')}` : '') +
    restorableDrafts(report.missingMotifs ?? []) +
    (report.missingMedia?.length ? `; ${counted(report.missingMedia.length, 'media file', 'media files')} could not be copied into the project folder: ${report.missingMedia.map(m => m.path).join(', ')}` : ''),
}

/** The renderer's project trust channels (router `MOTIF_CHANNELS`, ADR 0182).
 *  They change this machine's record, never the project. */
const PROJECT_TRUST_CHANNELS = ['project_trust_summary', 'trust_project', 'untrust_project', 'dismiss_project_trust']

/** The last segment of a folder path, either separator. */
function folderName(dir: string): string {
  return dir.slice(Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\')) + 1)
}

/** Whether two Motif tables hold the same entries. */
function sameMotifTable(a: Readonly<ProjectMotifs>, b: Readonly<ProjectMotifs>): boolean {
  const ids = Object.keys(a)
  return ids.length === Object.keys(b).length && ids.every((id) => Object.hasOwn(b, id) && JSON.stringify(a[id]) === JSON.stringify(b[id]))
}

/** The pool as `resources/list` names it (`mediaResourceDefs`): ids, labels
 *  and paths, so a change to any of them is a change to the list. */
function mediaListKey(pool: Record<string, MediaItem>): string {
  return JSON.stringify(Object.values(pool).map((m) => [m.id, m.label, m.path_abs, m.path_rel]))
}

export function createTsActorHost(deps: TsActorHostDeps): TsActorHost {
  // Single shared idGen: used for blankProject, createActor, and orchestratorDeps.
  const idGen = uuidV7Gen()
  const store = deps.motifStore
  const builtins = deps.motifBuiltins ?? []
  const resolver = deps.motifResolver
  const projectMotifs = () => resolver?.project() ?? null
  const motifs = projectMotifAccess(projectMotifs, (id) => store ? libraryPackage(store, builtins, id) : null)
  /** A Motif a style names (TASTE.md `motifs`) is one to place: the library's. */
  const libraryManifest = (id: string): Manifest | null =>
    resolver ? resolver.resolve(libraryHost(id)).manifest : BUILTIN_MANIFESTS.get(id) ?? null
  /** A Motif a layer names: the project's own. */
  const projectManifest = (id: string): Manifest | null =>
    Object.hasOwn(actor.snapshot().motifs, id) ? motifs.manifest(id) : null
  const actor = createActor({
    assertWritable: () => {
      deps.exportJobs?.assertWritable()
      if (replacing && !swapping) throw new ExportJobError('project_busy', 'Wait for the project operation to finish')
    },
    initial: blankProject(idGen, 'untitled'), idGen, clock: () => new Date().toISOString(), motifs,
    autoDeleteEmptyTracks: () => deps.appSettings?.get().auto_delete_empty_tracks ?? true,
    defaultTextFont: () => deps.appSettings?.get().default_text_font,
    // Read at each creation, so an edit to TASTE.md reaches the next layer
    // without a reload. `opened` is assigned below; this runs only later.
    tasteTokens: () => { void collectStyle(); return deps.styleDirs ? tasteView(deps.styleDirs, opened?.dir ?? null, { motif: libraryManifest }).tokens : null },
    // Reconcile-dropped-transition rows ride the same log_emit seam as the
    // relink/checkpoint pin-rows.
    emitLog: (entry) => { try { deps.emitLog?.(entry) } catch (err) { console.warn('[ts-actor-host] emitLog failed (actor)', err) } },
  })
  let emitting = false
  let publicationVersion: ProjectVersion = { session: 0, revision: 0 }
  let publishedProject: ReturnType<ActorHandle['snapshot']> | null = null
  let publishedHistory = actor.historyStatus()
  let publishedDir: string | null = null
  /** A workspace replacement is under way, from the flush that saved the
   *  outgoing project to the end of the swap. Every write is refused then
   *  (`assertWritable`): one landing after the flush would be dropped by the
   *  swap, or written into a project already closed. */
  let replacing = false
  /** The swap itself: the one write `replacing` admits. */
  let swapping = false
  let replacementOccurred = false
  let deferredChange: { event: ChangeEvent; traceId?: string } | null = null
  const agent = new AgentActivityService(actor, deps.send)
  // Subscribed before the publication below, so a state taken from history
  // has its Motif folders put back before anyone reads them.
  const motifRecords = new ProjectMotifRecords({
    actor, project: projectMotifs,
    libraryOfLineage: (uid) => store ? libraryPackageOfLineage(store, builtins, uid) : null,
    rewatch: (id) => deps.rewatchProjectMotif?.(id),
    warn: (message, details) => {
      try { deps.emitLog?.({ level: 'warn', category: { kind: 'Project' }, source: { kind: 'System' }, message, details: { kind: 'ProjectMotifs', ...details } }) }
      catch (err) { console.warn('[ts-actor-host] emitLog failed (project Motifs)', err) }
    },
    projectTrusted: () => resolver?.projectFolderTrusted() ?? false,
    // Info, never the bell: a trusted project's Motifs run without asking.
    changedWhileClosed: (ids) => {
      try {
        deps.emitLog?.({
          level: 'info', category: { kind: 'Project' }, source: { kind: 'System' },
          message: `Motifs changed while WeftCut was closed: ${ids.join(', ')}`,
          i18n_key: 'log.motifs_changed_while_closed', i18n_args: { count: ids.length, ids: ids.join(', ') },
          details: { kind: 'TrustedMotifsChangedWhileClosed', motif_ids: [...ids] },
        })
      } catch (err) { console.warn('[ts-actor-host] emitLog failed (trusted Motifs changed)', err) }
    },
  })

  let saveStatus: SaveStatus = { state: 'ok', revision: 0 }
  /** Publishes autosave's state, and logs the transitions a user would look
   *  for in the log: failing once, and recovered once. A reset is a different
   *  project, not a recovery, and lands in that project's log, so it logs nothing. */
  const onSaveState = (state: AutosaveSaveState): void => {
    const wasFailing = saveStatus.state === 'failing'
    const revision = saveStatus.revision + 1
    saveStatus = state.kind === 'ok' ? { state: 'ok', revision } : {
      state: 'failing', revision, since: state.since.toISOString(), last_saved_at: state.lastSavedAt?.toISOString() ?? null,
      code: state.code, path: state.path, dir: state.dir,
    }
    if (emitting) {
      try { deps.send(SAVE_STATUS_EVENT, saveStatus) }
      catch (error) { console.warn('[ts-actor-host] save status notification failed', error) }
    }
    try {
      if (state.kind === 'failing' && !wasFailing) {
        deps.emitLog?.({
          level: 'warn', category: { kind: 'Project' }, source: { kind: 'System' },
          message: 'Save failed: project.wcpr cannot be written', i18n_key: 'log.save_failing',
          details: { kind: 'SaveFailing', code: state.code, path: state.path, since: state.since.toISOString(),
            last_saved_at: state.lastSavedAt?.toISOString() ?? null },
        })
      } else if (state.kind === 'ok' && state.cause === 'saved' && wasFailing) {
        deps.emitLog?.({
          level: 'info', category: { kind: 'Project' }, source: { kind: 'System' },
          message: 'Project saved again', i18n_key: 'log.save_recovered', details: { kind: 'SaveRecovered' },
        })
      }
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (save status)', err) }
  }
  const autosave: AutosaveController = createAutosave({
    actor,
    fs: deps.fs,
    workspaceDir: deps.workspaceDir,
    join: deps.join,
    serialize: serializeProjectToJson,
    onSaveState,
  })

  let importGeneration = 0
  let workspaceTransitions = 0
  // An item whose bytes must be read first is enqueued after the read, and
  // only into the project it was read for.
  const enqueuePreparedDerivatives = makeEnqueueDerivatives(deps.napi, async (item) => {
    const assertCurrent = captureImportSession(hybridDeps)
    const holds = (await poolFiles.settle(item)) === 'present'
    assertCurrent()
    return holds ? actor.snapshot().media_pool[item.id] ?? null : null
  })
  // The open's recovery pass, which a pack waits for: it queues the copy of
  // every file still outside the folder.
  let recovery: Promise<void> = Promise.resolve()
  const enqueueDerivatives = (project: import('./model').Project): void => {
    enqueuePreparedDerivatives(project)
    const holds = async (item: import('./model').MediaItem): Promise<boolean> => (await poolFiles.settle(item)) === 'present'
    recovery = recoverInterruptedImports(hybridDeps, (mediaId, error) => {
      deps.emitLog?.({ level: 'error', category: { kind: 'Import' }, source: { kind: 'System' },
        message: `Import recovery failed: ${String(error)}`, details: { media_id: mediaId } })
    }, holds).catch(error => { console.warn('[media] import recovery stopped', error) })
    // After the recovery, so an item it has just hashed is probed for its
    // level in the same open; a pack does not wait for this.
    void recovery
      .then(() => fillMediaLevels(hybridDeps, (mediaId, error) => { console.warn('[media] level probe failed', mediaId, error) }, holds))
      .catch(error => { console.warn('[media] level fill stopped', error) })
  }
  // Open-time relink self-heal: content identity comes from the same BLAKE3
  // napi the import hash pass uses; the report lands as a status-log row.
  const onRelink = (report: RelinkReport): void => {
    try {
      if (report.healed.length > 0) {
        deps.emitLog?.({
          level: 'info',
          category: { kind: 'Project' },
          source: { kind: 'System' },
          message: openReportMessage.relinked(report.healed.length),
          details: { kind: 'Relink', healed: report.healed },
        })
      }
      if (report.missing.length > 0) {
        deps.emitLog?.({
          level: 'warn',
          category: { kind: 'Project' },
          source: { kind: 'System' },
          message: openReportMessage.missing(report.missing.length),
          details: { kind: 'Relink', missing: report.missing },
        })
      }
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (relink)', err) }
  }
  // Load-time grid repair: `parseProject` pulls legacy off-grid geometry onto its
  // lattice, lifts a negative start and separates clips that overlap with no
  // transition, so an older project OPENS instead of failing the backstop that
  // `replaceState` shares with every mutation. The repair
  // rewrites the user's timeline, so `warn`, not `info` — the failure mode worth
  // designing against is a migration nobody was told about. Best-effort, like relink.
  const onGridRepair = (repairs: readonly GridRepair[]): void => {
    try {
      deps.emitLog?.({
        level: 'warn',
        category: { kind: 'Project' },
        source: { kind: 'System' },
        message: openReportMessage.gridRepaired(repairs.length),
        details: { kind: 'GridRepair', repairs: repairs.map((r) => ({ ...r })), summary: describeGridRepairs(repairs) },
      })
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (grid repair)', err) }
  }
  // Load-time schema upgrade: the migration chain moved an older project file
  // forward (migrate.ts). `warn` for the same reason as the grid repair — what the
  // next save writes is no longer what was opened — and the row names the
  // verified backup and every clip whose position was baked.
  const onSchemaUpgrade = (report: SchemaUpgradeReport): void => {
    try {
      deps.emitLog?.({
        level: 'warn',
        category: { kind: 'Project' },
        source: { kind: 'System' },
        message: openReportMessage.schemaUpgraded(report),
        details: { kind: 'SchemaUpgrade', from: report.from, to: report.to, backup: report.backupFile,
          ...(report.bakedPositions?.length ? { bakedPositions: report.bakedPositions } : {}),
          ...(report.missingMotifs?.length ? { missingMotifs: report.missingMotifs } : {}),
          ...(report.missingMedia?.length ? { missingMedia: report.missingMedia } : {}) },
      })
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (schema upgrade)', err) }
  }
  const relink = deps.relinkFs
    ? { fs: deps.relinkFs, hashFile: (p: string) => deps.compute.hashMediaSource(p), platform: deps.platform }
    : undefined
  // Without a store the upgrade sizes Motifs from the built-ins and copies none.
  // Its copies are heard where the open project's revisions are (Motif trust).
  const { migration, placeMigratedMotifs, legacyDraft } = store && deps.motifBuiltins
    ? legacyMigration(store, deps.motifBuiltins, (project) => resolver?.hear(project))
    : { migration: () => ({ motifSize: (id: string, version: number) => {
      const manifest = BUILTIN_MANIFESTS.get(id)
      return manifest?.version === version ? manifest.size : null
    } }), placeMigratedMotifs: undefined, legacyDraft: undefined }
  const swapActor: Pick<ActorHandle, 'replaceState' | 'snapshot' | 'dispatch'> = {
    snapshot: () => actor.snapshot(),
    dispatch: (channel, args, by) => actor.dispatch(channel, args, by),
    replaceState: (next) => {
      swapping = true
      try { actor.replaceState(next) } finally { swapping = false }
    },
  }
  const orchestratorDeps = { actor: swapActor, napi: deps.napi, fs: deps.fs, join: deps.join, idGen, enqueueDerivatives, relink, onRelink, onGridRepair, onSchemaUpgrade, migration, placeMigratedMotifs, legacyDraft, copyMotifs: copyProjectMotifs, carryTrust: deps.motifTrust ? (from: string, to: string) => deps.motifTrust!.carryProject(from, to) : undefined, contentFs: deps.contentFs, platform: deps.platform, installFolder: deps.installFolder }

  // Hybrid orchestrator deps (native-compute → TS-write). enqueueDerivatives here
  // takes the inserted ITEMS (vs the orchestrator's whole-Project variant) and
  // hands them straight to the Backend's open-time job re-fan-out napi.
  const hybridDeps: HybridDeps = {
    beginImport: deps.beginImport,
    actor,
    compute: deps.compute,
    enqueueDerivatives: async (items) => { await deps.napi.enqueueJobsForMedia(JSON.stringify(items)) },
    enqueueWorkspaceCopy: deps.enqueueWorkspaceCopy,
    workspaceDir: deps.workspaceDir,
    importGeneration: () => importGeneration,
    canImport: () => workspaceTransitions === 0,
    readFile: deps.readFile,
    statPath: deps.statPath,
    realPath: deps.realPath,
    fileKey: deps.fileKey,
    rasterizeSvg: deps.rasterizeSvg,
    snapshotComposition: () => rootComposition(actor.snapshot()),
  }
  const mediaImporter = createMediaImporter(hybridDeps)

  // What the disk holds for each pool item (ADR 0153), read once per item
  // object and cached; see poolFiles.ts for what reads it again.
  const poolFiles: PoolFiles = createPoolFiles({
    stat: (p) => deps.poolFs.stat(p),
    statAsync: (p) => deps.poolFs.statAsync(p),
    hash: (p) => deps.compute.hashMediaSource(p),
    confirmed: (item, mtimeSecs) => {
      const now = actor.snapshot().media_pool[item.id]
      if (!now || now.path_abs !== item.path_abs || now.file_hash_blake3 !== item.file_hash_blake3) return
      actor.dispatch('set_media_workspace_paths', { media: item.id, paths: {
        path_abs: now.path_abs, path_rel: now.path_rel, file_hash_blake3: now.file_hash_blake3, file_size: now.file_size, file_mtime: mtimeSecs } })
    },
    // A pool file is no longer what a summary said. Nothing in the project
    // changed, so this is a publication alone. Mid-replacement it is dropped:
    // the replacement clears the cache, so the next summary reads it anew.
    changed: () => { if (!replacing && publishedProject !== null) publishChange() },
  })
  /** `fresh` re-reads every pool file first: the view is about to be acted
   *  on (export start), not only shown. */
  function summaryOf(project: import('./model').Project, history: import('./history').HistoryStatus, fresh = false) {
    return buildProjectSummary(project, history, poolFiles.read(project.media_pool, fresh))
  }

  // Serialize all cache-root/session changes, including Save As and Close.
  let persistenceTail: Promise<unknown> = Promise.resolve()
  /** The outgoing project's flush may fail without blocking the replacement
   *  only when nothing is lost by it: nothing of it is unsaved, or `keepsEdits`
   *  (Save As writes the whole current state elsewhere, which is the way out the
   *  save-failure card offers). One rule for every way a project leaves (Close,
   *  Open, New, quit, update restart). A folder that is gone is no exception:
   *  with edits unsaved, a quit asks and the rest refuse, so Save As keeps them. */
  const flushMayFail = (keepsEdits: boolean): boolean => keepsEdits || !autosave.unsaved()
  /** Flush, then replace. A flush that fails aborts before anything is
   *  invalidated: no service hears of a change that did not happen, and every
   *  import, job and bake of the open project goes on. */
  const replaceWorkspace = <T>(replace: () => Promise<T>, closing = false, keepsEdits = false): Promise<T> => {
    deps.exportJobs?.assertWritable()
    // Pending from here, however it ends: no import or export starts. A gate
    // only, undone when the transition settles.
    workspaceTransitions++
    // A close shuts the agents' gate at the request, not at the flush: an
    // agent write racing it is refused (NoProjectOpen) rather than saved into
    // the project the user is closing. A failed flush opens it again.
    const openAtRequest = opened
    if (closing) opened = null
    const next = persistenceTail.then(async () => {
      // Copies into `Styles/` and `Fonts/` finish before the folder is let go
      // (ADR 0176): Save As copies both, and TASTE.md has no watch, so an edit
      // to it nothing has read yet is collected here. Awaited before
      // `replacing`, so an edit made meanwhile is in the flush.
      await collectStyle(openAtRequest?.dir)
      await deps.fonts?.drain()
      // LANDMINE: from `replacing = true` to onWorkspaceChanging nothing may
      // await. The flush then holds every edit made before it, none can land
      // between it and the swap, and a failed one is undone by clearing one
      // flag before anything else has run.
      replacing = true
      try { autosave.forceFlush() }
      catch (error) {
        if (!flushMayFail(keepsEdits)) {
          replacing = false
          if (closing && opened === null) opened = openAtRequest
          throw error
        }
      }
      autosave.hold()
      importGeneration++
      deps.onWorkspaceChanging?.()
      replacementOccurred = false
      deferredChange = null
      let succeeded = false
      try {
        const value = await replace()
        succeeded = true
        return value
      }
      catch (error) {
        // A recent-list or other post-swap failure cannot roll back the actor.
        // Publish that actual replacement; failures before the swap retain the
        // old settled project.
        const dir = replacementOccurred ? deps.workspaceDir() : publishedDir
        opened = dir === null ? null : { dir }
        if (opened !== null) deps.onWorkspaceOpened?.()
        throw error
      }
      finally {
        replacing = false
        // Another folder's files, or the same files under another Cache/:
        // nothing read before the replacement is known to hold.
        poolFiles.clear()
        // Another project (or none) now: what was unsaved belonged to the old one.
        if (succeeded || replacementOccurred) autosave.beginProject()
        // Save As keeps the project it wrote; a replacement that failed before
        // the swap keeps the one it would have replaced.
        autosave.release(keepsEdits || !(succeeded || replacementOccurred))
        const pending = deferredChange as { event: ChangeEvent; traceId?: string } | null
        if (replacementOccurred || pending || (succeeded && (!closing || publishedProject !== null))) {
          publishChange(pending?.event, pending?.traceId,
            replacementOccurred || (succeeded && (!closing || publishedProject !== null)), true)
        }
        deferredChange = null
      }
    })
    const settled = next.finally(() => {
      // However it ended: the folder now open (or none) takes copies again.
      deps.fonts?.projectChanged(opened?.dir ?? null)
      workspaceTransitions--
      if (workspaceTransitions === 0) {
        deps.exportJobs?.workspaceSettled()
        motifRecords.retry()
      }
    })
    persistenceTail = settled.catch(() => {})
    return settled
  }

  let opened: OpenedProject | null = null
  /** Copies the user style the TASTE.md of `dir` (the open project's by
   *  default) extends into its `Styles/` (ADR 0176). There is no TASTE.md
   *  watch, so it runs at open, at each read of the tokens and before the
   *  folder is let go; it does nothing once the copy is there. Never rejects. */
  const collectStyle = (dir = opened?.dir): Promise<void> => {
    if (!deps.styleDirs || !dir) return Promise.resolve()
    return collectExtendedStyle(deps.styleDirs, dir).then(() => {}, (error: unknown) => {
      try { deps.emitLog?.({ level: 'warn', category: { kind: 'Project' }, source: { kind: 'System' }, message: `The style TASTE.md extends was not copied into Styles/: ${String(error)}`, details: { kind: 'ProjectStyles' } }) }
      catch (err) { console.warn('[ts-actor-host] emitLog failed (project style)', err) }
    })
  }
  /** Set while the app quits: nothing opens after it. A quit that fails to
   *  close the project (Cancel, a failed update restart) clears it again. */
  let quitting = false
  // Each record update runs only after its operation resolves, so a failed
  // open leaves the record as it was — and an open still in flight when the
  // quit began does not reopen the gate the quit closed.
  const opens = (dir: string): void => {
    if (!quitting) { opened = { dir }; deps.onWorkspaceOpened?.() }
  }
  const folderOf = (path: string): string => projectFolderOf(path, deps.platform ?? process.platform)
  const persistence: PersistenceHandlers = {
    // The Motif records after the open settles: an edit made while the
    // project was closed is a commit, which the swap would refuse.
    // The user's Open and an agent's keep the folder already open: a reload
    // would flush and drop the undo history, checkpoints, tacks and the work
    // session of the very project they wanted open. A bare `project_open`
    // reloads it, a reopen from disk.
    open: async (path, keepIfOpen = false) => {
      const dir = folderOf(path)
      if (keepIfOpen && opened !== null && sameFolder(opened.dir, dir)) return { already_open: true }
      await replaceWorkspace(async () => { await openProject(orchestratorDeps, dir); opens(dir) })
      motifRecords.opened()
      void collectStyle()
      return { already_open: false }
    },
    saveAs: (dir) => replaceWorkspace(async () => {
      try { await saveProjectAs(orchestratorDeps, dir, deps.workspaceDir()) }
      finally {
        // Save As changes the workspace without replacing actor state. A
        // failure in recent-list bookkeeping after commitWorkspace still leaves
        // a real new session, just like a post-swap failure in Open.
        if (deps.workspaceDir() === dir && publishedDir !== dir) {
          replacementOccurred = true
        }
      }
      opens(dir)
    }, false, true),
    newWorkspace: (a) => replaceWorkspace(async () => { const dir = await newWorkspace(orchestratorDeps, a); opens(dir); return dir }),
    save: async () => autosave.forceFlush(),
    // A write before the flush is in it; one after is refused until the close
    // settles (`replacing`). The actor keeps the closed project until the next
    // Open / New replaces it, and the workspace slot keeps its folder; what
    // stops an agent writing into it afterwards is the MCP gate (`opened`).
    close: () => replaceWorkspace(async () => { opened = null; await deps.napi.endWorkspace?.() }, true),
  }

  /** Two spellings of one folder: resolved (`.`/`..`, trailing separators),
   *  then through the real path (symlinks, and on Windows and macOS the
   *  on-disk case) when the host can read it. */
  const sameFolder = (a: string, b: string): boolean => {
    const norm = (p: string) => resolvePath(deps.realPath ? deps.realPath(p) : p)
    return norm(a) === norm(b)
  }
  const agentProjects: TsActorHost['projects'] = {
    shuttingDown: () => quitting,
    open: async (path) => {
      const dir = folderOf(path)
      const replaced = opened?.dir ?? null
      if ((await persistence.open(dir, true)).already_open) return { name: actor.snapshot().metadata.name, dir: replaced!, replaced: null, already_open: true }
      deps.send(PROJECT_OPENED_EVENT, { dir } satisfies ProjectOpenedPayload)
      return { name: actor.snapshot().metadata.name, dir, replaced, already_open: false }
    },
    create: async (a) => {
      const replaced = opened?.dir ?? null
      const dir = await persistence.newWorkspace(a)
      deps.send(PROJECT_OPENED_EVENT, { dir } satisfies ProjectOpenedPayload)
      return { name: actor.snapshot().metadata.name, dir, replaced }
    },
  }

  const packSource = (): PackSource | null => {
    if (!opened) return null
    const project = actor.snapshot()
    return { dir: opened.dir, name: project.metadata.name, motifIds: Object.keys(project.motifs) }
  }
  const packer = deps.packNative && deps.contentFs ? createProjectPacker({
    native: deps.packNative,
    current: packSource,
    importsSettled: async (signal) => {
      await untilAborted(signal, recovery)
      await mediaImporter.idle(signal)
      await deps.importCopies?.settled(signal)
    },
    // What Save As writes before it copies, in its order, queued behind any
    // open or close so the folder answered is the one that stays open.
    settle: () => {
      const settled = persistenceTail.then(async () => {
        const dir = opened?.dir
        if (!dir) return null
        await collectStyle(dir)
        try { await deps.fonts?.drain() } finally { deps.fonts?.projectChanged(opened?.dir ?? null) }
        autosave.forceFlush()
        return packSource()
      })
      persistenceTail = settled.catch(() => {})
      return settled
    },
    list: (dir, ids) => packFiles(dir, ids, deps.contentFs!, deps.platform,
      Object.values(actor.snapshot().media_pool).flatMap(item => item.path_rel ? [item.path_rel] : [])),
    readFile: (path) => deps.fs.readFile(path),
    freeBytes: deps.freeBytes ?? (async () => Number.POSITIVE_INFINITY),
    readdir: async (dir) => {
      try { return await deps.contentFs!.readdir(dir) } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'ENOENT') return null
        throw error
      }
    },
    ensureGitignore: (dir) => ensureGitignore(dir, deps.fs, deps.join),
    open: async (dir) => { await agentProjects.open(dir) },
    progress: (progress) => deps.send(PROJECT_PACK_PROGRESS_EVENT, progress),
    appVersion: deps.appVersion ?? '',
    join: deps.join,
    basename: folderName,
    newJobId: () => `pack-${idGen()}`,
  }) : null

  // One judge for every surface: the resolver's, which reads an edit made on
  // disk while open against what the open project last observed in the
  // folder, never against this table.
  const motifTrust: ProjectTrustView = resolver
    ? { trusted: (revision, id) => resolver.projectTrusted(id, revision) }
    : deps.motifTrust ?? ALL_TRUSTED

  /** The open project's Motifs; throws on the start screen. */
  function openProjectMotifs(): ProjectMotifStore {
    const project = opened ? projectMotifs() : null
    if (!project) throw new Error('No project is open')
    return project
  }

  /** Each Motif the open project's table records, by id, as it stands once
   *  trust is applied. */
  function effectiveMotifs(project: ProjectMotifStore): [string, MotifState][] {
    return Object.keys(actor.snapshot().motifs).sort().map((id) => [id, effectiveState(id, project.status(id), motifTrust)])
  }

  /** The table's Motifs that may not run here, with the revision each folder
   *  holds: what trusting the project would let run. */
  function untrustedMotifs(project: ProjectMotifStore): { id: string; revision: string }[] {
    return effectiveMotifs(project).flatMap(([id, state]) => state.status === 'untrusted' ? [{ id, revision: state.revision! }] : [])
  }

  const projectTrustState = (): ProjectTrustState => deps.motifTrust?.projectState() ?? { trusted: false, dismissed: false }

  /** The trust record, for a project trust channel. */
  function trustRecord(): NonNullable<TsActorHostDeps['motifTrust']> {
    if (!deps.motifTrust) throw new Error('motifTool: trust record not configured')
    return deps.motifTrust
  }

  /** Trust changed what may run: the renderer's catalog and agents' views
   *  read it again. */
  function trustChanged(): void {
    deps.send('motifs:changed', {})
    deps.mcpResourcesChanged?.()
  }

  /** The renderer's `project_trust_summary`: whether the open project is
   *  trusted or its question put off, whether to ask now, and its Motifs
   *  that may not run, each with what its files hold (read without running
   *  anything; left out with `summaries: false`). A folder's files are read
   *  only for a revision not summarised yet. */
  function projectTrustSummary(args: Record<string, unknown>) {
    const project = openProjectMotifs()
    const { trusted, dismissed } = projectTrustState()
    const summaries = args.summaries !== false
    const motifs = untrustedMotifs(project).map(({ id, revision }) => {
      let name: string | null = null
      try { name = project.describe(id)?.manifest.name ?? null } catch { /* no manifest to name it */ }
      const row = { motif_id: id, name, revision }
      if (!summaries) return row
      const files = () => {
        const snapshot = project.snapshot(id)
        if (snapshot?.revision !== revision) throw revisionConflict(snapshot?.revision ?? null, 'look at the project\'s Motifs again')
        return snapshot.files
      }
      return { ...row, summary: motifTrustSummary(revision, files) }
    })
    return { project: folderName(opened!.dir), trusted, dismissed, prompt: !trusted && !dismissed && motifs.length > 0, motifs }
  }

  /** The renderer's `trust_project`: the user trusts the open project's
   *  folder after looking at `revisions`, its untrusted Motifs by id. Refused,
   *  trusting nothing, unless those are exactly the Motifs that may not run
   *  now, at those revisions. Never an MCP tool: only the user trusts. */
  function trustProject(args: Record<string, unknown>) {
    const project = openProjectMotifs()
    const record = trustRecord()
    const shown = args.revisions
    if (typeof shown !== 'object' || shown === null || Array.isArray(shown)) throw new Error('revisions is required')
    const sent = shown as Record<string, unknown>
    const current = untrustedMotifs(project)
    const differs = current.find(({ id, revision }) => !Object.hasOwn(sent, id) || sent[id] !== revision)
    const unshown = Object.keys(sent).find((id) => !current.some((m) => m.id === id))
    if (differs || unshown !== undefined) {
      const id = differs?.id ?? unshown!
      const now = differs ? differs.revision : project.status(id).revision
      throw revisionConflict(now ?? null, `Motif '${id}' changed; look at the project's Motifs again before trusting it`)
    }
    record.trustProject()
    trustChanged()
    return { trusted: true }
  }

  /** The renderer's `untrust_project`: the open project's Motifs that only
   *  its folder made trusted stop running, and its question stays put off.
   *  Refused while an export runs: it retires the capture hosts the export's
   *  Motifs draw on. */
  function untrustProject() {
    deps.exportJobs?.assertWritable()
    openProjectMotifs()
    trustRecord().untrustProject()
    try { deps.onTrustRevoked?.() } catch (error) { console.warn('[ts-actor-host] trust revocation failed', error) }
    trustChanged()
    return { trusted: false }
  }

  /** The renderer's `dismiss_project_trust`: *Later*, remembered for the
   *  folder. */
  function dismissProjectTrust() {
    openProjectMotifs()
    trustRecord().dismissProject()
    return { dismissed: true }
  }

  function runMotif(name: string, args: Record<string, unknown>, by?: Actor): unknown {
    // Trust changes this machine's record, never the project: it runs during
    // an export too.
    if (!["list_motifs", "read_motif", "list_motif_proposals", "list_motif_versions", ...PROJECT_TRUST_CHANNELS].includes(name)) deps.exportJobs?.assertWritable()
    if (name === 'update_project_motif') {
      if (typeof args.motif_id !== 'string') throw new Error('motif_id is required')
      return motifRecords.updateFromLibrary(args.motif_id)
    }
    if (name === 'project_trust_summary') return projectTrustSummary(args)
    if (name === 'trust_project') return trustProject(args)
    if (name === 'untrust_project') return untrustProject()
    if (name === 'dismiss_project_trust') return dismissProjectTrust()
    if (!deps.motifStore) throw new Error('motifTool: motifStore not configured')
    return runMotifTool(name, args, {
      store: deps.motifStore,
      builtins,
      // The project open to agents: none on the start screen, even while the
      // actor still holds a closed one.
      project: () => (opened ? projectMotifs() : null),
      trust: motifTrust,
      actor,
      emitChanged: () => deps.send('motifs:changed', {}),
      notifyAgents: () => deps.mcpResourcesChanged?.(),
    }, by)
  }

  function unavailableMotifs(): UnavailableMotif[] {
    const project = opened ? projectMotifs() : null
    if (!project) return []
    const out: UnavailableMotif[] = []
    for (const [id, state] of effectiveMotifs(project)) {
      if (state.status === 'untrusted') out.push({ motif_id: id, status: state.status, diagnostic: state.diagnostic!, revision: state.revision! })
      else if (state.status !== 'ok') out.push({ motif_id: id, status: state.status, diagnostic: state.diagnostic ?? `Motifs/${id}/ is missing` })
    }
    return out
  }

  function portability(): PortabilityReport | null {
    const summary = publication().summary
    if (!opened || !summary || publishedProject === null) return null
    const pool = publishedProject.media_pool
    return portabilityReport({
      media: summary.media.map(m => ({ id: m.id, label: m.label, path: m.path, path_rel: pool[m.id]?.path_rel ?? null, available: m.available })),
      unavailableMotifs: unavailableMotifs(),
      motifTable: Object.keys(publishedProject.motifs),
      motifFolders: projectMotifs()?.ids() ?? [],
      excludedFonts: deps.fonts?.view()?.excluded ?? [],
      missingFonts: deps.fonts?.uncarried() ?? [],
      outsideStyle: deps.styleDirs ? styleOutsideProject(deps.styleDirs, opened.dir) : null,
    })
  }

  function publishChange(e?: ChangeEvent, traceId?: string, newSession = false, settledWorkspace = false): void {
    publicationVersion = {
      session: publicationVersion.session + (newSession ? 1 : 0),
      revision: publicationVersion.revision + 1,
    }
    // `opened` doubles as an immediate write gate on Close. Only a settled
    // lifecycle operation can turn that early gate closure into a null view.
    if (settledWorkspace) publishedDir = opened?.dir ?? null
    publishedProject = publishedDir === null ? null : actor.snapshot()
    publishedHistory = actor.historyStatus()
    if (publishedProject !== null) deps.fonts?.published(publishedProject, projectManifest)
    if (emitting) {
      try {
        deps.send('project:changed', {
          ...(e ? mapChangeEvent(e) : {}), publication: { ...publicationVersion },
          ...(traceId ? { [EDIT_TRACE_ARG]: traceId } : {}),
        })
      } catch (error) { console.warn('[ts-actor-host] project publication notification failed', error) }
    }
  }

  // What `resources/list` says of the pool: each file's id and name.
  let listedMedia = ''
  // The Motif table the renderer's catalog was last told of.
  let toldMotifs = actor.snapshot().motifs
  function emitChange(e: ChangeEvent): void {
    const traceId = currentEditTrace()?.id
    if (replacing) {
      replacementOccurred ||= e.replaced === true
      deferredChange = { event: e, traceId }
    } else publishChange(e, traceId, e.replaced === true)
    const listed = mediaListKey(actor.snapshot().media_pool)
    if (listed !== listedMedia) {
      listedMedia = listed
      if (emitting) deps.mcpResourcesChanged?.()
    }
    // A Motif placed, recorded, taken back by undo or removed: the catalog
    // re-pulls its rows, or a layer on it cannot draw or export.
    const motifs = e.new_snapshot.motifs
    if (motifs !== toldMotifs && !sameMotifTable(motifs, toldMotifs)) {
      toldMotifs = motifs
      if (emitting) deps.send('motifs:changed', {})
    }
  }

  function publication(): ProjectPublication<ReturnType<typeof buildProjectSummary>> {
    return { version: { ...publicationVersion }, summary: publishedProject === null ? null
      : summaryOf(publishedProject, publishedHistory) }
  }

  const answerPublication = createPublicationAnswers<ReturnType<typeof buildProjectSummary>>()

  async function published<T>(run: () => Promise<T>): Promise<PublishedResult<T>> {
    const before = publicationVersion.revision
    const value = await run()
    // A native/async operation may finish while a workspace replacement has
    // deferred its actor events. Its barrier must name the settled publication,
    // never mistake those deferred changes for a no-op.
    if (workspaceTransitions > 0) await persistenceTail
    return { value, publication: before === publicationVersion.revision ? null : { ...publicationVersion } }
  }

  /** The Review view: the actor's state now, named by the latest publication.
   *  The two can differ only while a replacement defers the actor's events —
   *  the state may then be ahead of what was published — and an approval or
   *  revert is refused then (`reviewViewCurrent`), so no view of that window is ever
   *  acted on. */
  function reviewView(): ReviewView {
    const s = actor.reviewState()
    const version = { ...publicationVersion, baseline_revision: s.baseline_revision }
    // Closing accepts unreviewed changes silently (ADR 0115): with no project
    // open there is nothing to review, though the actor still holds one.
    const content_revision = s.content_revision
    if (publishedDir === null) return { version, content_revision, has_baseline: false, unreviewed: [], decorations: [], ranges: [] }
    return { version, content_revision, has_baseline: s.has_baseline, unreviewed: markStructure(s.unreviewed, s.ranges), decorations: s.decorations, ranges: s.ranges }
  }

  /** `review_view` for a caller holding the lists of content revision
   *  `held`: while they are still the current ones (and a project is open),
   *  only the version — the lists again otherwise. */
  function reviewViewSince(held: unknown): ReviewView | ReviewViewUnchanged {
    const view = reviewView()
    if (publishedDir === null || held !== view.content_revision) return view
    return { unchanged: true, version: view.version, content_revision: view.content_revision, has_baseline: view.has_baseline }
  }

  /** Is `held` — the version of the view the user acted on — still the
   *  current view's? Any commit moves the publication revision and any
   *  baseline change its revision; mid-replacement the actor may hold
   *  changes no publication shows yet, so nothing is current then. */
  function reviewViewCurrent(version: unknown): boolean {
    if (typeof version !== 'object' || version === null || replacing || publishedDir === null) return false
    const held = version as Partial<ReviewVersion>
    return held.session === publicationVersion.session && held.revision === publicationVersion.revision
      && held.baseline_revision === actor.reviewRevision()
  }

  /** What one activity's ops did (spec Part B, per-activity highlight). Like
   *  `reviewView`, nothing to show with no project open. */
  function reviewActivityView(ids: unknown): ReviewActivityView {
    const wanted = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
    if (publishedDir === null || wanted.length === 0) return { available: false, reverted: false, changes: [], decorations: [], ranges: [] }
    return actor.reviewOpDiff(wanted)
  }

  // Baseline changes reach the renderer as one coalesced `review:changed` per
  // microtask: a review opens inside a commit and must not fan out into
  // several refetches.
  let reviewNotifyQueued = false
  let reviewRevision = 0
  actor.subscribeReview((revision) => {
    reviewRevision = revision
    if (reviewNotifyQueued) return
    reviewNotifyQueued = true
    queueMicrotask(() => {
      reviewNotifyQueued = false
      if (!emitting) return
      try { deps.send(REVIEW_CHANGED_EVENT, { baseline_revision: reviewRevision } satisfies ReviewChangedPayload) }
      catch (error) { console.warn('[ts-actor-host] review notification failed', error) }
    })
  })

  function reject(reason: string): never { throw new Error(reason) }

  // ── LogBus pin-row helpers ──────────────────────────────────────────────────
  // All pin-rows: level 'info', category {kind:'Project'}.

  function emitRestoreLog(id: string, label: string | null, source: { kind: 'User' } | { kind: 'Agent'; client: string }): void {
    agent.checkpoint('restore', id, label ?? id)
    try {
      deps.emitLog?.({
        level: 'info',
        category: { kind: 'Project' },
        source,
        message: label != null ? `Restored to checkpoint: ${label}` : `Restored to checkpoint: ${id}`,
        details: { kind: 'Restore', checkpoint_id: id, label: label ?? null },
      })
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (restore)', err) }
  }

  /** Checkpoint activity and diagnostic pin-row, for either caller surface. */
  function emitCheckpointLog(
    id: string, label: string,
    source: { kind: 'User' } | { kind: 'Agent'; client: string },
  ): void {
    agent.checkpoint('checkpoint', id, label)
    try {
      deps.emitLog?.({
        level: 'info',
        category: { kind: 'Project' },
        source,
        message: `Checkpoint: ${label}`,
        details: { kind: 'Checkpoint', id, label },
      })
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (checkpoint)', err) }
  }

  /** Refresh recovery availability and retain a diagnostic deletion record. */
  function emitCheckpointDeletedLog(
    id: string, label: string | null,
    source: { kind: 'User' } | { kind: 'Agent'; client: string },
  ): void {
    agent.refresh()
    try {
      deps.emitLog?.({
        level: 'info',
        category: { kind: 'Project' },
        source,
        message: label != null ? `Checkpoint deleted: ${label}` : `Checkpoint deleted: ${id}`,
        details: { kind: 'CheckpointDeleted', id, label: label ?? null },
      })
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (checkpoint delete)', err) }
  }

  /** See TsActorHost.mcpCall. */
  function mcpCall(name: string, argsJson: string, client?: string): import('./mcp-commands.js').McpCallResult {
    const result = actor.mcpCall(name, argsJson, client)
    if (!result.ok) return result
    try {
      const a = JSON.parse(argsJson) as Record<string, unknown>
      if (name === 'restore_checkpoint') {
        const cpId = (a.checkpoint_id as string | undefined) ?? ''
        const label = actor.listCheckpoints().find((c) => c.id === cpId)?.label ?? null
        emitRestoreLog(cpId, label, mcpActor(client))
      } else if (name === 'create_checkpoint') {
        const label = ((a.label as string | undefined) ?? '').trim()
        const cpId = String((result.result.structuredContent as { checkpoint_id?: unknown } | undefined)?.checkpoint_id ?? '')
        emitCheckpointLog(cpId, label, mcpActor(client))
      } else if (name === 'begin_agent_session') {
        const reason = ((a.reason as string | undefined) ?? '').trim()
        const label = `Pre-agent: ${reason}`
        const payload = JSON.parse(result.result.content[0]?.text ?? '{}') as { checkpoint_id?: string }
        const cpId = payload.checkpoint_id ?? ''
        emitCheckpointLog(cpId, label, mcpActor(client))
      }
    } catch (err) { console.warn('[ts-actor-host] emitLog failed (mcpCall post-hook)', err) }
    return result
  }

  async function handleInvoke(channel: string, args: Record<string, unknown>): Promise<unknown> {
    if (channel === 'project_publication') return runEditTrace(editTraceId(args[EDIT_TRACE_ARG]), 'main.summary',
      () => answerPublication(publication(), (args[PUBLICATION_BASE_ARG] as number | undefined) ?? null))
    if (channel === 'agent_activity_snapshot') return agent.snapshot()
    if (channel === 'agent_unlock_history') { agent.unlock(); return null }
    const route = routeChannel(channel)
    switch (route.kind) {
      case 'command': {
        // Read BEFORE the command runs: delete destroys the row, so afterwards
        // there is nothing left to name it with.
        const doomedLabel = channel === 'project_delete_checkpoint'
          ? actor.listCheckpoints().find((c) => c.id === (args.checkpointId as string | undefined))?.label ?? null
          : null
        const { [EDIT_TRACE_ARG]: traceInput, ...commandArgs } = args
        const r = runEditTrace(editTraceId(traceInput), `main.command.${channel}`,
          () => {
            const result = actor.command(channel, commandArgs)
            currentEditTrace()?.fact('commandAccepted', result.ok)
            return result
          })
        // The renderer surfaces an IPC rejection as `Error.message` (bridge/ipc.ts),
        // so serialize the CommandError as JSON to keep it structured.
        if (!r.ok) throw new Error(JSON.stringify(r.error))
        // Keep local checkpoint actions visible in activity and diagnostics.
        if (channel === 'project_restore_checkpoint') {
          // Emit the Restore pin-row (User source). The checkpoint is kept on restore,
          // so listCheckpoints() still resolves the id → label after the call.
          const cpId = (args.checkpointId as string | undefined) ?? ''
          const label = actor.listCheckpoints().find((c) => c.id === cpId)?.label ?? null
          emitRestoreLog(cpId, label, { kind: 'User' })
        } else if (channel === 'project_create_checkpoint') {
          emitCheckpointLog(
            typeof r.value === 'string' ? r.value : '',
            typeof args.label === 'string' ? args.label.trim() : '',
            { kind: 'User' },
          )
        } else if (channel === 'project_delete_checkpoint') {
          emitCheckpointDeletedLog((args.checkpointId as string | undefined) ?? '', doomedLabel, { kind: 'User' })
        }
        return r.value
      }
      case 'summary':
        return runEditTrace(editTraceId(args[EDIT_TRACE_ARG]), 'main.summary',
          () => summaryOf(actor.snapshot(), actor.historyStatus(), true))
      case 'historyView':
        // The panel wants the WHOLE stack, so the limit is the cap itself — asked
        // of the actor rather than restated here. MCP's `project://history`
        // (resource-views.ts) keeps its own view(100): different consumer, different need.
        return actor.historyView(actor.historyCapacity())
      case 'projectSettings':
        return actor.snapshot().settings
      case 'saveStatus':
        return saveStatus
      case 'portability':
        if (channel === 'project_portability') {
          // The user opened the check (or the pack dialog): copy into
          // `Fonts/` what the project draws and the folder lacks, as Save As
          // and a pack do, then answer for the project open by then. The MCP
          // reads stay reads.
          await deps.fonts?.collectNow()
          return portability()
        }
        return trashUntrackedMotifFolder({
          report: portability,
          folder: (name) => projectMotifs()!.folder(name),
          trash: deps.trash ?? (async () => { throw new Error('No system trash is available') }),
        }, args.name)
      case 'review': {
        if (channel === 'review_activity_view') return reviewActivityView((args as Partial<ReviewActivityArgs>).history_ids)
        if (channel === 'review_view') return reviewViewSince((args as ReviewViewArgs).held_content)
        if (channel === 'review_mark_seen') {
          const a = args as Partial<ReviewSeenArgs>
          // A mark of the baseline's, like approval: nothing recorded, no
          // project change, not under the history lock.
          const marked = publishedDir !== null && typeof a.composition_id === 'string' && Number.isInteger(a.t_start_us) && Number.isInteger(a.t_end_us)
            && actor.markReviewSeen({ composition_id: a.composition_id, t_start_us: a.t_start_us!, t_end_us: a.t_end_us! }, a.seen === true)
          return { applied: marked, view: reviewView() } satisfies ReviewActionResult
        }
        // Approve all and revert all apply only to the view the user acted
        // on; a stale one does nothing. Either way it answers with the fresh
        // view: the surface that acted is the one reading it, so the
        // recompute is wanted, not speculative. A refused revert (history
        // lock) rejects as a command does.
        const applied = reviewViewCurrent((args as Partial<ReviewActionArgs>).version)
        if (applied && channel === 'review_approve_all') actor.approveReviewAll()
        else if (applied && channel === 'review_revert_all') {
          try { actor.revertReviewAll() }
          catch (e) { if (e instanceof CommandFailure) throw new Error(JSON.stringify(e.err)); throw e }
        }
        return { applied, view: reviewView() } satisfies ReviewActionResult
      }
      case 'pack': {
        if (!packer) throw new Error('Packing is not available')
        const a = args as { archive?: unknown; parent?: unknown }
        if (channel === 'project_pack_plan') {
          // Opened with the pack dialog's check: its size counts the fonts
          // that check copies back (see 'portability' below).
          await deps.fonts?.collectNow()
          return packer.plan()
        }
        if (channel === 'project_pack_cancel') return packer.cancel()
        if (typeof a.archive !== 'string') throw new Error('archive is required')
        if (channel === 'project_pack') return packer.pack(a.archive)
        if (channel === 'project_unpack_inspect') return packer.inspect(a.archive)
        if (typeof a.parent !== 'string') throw new Error('parent is required')
        return packer.unpack(a.archive, a.parent)
      }
      case 'open': {
        const a = args as { path: string; keep_if_open?: unknown }
        return persistence.open(a.path, a.keep_if_open === true)
      }
      case 'saveAs': return persistence.saveAs((args as { path: string }).path)
      case 'newWorkspace': return persistence.newWorkspace(args as never)
      case 'save': return persistence.save()
      case 'close': return persistence.close()
      case 'tacks': return runTackIpc(agent.tacks, channel, args, (compositionId, span) =>
        (publishedDir === null ? null : tackReviewAt(actor.reviewState(), compositionId, span)))
      case 'agentSessionEnd': agent.end('user'); return null
      // Compatibility for the old local channel: it now requests a view only.
      case 'agentSessionBegin': deps.send(AGENT_VIEW_EVENT, { workspace_id: agent.snapshot().workspace_id }); return null
      case 'hybrid': {
        deps.exportJobs?.assertWritable()
        // The renderer's import answers the media id alone.
        if (route.tool === 'import_media') return (await mediaImporter.ensureImported(args.path as string)).mediaId
        return runHybrid(route.tool, args, hybridDeps)
      }
      case 'motif':
        return runMotif(route.tool, args)
      case 'appSettings': {
        const store = deps.appSettings
        if (!store) return reject('app_settings: store not configured')
        if (channel === 'app_settings_get') return store.get()
        const patch = (args as { patch?: AppSettingsPatch }).patch ?? {}
        const after = store.apply(patch)
        deps.send('app_settings:changed', after)
        return after
      }
      case 'workspace': {
        const store = deps.workspace
        if (!store) return reject('workspace: store not configured')
        // Every workspace op is opaque to the Project actor, so none of these can
        // dirty the Project or enter undo history. Layout slots stay opaque — the
        // renderer validates them.
        switch (channel) {
          case 'workspace_get': return store.get()
          case 'workspace_set_current':
            // Buffer + debounce; flushed on quit (index.ts).
            store.setCurrent((args as { current?: unknown }).current ?? null)
            return null
          case 'workspace_set_active':
            return store.setActive((args as { id: string }).id)
          case 'workspace_save_baseline':
            return store.saveBaseline()
          case 'workspace_create_profile': {
            const a = args as { name: string; current?: unknown }
            return store.createProfile(a.name, a.current ?? null)
          }
          case 'workspace_rename_profile': {
            const a = args as { id: string; name: string }
            return store.renameProfile(a.id, a.name)
          }
          case 'workspace_delete_profile':
            return store.deleteProfile((args as { id: string }).id)
        }
        return reject(`workspace: unhandled channel ${channel}`)
      }
      case 'viewState': {
        const store = deps.viewState
        if (!store) return reject('view_state: store not configured')
        const ws = deps.workspaceDir()
        if (channel === 'view_state_get') return ws ? store.load(ws) : viewStateDefaults()
        // view_state_set: pre-workspace (ws null) silently drops — the next
        // debounced write lands after Save As.
        const state = (args as { state?: ViewState }).state
        if (ws && state) store.save(ws, state)
        return null
      }
      case 'exportSettings': {
        const store = deps.exportSettings
        if (!store) return reject('export_settings: store not configured')
        const ws = deps.workspaceDir()
        if (channel === 'export_settings_get') return ws ? store.load(ws) : null
        // export_settings_set: pre-workspace (ws null) silently drops — the next
        // write lands after the workspace is open.
        const settings = (args as { settings?: unknown }).settings
        if (ws && settings !== undefined) store.save(ws, settings)
        return null
      }
      case 'keybindings': {
        const store = deps.keybindings
        if (!store) return reject('keybindings: store not configured')
        switch (channel) {
          case 'keybindings_get': return store.get()
          case 'keybindings_set': { const a = args as { action: string; keys: string[] }; store.set(a.action, a.keys); return null }
          case 'keybindings_reset_all': store.resetAll(); return null
          case 'keybindings_export': { const a = args as { dest: string }; store.exportTo(a.dest); return null }
          case 'keybindings_import': { const a = args as { src: string }; return store.importFrom(a.src) }
          case 'keybindings_apply_preset': { const a = args as { id: string }; return store.applyPreset(a.id) }
        }
        return reject(`keybindings: unhandled channel ${channel}`)
      }
      case 'recents': {
        const store = deps.recents
        if (!store) return reject('recents: store not configured')
        switch (channel) {
          case 'recents_list': return store.list()
          case 'recents_remove': { const a = args as { path: string }; store.remove(a.path); return null }
          case 'recents_get_reopen_on_launch': return store.getReopenOnLaunch()
          case 'recents_set_reopen_on_launch': { const a = args as { value: boolean }; store.setReopenOnLaunch(a.value); return null }
          case 'recents_most_recent': return store.mostRecent()
          case 'recents_last_new_project_parent': return store.lastNewProjectParent()
        }
        return reject(`recents: unhandled channel ${channel}`)
      }
      case 'reject': return reject(route.reason)
      // Both served upstream of this host — `clipCompute` by index.ts (which
      // owns the engine-selection closures), `rust` by the backend dispatcher.
      // Loud rather than a silent `undefined`, because an intercept dropped
      // during a refactor would otherwise read as "the tool returned nothing".
      case 'clipCompute': return reject(`router bug: ${channel} reached the TS host but is a clip-compute channel`)
      case 'rust': return reject(`router bug: ${channel} reached the TS host but is a Rust channel`)
      case 'audioFx': return reject(`router bug: ${channel} reached the TS host but is served by the audio-fx baker in main`)
    }
  }

  // Observation belongs to the host lifetime, not to renderer connectivity.
  // Stopping outbound notifications must not reset or lose the version clock.
  actor.subscribe(emitChange)
  // A Motif folder edit the export refused to record is recorded after it.
  deps.exportJobs?.onIdle(() => motifRecords.retry())
  return {
    actor,
    agent,
    ...(deps.exportJobs ? { exportJobs: deps.exportJobs } : {}),
    ...(deps.computeJobs ? { computeJobs: deps.computeJobs } : {}),
    projectOperationPending: () => workspaceTransitions > 0 || quitting,
    openedProject: () => opened,
    projects: agentProjects,
    shutdown: async () => {
      quitting = true
      // A failed close leaves the project open (replaceWorkspace); the quit's
      // Cancel and a failed update restart rely on it.
      try { await persistence.close() }
      catch (error) { quitting = false; throw error }
    },
    abandon: () => {
      quitting = true
      opened = null
      autosave.stop()
    },
    hasUnsavedEdits: () => autosave.unsaved(),
    saveNow: () => {
      if (opened === null || replacing || !autosave.unsaved()) return
      autosave.forceFlush()
    },
    ...(deps.styleDirs ? { taste: () => { void collectStyle(); return tasteView(deps.styleDirs!, opened?.dir ?? null, { motif: libraryManifest, fonts: deps.fontFamilies?.() ?? null }) } } : {}),
    // The project is read once the editor has answered: an edit made while the
    // question was out is in both halves of the answer, not only the editor's.
    ...(deps.readEditorPlayhead ? { playhead: async () => { const report = await deps.readEditorPlayhead!(); return playheadView(actor.snapshot(), report) } } : {}),
    ...(deps.editorUi ? { editorUi: deps.editorUi } : {}),
    audits: new AuditStore(projectManifest),
    projectStatus: () => ({
      project: opened === null ? null : { name: actor.snapshot().metadata.name, dir: opened.dir, trusted: projectTrustState().trusted },
      recent_projects: (deps.recents?.list() ?? []).map((e) => ({ name: e.name, path: e.path })),
      default_parent_folder: deps.recents?.lastNewProjectParent() ?? null,
    }),
    handleInvoke,
    publication,
    reviewView,
    published,
    mcpCall,
    hybridDeps,
    mediaImporter,
    poolFiles,
    motifTool: runMotif,
    unavailableMotifs,
    missingFonts: () => (opened ? deps.fonts?.missing() ?? [] : []),
    portability,
    packer,
    motifFolderChanged: (id, state) => {
      motifRecords.folderChanged(id, state)
      deps.fonts?.motifFolderChanged()
    },
    start() {
      agent.start()
      emitting = true
      autosave.start()
    },
    stop() {
      importGeneration++
      agent.stop()
      autosave.stop()
      emitting = false
    },
  }
}
