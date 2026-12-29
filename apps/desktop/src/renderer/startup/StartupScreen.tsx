import { useKeybindings } from "../shortcuts/useKeybindings";
import { open as openDialog } from "@/bridge/dialog";
import { documentDir } from "@/bridge/path";
import type { TFunction } from "i18next";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import {
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  type Locale,
} from "../i18n";
import { setLocale } from "../settings/appSettingsStore";
import { useNativeMenu } from "../menu/nativeMenu";
import {
  useShortcuts,
  type HandlerMap,
  type OverrideMap,
} from "../shortcuts/useShortcuts";
import { wireDecodeComponent } from "../settings/decodeComponentStore";
import { SettingsPanel } from "../settings/SettingsPanel";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { AppNumberField } from "../components/AppNumberField";
import { AppSelect } from "../components/AppSelect";
import { WindowControls } from "../components/WindowControls";
import { DiagnosticReport } from '../app/DiagnosticReport';
import { cancelPackJob, packBytes, packPercent } from "../pack/packJobs";
import { openProject, openProjectFile } from "./openProject";
import {
  beginProjectOpen,
  cancelProjectOpen,
  handoffProjectOpenToEditor,
} from "./projectOpenOverlayStore";
import { useFileOpenRequests } from "./fileOpenRequests";
import { listenForPackJobs, usePackJobStore } from "../pack/packJobStore";
import { UpdateButton } from '../app/UpdateButton';
import { ProgressRing } from "@/components/ProgressRing";
import { Button } from "@/components/ui/button";
import {
  ChevronDownIcon,
  BugIcon,
  ChevronUpIcon,
  FolderOpenIcon,
  GlobeIcon,
  PlusIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import {
  projectNewWorkspace,
  projectOpen,
  recentsLastNewProjectParent,
  recentsList,
  recentsRemove,
  type PackJobProgress,
  type RecentEntry,
} from "../ipc";
import {
  DEFAULT_CANVAS,
  FPS_OPTIONS,
  RESOLUTION_PRESETS,
  canvasSizeError,
  fpsLabel,
  resolutionLabel,
} from "./canvasPresets";
import { LogoPulsePaths } from "./LogoPulsePaths";
import { validateProjectName } from "../../shared/newProject";
import {
  cleanIpcDetail,
  describeCreateError,
  describeOpenError,
  isDeadRecentError,
} from "./openError";
import { AppIcon } from "@/components/AppIcon";
import { ExampleProjectsHost } from "../examples/ExampleProjectsDialog";
import { ExampleFilmsPanel } from "../examples/ExampleFilmsPanel";
import { EXAMPLE_FILMS } from "../examples/exampleFilms";
import { useStartupExamplesTab } from "../settings/appSettingsStore";

interface Props {
  /// Called once the user has successfully picked or created a workspace.
  /// The host (`main.tsx`) flips the rendered tree to `<App />`.
  onWorkspaceReady: () => void;
}

/// Top-level entry surface per workspace-redesign Q7. Every editor session
/// starts here; the user must pick Create / Open / Recent to advance into
/// the editor.
export function StartupScreen({ onWorkspaceReady }: Props) {
  const { t, i18n } = useTranslation();
  const [recents, setRecents] = useState<RecentEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [keybindings, setKeybindings] = useKeybindings();
  const [recentsExpanded, setRecentsExpanded] = useState(readRecentsExpanded);
  const toggleRecentsExpanded = useCallback(() => {
    const next = !recentsExpanded;
    setRecentsExpanded(next);
    writeRecentsExpanded(next);
  }, [recentsExpanded]);
  const [examplesExpanded, setExamplesExpanded] = useState(false);
  const examplesTab = useStartupExamplesTab();
  const [pickedTab, setPickedTab] = useState<StartTab | null>(readStartTab);
  const pickTab = useCallback((next: StartTab) => {
    setPickedTab(next);
    writeStartTab(next);
  }, []);
  // A user with no project of their own lands on the examples until they
  // pick a tab; the pick holds for the window's session.
  const tab: StartTab = examplesTab !== true
    ? "recent"
    : pickedTab ?? (recents !== null && recents.length === 0 ? "examples" : "recent");

  // A first-launch user on a foreign locale needs a way to switch *before*
  // they can read any of the buttons. Mirrors the editor's header toggle.
  const cycleLocale = useCallback(() => {
    const current = i18n.language as Locale;
    const idx = SUPPORTED_LOCALES.indexOf(current);
    const next =
      SUPPORTED_LOCALES[(idx + 1) % SUPPORTED_LOCALES.length] ?? "en-US";
    // Persists to app_settings.json AND switches i18next (see setLocale).
    setLocale(next);
  }, [i18n]);

  const refreshRecents = useCallback(async () => {
    try {
      setRecents(await recentsList());
    } catch (e) {
      // Reading the list has no refusal vocabulary of its own — a failure here
      // is the store's fs or JSON, which stays English (see cleanIpcDetail).
      setError(t("startup.recents_load_failed", { detail: cleanIpcDetail(e) }));
    }
  }, [t]);

  useEffect(() => {
    void refreshRecents();
  }, [refreshRecents]);

  useEffect(() => {
    if (settingsOpen) void wireDecodeComponent();
  }, [settingsOpen]);

  const runProtected = useCallback(
    async (
      action: () => Promise<void>,
      formatError?: (err: unknown) => string,
    ) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await action();
      } catch (e) {
        setError(formatError ? formatError(e) : String(e));
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  // A pack's unpack brings the editor along itself (`project:opened`).
  const openPicked = useCallback(
    () => runProtected(async () => {
      const problem = await openProject(t, onWorkspaceReady);
      if (problem !== null) throw problem;
    }, (e) => String(e)),
    [t, runProtected, onWorkspaceReady],
  );
  // A file the OS handed the app opens as a picked one does, once nothing
  // else on this screen runs.
  useFileOpenRequests(
    (file) => void runProtected(async () => {
      const problem = await openProjectFile(t, file, onWorkspaceReady);
      if (problem !== null) throw problem;
    }, (e) => String(e)),
    !busy,
  );
  const unpacking = usePackJobStore((s) => s.job);
  useEffect(listenForPackJobs, []);
  // Main clears the run before it opens the unpacked folder, so the run this
  // screen started is kept until its open settles: the card reads "Opening"
  // instead of flicking back to Open project before the editor arrives.
  // LANDMINE: read from the store's own transition, not a render. Main sends
  // the full total and the clear back to back, and no render need land between.
  const [endedRun, setEndedRun] = useState<PackJobProgress | null>(null);
  const busyRef = useRef(busy);
  useEffect(() => usePackJobStore.subscribe((now, before) => {
    if (now.job === before.job) return;
    setEndedRun(now.job === null && before.job !== null && busyRef.current ? before.job : null);
  }), []);
  useEffect(() => {
    busyRef.current = busy;
    if (!busy) setEndedRun(null);
  }, [busy]);
  const openWork: OpenWork | null = unpacking
    ? { job: unpacking, opening: false }
    : busy && endedRun !== null && ranToEnd(endedRun)
      ? { job: endedRun, opening: true }
      : null;

  const handlers: HandlerMap = {
    openSettings: () => setSettingsOpen(true),
  };
  const overrides = keybindings as OverrideMap;
  useShortcuts({ handlers, overrides });
  useNativeMenu({ handlers, overrides });

  const openRecent = useCallback(
    async (entry: RecentEntry) => {
      await runProtected(
        async () => {
          const token = beginProjectOpen(entry.name);
          try {
            await projectOpen(entry.path);
          } catch (e) {
            cancelProjectOpen(token);
            // Folder was moved/deleted (PROJECT_FOLDER_MISSING) or stopped
            // being a project (NOT_PROJECT_FOLDER). Either way the entry is
            // permanently dead — drop it so the list doesn't keep offering
            // it. Transient errors keep the entry for a retry.
            if (isDeadRecentError(e)) {
              await recentsRemove(entry.path).catch(() => {});
              await refreshRecents();
            }
            throw e;
          }
          handoffProjectOpenToEditor(token);
          onWorkspaceReady();
        },
        (e) => describeOpenError(e, entry.path, t),
      );
    },
    [t, runProtected, onWorkspaceReady, refreshRecents],
  );

  return (
    <div className="startup-screen">
      {/* Frameless window: the startup screen has no app header, so a
          slim strip along the top carries the drag region + caption
          buttons. */}
      <div className="startup-titlebar" data-drag-region>
        {/* Top-left app-level affordances: settings apply below-project
            scope, so they're reachable before a workspace exists. The
            locale toggle + caption buttons stay on the right. */}
        <div className="startup-titlebar-actions">
          <button
            type="button"
            className="startup-settings-toggle"
            onClick={() => setSettingsOpen(true)}
            title={t("settings.heading")}
            aria-label={t("settings.heading")}
          >
            <AppIcon icon={SettingsIcon} size="heading" strokeWidth={1.5} aria-hidden />
          </button>
          <button type="button" className="startup-report-toggle"
            onClick={() => setReportOpen(true)} title={t('help.report_issue')} aria-label={t('help.report_issue')}>
            <AppIcon icon={BugIcon} size="heading" strokeWidth={1.5} aria-hidden />
          </button>
          <UpdateButton />
        </div>
        <button
          type="button"
          className="startup-locale-toggle"
          onClick={cycleLocale}
          title={t("language.switch_label")}
          aria-label={t("language.switch_label")}
        >
          <AppIcon icon={GlobeIcon} className="globe-icon" size="title" aria-hidden />
          <span className="locale-toggle-label">
            {LOCALE_LABELS[(i18n.resolvedLanguage ?? "en-US") as Locale] ??
              "English"}
          </span>
        </button>
        <WindowControls />
      </div>
      <div className="startup-panel">
        <header className="startup-header">
          {/* Decorative: the <h1> already announces the product name, so the
              mark is aria-hidden to avoid a duplicate read-out. Served from
              renderer/public — the same SVG the window favicon uses. */}
          <span className="startup-logo-mark" aria-hidden="true">
            <img
              className="startup-logo"
              src="./icons/icon.svg"
              alt=""
              width={44}
              height={44}
            />
            <svg
              className="startup-logo-pulse-trace"
              viewBox="0 0 440 440"
              fill="none"
              focusable="false"
            >
              <defs>
                <clipPath id="startup-logo-w-clip">
                  <path d="M200.117 167.417L151.477 239.378C149.409 242.438 144.851 242.276 143.004 239.078L95.331 156.5C92.6515 151.859 87.6995 149 82.3404 149H10.0005C4.47764 149 0.000488281 153.477 0.000488281 159V183C0.000488281 188.523 4.47764 193 10.0005 193H57.3059C62.6835 193 67.6496 195.879 70.3222 200.545L124.679 295.455C127.352 300.121 132.318 303 137.696 303H154.024C159.011 303 163.672 300.522 166.461 296.387L220.001 217L273.541 296.387C276.329 300.522 280.99 303 285.977 303H302.306C307.683 303 312.649 300.121 315.322 295.455L369.679 200.545C372.352 195.879 377.318 193 382.696 193H430C435.523 193 440 188.523 440 183V159C440 153.477 435.523 149 430 149L357.661 149C352.302 149 347.35 151.859 344.671 156.5L296.997 239.078C295.151 242.276 290.593 242.438 288.525 239.378L239.885 167.417C230.368 153.337 209.634 153.337 200.117 167.417Z" />
                </clipPath>
              </defs>
              <g clipPath="url(#startup-logo-w-clip)">
                <LogoPulsePaths />
              </g>
            </svg>
          </span>
          <div className="startup-heading-text">
            <h1>{t("app.title")}</h1>
            <p className="startup-subtitle">{t("startup.subtitle")}</p>
          </div>
        </header>

        <div className="startup-actions">
          <button
            type="button"
            className="startup-action primary"
            onClick={() => setNewProjectOpen(true)}
            disabled={busy}
          >
            <AppIcon icon={PlusIcon} size="display" strokeWidth={1.5} aria-hidden />
            <span className="startup-action-label">{t("startup.new_project")}</span>
          </button>
          {openWork ? (
            <UnpackCard work={openWork} />
          ) : (
            <button
              type="button"
              className="startup-action"
              onClick={() => void openPicked()}
              disabled={busy}
            >
              <AppIcon icon={FolderOpenIcon} size="display" strokeWidth={1.5} aria-hidden />
              <span className="startup-action-label">{t("startup.open_project")}</span>
            </button>
          )}
        </div>

        {error && <p className="startup-error">{error}</p>}

        <section className="startup-recent" style={RECENT_BODY_STYLE}>
          <div className="startup-recent-header">
            {examplesTab === true ? (
              <StartTabs tab={tab} onPick={pickTab} />
            ) : (
              <h2>{t("startup.recent_heading")}</h2>
            )}
            {tab === "recent" && recents !== null && recents.length > COLLAPSED_RECENT_COUNT && (
              <ShowAllToggle count={recents.length} expanded={recentsExpanded} onToggle={toggleRecentsExpanded} />
            )}
            {tab === "examples" && EXAMPLE_FILMS.length > COLLAPSED_RECENT_COUNT && (
              <ShowAllToggle
                count={EXAMPLE_FILMS.length}
                expanded={examplesExpanded}
                onToggle={() => setExamplesExpanded((v) => !v)}
              />
            )}
          </div>
          {tab === "examples" ? (
            <div role="tabpanel" id="startup-panel-examples" aria-labelledby="startup-tab-examples">
              <ExampleFilmsPanel collapsedCount={COLLAPSED_RECENT_COUNT} expanded={examplesExpanded} disabled={busy} />
            </div>
          ) : (
            <div {...(examplesTab === true ? { role: "tabpanel", id: "startup-panel-recent", "aria-labelledby": "startup-tab-recent" } : {})}>
              {recents === null ? (
                <p className="startup-recent-empty">{t("startup.recent_loading")}</p>
              ) : recents.length === 0 ? (
                <p className="startup-recent-empty">{t("startup.recent_empty")}</p>
              ) : (
                <ul
                  className="startup-recent-list"
                  data-expanded={recentsExpanded || undefined}
                >
                  {(recentsExpanded
                    ? recents
                    : recents.slice(0, COLLAPSED_RECENT_COUNT)
                  ).map((entry) => (
                    <li key={entry.path}>
                      <button
                        type="button"
                        className="startup-recent-item"
                        onClick={() => openRecent(entry)}
                        disabled={busy}
                        title={entry.path}
                      >
                        <span className="startup-recent-name">{entry.name}</span>
                        <span className="startup-recent-meta">
                          {formatLastOpened(entry.last_opened, t)}
                        </span>
                        <span className="startup-recent-path">{entry.path}</span>
                      </button>
                      <button
                        type="button"
                        className="startup-recent-remove"
                        onClick={async (e) => {
                          e.stopPropagation();
                          await recentsRemove(entry.path).catch(() => {});
                          await refreshRecents();
                        }}
                        title={t("startup.recent_remove_hint")}
                        aria-label={t("startup.recent_remove_hint")}
                      >
                        <AppIcon icon={XIcon} size="title" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      </div>

      {newProjectOpen && (
        <NewProjectForm
          onCancel={() => setNewProjectOpen(false)}
          onCreated={() => {
            setNewProjectOpen(false);
            onWorkspaceReady();
          }}
        />
      )}
      {settingsOpen && (
        // No composition props: there is no open project here, so the
        // project-scoped "Project" category hides itself (see SettingsPanel).
        <SettingsPanel
          onClose={() => setSettingsOpen(false)}
          keybindings={keybindings}
          onKeybindingsChanged={setKeybindings}
        />
      )}
      {reportOpen && <DiagnosticReport onClose={() => setReportOpen(false)} />}
      <ExampleProjectsHost />
    </div>
  );
}

/// The unpack in the Open project card, or the open that follows it.
type OpenWork = { job: PackJobProgress; opening: boolean };

/// A run that wrote every byte and was not cancelled goes on to open the folder
/// (`unpack` in main/state/projectPack.ts reports the full total first).
function ranToEnd(job: PackJobProgress): boolean {
  return !job.cancelling && job.total > 0 && job.done >= job.total;
}

/// The unpack this screen started, in place of the Open project card it came
/// from: the ring where the icon was and one line where the label was, so the
/// panel keeps its height. This screen has no work pill, so Cancel is here.
/// Percent and bytes only, never a remaining-time estimate.
function UnpackCard({ work: { job, opening } }: { work: OpenWork }) {
  const { t } = useTranslation();
  const percent = opening ? 100 : packPercent(job);
  const phase = opening
    ? t("startup.opening")
    : job.cancelling
      ? t("status_bar.work.pack_cancelling")
      : percent === undefined
        ? t("status_bar.work.unpacking")
        : t("status_bar.work.unpacking_percent", { percent });
  const line = !opening && !job.cancelling && job.total > 0 ? `${phase} · ${packBytes(t, job)}` : phase;
  const name = t("startup.unpacking", { file: job.file });
  return (
    <div className="startup-action startup-action-working" role="status" aria-label={name} title={name}>
      <ProgressRing label={phase} percent={percent} />
      <span className="startup-action-label">{line}</span>
      {!opening && !job.cancelling && (
        <button
          type="button"
          className="startup-action-cancel"
          onClick={cancelPackJob}
          aria-label={t("compute.ui.cancel")}
          title={t("compute.ui.cancel")}
        >
          <AppIcon icon={XIcon} size="body" aria-hidden />
        </button>
      )}
    </div>
  );
}

/// How many recents to show before the disclosure toggle appears. Main caps
/// the store at `MAX_RECENTS` (`shared/tuning.ts`), so the "expanded" view
/// reveals at most `MAX_RECENTS - COLLAPSED_RECENT_COUNT` more entries.
const COLLAPSED_RECENT_COUNT = 3;

/// The recents body is this many rows tall (see `.startup-recent` in
/// startup.css), so CSS reads the count from here rather than keeping a twin.
const RECENT_BODY_STYLE = {
  "--startup-recent-visible-rows": COLLAPSED_RECENT_COUNT,
} as CSSProperties;

/// The recents disclosure is remembered for the window's session: it survives
/// the hop back from the editor and a renderer reload, and a new window or app
/// launch starts collapsed. Not an app setting.
const RECENTS_EXPANDED_KEY = "weftcut.startup.recentsExpanded";

function readRecentsExpanded(): boolean {
  return sessionStorage.getItem(RECENTS_EXPANDED_KEY) === "1";
}

function writeRecentsExpanded(expanded: boolean): void {
  sessionStorage.setItem(RECENTS_EXPANDED_KEY, expanded ? "1" : "0");
}

function ShowAllToggle({ count, expanded, onToggle }: { count: number; expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="startup-recent-toggle" onClick={onToggle} aria-expanded={expanded}>
      <span className="startup-recent-toggle-chevron" aria-hidden="true">
        <AppIcon icon={expanded ? ChevronUpIcon : ChevronDownIcon} size="body" />
      </span>
      {expanded ? t("startup.recent_show_less") : t("startup.recent_show_all", { count })}
    </button>
  );
}

type StartTab = "recent" | "examples";
const START_TABS: readonly StartTab[] = ["recent", "examples"];

/// Recent and Examples as two headings: the chosen one in the foreground,
/// the other dimmed, no underline or box. Arrow keys move between them.
function StartTabs({ tab, onPick }: { tab: StartTab; onPick: (tab: StartTab) => void }) {
  const { t } = useTranslation();
  const label = (id: StartTab) => t(id === "recent" ? "startup.recent_heading" : "startup.examples_heading");
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = tab === "recent" ? "examples" : "recent";
    onPick(next);
    document.getElementById(`startup-tab-${next}`)?.focus();
  };
  return (
    <div role="tablist" aria-label={t("startup.lists_label")} className="startup-tabs" onKeyDown={onKeyDown}>
      {START_TABS.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`startup-tab-${id}`}
          aria-selected={tab === id}
          aria-controls={`startup-panel-${id}`}
          tabIndex={tab === id ? 0 : -1}
          className="startup-tab"
          onClick={() => onPick(id)}
        >
          {label(id)}
        </button>
      ))}
    </div>
  );
}

/// The tab picked last, kept for the window's session like the recents
/// disclosure; a new window starts from the default again.
const START_TAB_KEY = "weftcut.startup.tab";

function readStartTab(): StartTab | null {
  const value = sessionStorage.getItem(START_TAB_KEY);
  return value === "recent" || value === "examples" ? value : null;
}

function writeStartTab(tab: StartTab): void {
  sessionStorage.setItem(START_TAB_KEY, tab);
}

/// Join a parent folder + project name into a full path. Picks the
/// separator from whatever the parent uses (`\` if it contains one,
/// else `/`); defaults to `\` since the primary target is Windows.
function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") ? "\\" : parent.includes("/") ? "/" : "\\";
  const trimmed = parent.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${name}`;
}

/// Exported for NewProjectForm.test.tsx (same arrangement as CanvasSection).
export function NewProjectForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [parentFolder, setParentFolder] = useState<string>("");
  /// Size and rate are authored separately, exactly as Settings › Canvas does it:
  /// they are independent decisions (a 4K project is not automatically a 60 fps
  /// one), and the cross product of the two ladders is 48 entries nobody wants to
  /// scroll. `DEFAULT_CANVAS` is the opening pair both surfaces agree on.
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: DEFAULT_CANVAS.width,
    height: DEFAULT_CANVAS.height,
  });
  const [customSize, setCustomSize] = useState(false);
  const [fps, setFps] = useState<{ num: number; den: number }>({
    num: DEFAULT_CANVAS.fpsNum,
    den: DEFAULT_CANVAS.fpsDen,
  });
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // First-launch: ask the backend for the last-used parent. If the
  // user never created a project before, fall back to the OS Documents
  // directory so they don't start at `C:\Users\<name>\`.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const last = await recentsLastNewProjectParent();
        if (cancelled) return;
        if (last) {
          setParentFolder(last);
          return;
        }
        const docs = await documentDir();
        if (cancelled) return;
        if (docs) setParentFolder(docs);
      } catch {
        // Leave parentFolder empty; the picker still works.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const pickParent = useCallback(async () => {
    const picked = await openDialog({
      title: t("new_project.pick_parent_title"),
      directory: true,
      multiple: false,
      projectLocation: true,
      ...(parentFolder ? { defaultPath: parentFolder } : {}),
    });
    if (typeof picked === "string") {
      setParentFolder(picked);
      setSubmitError(null);
    }
  }, [t, parentFolder]);

  const nameValidationKey = validateProjectName(name);
  /// Same rule as Settings › Canvas, from the same validator. There is no Apply
  /// button here to hold a bad size back — nothing exists until Create — so an
  /// invalid size gates Create instead.
  const sizeFault = customSize ? canvasSizeError(size.width, size.height) : null;
  const sizeError =
    sizeFault === null ? null : t(sizeFault.key, sizeFault.params ?? {});
  const resolutionValue = customSize
    ? "custom"
    : `${size.width}x${size.height}`;
  const canCreate =
    !busy && !nameValidationKey && parentFolder.length > 0 && sizeError === null;
  const previewPath = name.trim() && parentFolder
    ? joinPath(parentFolder, name.trim())
    : null;

  const submit = useCallback(async () => {
    if (!canCreate) return;
    setBusy(true);
    setSubmitError(null);
    const trimmedName = name.trim();
    const token = beginProjectOpen(trimmedName);
    try {
      await projectNewWorkspace({
        parentFolder,
        name: trimmedName,
        canvas: {
          width: size.width,
          height: size.height,
          fpsNum: fps.num,
          fpsDen: fps.den,
        },
      });
      handoffProjectOpenToEditor(token);
      onCreated();
    } catch (e) {
      cancelProjectOpen(token);
      // The refusal carries no path — main composed the same target this dialog
      // is already previewing — so hand the copy map that, not a parsed-back one.
      setSubmitError(describeCreateError(e, previewPath ?? "", t));
      setBusy(false);
    }
  }, [canCreate, parentFolder, name, size, fps, previewPath, t, onCreated]);

  return (
    <AppDialog
      title={t("new_project.title")}
      onClose={busy ? undefined : onCancel}
      panelClassName="new-project-panel"
    >
        <label className="new-project-row">
          <span>{t("new_project.name")}</span>
          <AppInput
            value={name}
            placeholder={t("new_project.name_placeholder")}
            ariaLabel={t("new_project.name")}
            onValueChange={setName}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canCreate) {
                e.preventDefault();
                void submit();
              }
            }}
            spellCheck={false}
            disabled={busy}
            autoFocus
          />
          {nameValidationKey && name.length > 0 && (
            <span className="new-project-validation">
              {t(nameValidationKey)}
            </span>
          )}
        </label>

        <div className="new-project-row">
          <span>{t("new_project.parent_folder")}</span>
          <div className="new-project-folder">
            <span
              className="new-project-folder-path"
              title={parentFolder}
            >
              {parentFolder || t("new_project.parent_folder_placeholder")}
            </span>
            <Button onClick={pickParent} disabled={busy}>
              {t("new_project.choose_folder")}
            </Button>
          </div>
        </div>

        {previewPath && (
          <p className="new-project-preview" title={previewPath}>
            <span aria-hidden="true">→ </span>
            {previewPath}
          </p>
        )}
        <p className="new-project-hint">{t("new_project.collects_hint")}</p>

        <div className="new-project-row">
          <span>{t("new_project.resolution")}</span>
          <AppSelect
            value={resolutionValue}
            onValueChange={(v) => {
              // Custom is a MODE, not a size: it reveals the fields and keeps
              // whatever size was last shown as their starting point.
              if (v === "custom") {
                setCustomSize(true);
                return;
              }
              setCustomSize(false);
              const [w, h] = v.split("x");
              setSize({ width: Number(w), height: Number(h) });
            }}
            disabled={busy}
            ariaLabel={t("new_project.resolution")}
            options={[
              ...RESOLUTION_PRESETS.map((r) => ({
                value: `${r.width}x${r.height}`,
                label: resolutionLabel(r),
              })),
              { value: "custom", label: t("new_project.resolution_custom") },
            ]}
          />
        </div>

        {customSize && (
          <div className="new-project-row">
            <span>{t("new_project.custom_size")}</span>
            <div className="new-project-size-fields">
              {/* Deliberately NO min/max on the fields, for the reason Settings ›
                  Canvas gives: Base UI clamps the value it reports while leaving the
                  typed text alone, so a typed 9000 would read 9000 and create 7680.
                  One authority (the validator), one visible message. */}
              <AppNumberField
                value={size.width}
                disabled={busy}
                step={2}
                align="center"
                ariaLabel={t("new_project.width")}
                onValueChange={(v) => setSize((s) => ({ ...s, width: v }))}
              />
              <span aria-hidden="true">×</span>
              <AppNumberField
                value={size.height}
                disabled={busy}
                step={2}
                align="center"
                ariaLabel={t("new_project.height")}
                onValueChange={(v) => setSize((s) => ({ ...s, height: v }))}
              />
            </div>
            {sizeError !== null && (
              <span className="new-project-validation" role="alert">
                {sizeError}
              </span>
            )}
          </div>
        )}

        <div className="new-project-row">
          <span>{t("new_project.frame_rate")}</span>
          <AppSelect
            value={`${fps.num}/${fps.den}`}
            onValueChange={(v) => {
              const [num, den] = v.split("/");
              setFps({ num: Number(num), den: Number(den) });
            }}
            disabled={busy}
            ariaLabel={t("new_project.frame_rate")}
            options={FPS_OPTIONS.map((f) => ({
              value: `${f.num}/${f.den}`,
              label: fpsLabel(f, t),
            }))}
          />
        </div>

        {submitError && (
          <p className="new-project-error">{submitError}</p>
        )}

        <footer className="new-project-actions">
          <Button size="lg" onClick={onCancel} disabled={busy}>
            {t("new_project.cancel")}
          </Button>
          <Button
            variant="default"
            size="lg"
            onClick={submit}
            disabled={!canCreate}
          >
            {busy ? t("new_project.creating") : t("new_project.create")}
          </Button>
        </footer>
    </AppDialog>
  );
}

function formatLastOpened(iso: string, t: TFunction): string {
  const opened = new Date(iso);
  if (isNaN(opened.getTime())) return iso;
  const now = new Date();
  const diffMs = now.getTime() - opened.getTime();
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diffMs < minute) return t("startup.time_just_now");
  if (diffMs < hour) {
    return t("startup.time_minutes_ago", {
      count: Math.floor(diffMs / minute),
    });
  }
  if (diffMs < day) {
    return t("startup.time_hours_ago", { count: Math.floor(diffMs / hour) });
  }
  if (diffMs < 7 * day) {
    return t("startup.time_days_ago", { count: Math.floor(diffMs / day) });
  }
  return opened.toLocaleDateString();
}
