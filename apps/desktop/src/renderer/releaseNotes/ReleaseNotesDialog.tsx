import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  InfoIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { AppVersions } from "../../shared/ipc";

import { AppDialog } from "../components/AppDialog";
import { AppIcon } from "@/components/AppIcon";
import { openExternal, RELEASES_URL } from "../app/links";
import { Button } from "@/components/ui/button";
import { setAppSettings, useAppSettingsLoaded, useAppSettingsStore } from "../settings/appSettingsStore";
import {
  launchOriginVersion,
  launchReleaseNotes,
  releaseHistory,
  releaseSummary,
  type Block,
  type Inline,
  type ListItem,
  type ReleaseNotes,
} from "./releaseNotes";
import { useLaunchNotesShowing } from "./launchNotesShowing";
import { useProjectTrust } from "../motifs/projectTrust";

interface ReleaseNotesDialogProps {
  notes: readonly ReleaseNotes[];
  /// Set when opened after an app upgrade; absent on first install and Help → What's New.
  fromVersion?: string | undefined;
  dismissOnPointerOutside?: boolean;
  onClose: () => void;
}

function FullNotesLink({ version }: { version: string }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="release-full-link"
      onClick={() => openExternal(`${RELEASES_URL}/tag/v${version}`)}
    >
      <span>{t("help.release_notes_full")}</span>
      <AppIcon icon={ExternalLinkIcon} size="caption" aria-hidden />
    </button>
  );
}

function AdviceBox({ blocks }: { blocks: readonly Block[] }) {
  const { t } = useTranslation();
  if (blocks.length === 0) return null;
  return (
    <aside className="release-note-callout">
      <div className="release-note-callout-head">
        <AppIcon icon={InfoIcon} size="caption" aria-hidden />
        <span>{t("help.release_notes_advice")}</span>
      </div>
      <div className="release-note-callout-body">
        {blocks.map((block, i) => <NotesBlock key={i} block={block} />)}
      </div>
    </aside>
  );
}

export function ReleaseNotesDialog({ notes, fromVersion, dismissOnPointerOutside = true, onClose }: ReleaseNotesDialogProps) {
  const { t, i18n } = useTranslation();
  const summaries = notes.map(releaseSummary);
  const latest = summaries[0];
  if (!latest) return null;
  const multiple = summaries.length > 1;
  const isUpgrade = Boolean(fromVersion);
  const showEnglishHint = !i18n.language.startsWith("en");

  const headerExtra = isUpgrade && !multiple ? (
    <span className="release-range-pill">{fromVersion} → {latest.version}</span>
  ) : undefined;

  return (
    <AppDialog
      title={multiple ? t("help.release_notes_history") : t("help.release_notes_title", { version: latest.version })}
      headerExtra={headerExtra}
      onClose={onClose}
      dismissOnPointerOutside={dismissOnPointerOutside}
      panelClassName="settings-panel release-notes-dialog"
    >
      <div className="settings-body">
        <div className="settings-card release-notes">
          {multiple && isUpgrade && (
            <div className="release-upgrade-strip">
              <span className="release-range-pill">{fromVersion} → {latest.version}</span>
              <span className="release-upgrade-strip-text">
                {t("help.release_notes_versions_included", { count: summaries.length })}
              </span>
            </div>
          )}

          {multiple ? (
            <div className="release-version-list">
              {summaries.map((note, index) => (
                <details className="release-version" key={note.version} open={index === 0}>
                  <summary className="release-version-summary">
                    <AppIcon icon={ChevronRightIcon} size="body" className="release-version-chevron" aria-hidden />
                    <strong className="release-version-number">{note.version}</strong>
                    <span className="release-version-title"><Inlines parts={note.title} /></span>
                    {index === 0 && (
                      <span className="release-badge release-badge--latest">
                        {t("help.release_notes_latest")}
                      </span>
                    )}
                    {index > 0 && isUpgrade && note.advice.length > 0 && (
                      <span className="release-badge release-badge--notice">
                        <AppIcon icon={TriangleAlertIcon} size="micro" aria-hidden />
                        {t("help.release_notes_notice_badge")}
                      </span>
                    )}
                  </summary>
                  <div className="release-version-body">
                    {note.blocks.map((block, i) => <NotesBlock key={i} block={block} />)}
                    <AdviceBox blocks={note.advice} />
                    <div className="release-version-actions">
                      <FullNotesLink version={note.version} />
                    </div>
                  </div>
                </details>
              ))}
            </div>
          ) : (
            <>
              {latest.title.length > 0 && (
                <p className="release-single-subtitle"><Inlines parts={latest.title} /></p>
              )}
              {latest.blocks.map((block, i) => <NotesBlock key={i} block={block} />)}
              <AdviceBox blocks={latest.advice} />
            </>
          )}
        </div>
      </div>
      <footer className="release-notes-footer">
        <div className="release-notes-footer-meta">
          {!multiple && <FullNotesLink version={latest.version} />}
          {showEnglishHint && (
            <span className="release-notes-lang">{t("help.release_notes_language")}</span>
          )}
        </div>
        <Button variant="default" size="lg" onClick={onClose} autoFocus>
          {t("help.release_notes_close")}
        </Button>
      </footer>
    </AppDialog>
  );
}

/// Closing the launch dialog acknowledges all included versions at once.
/// Help opens the full history without changing this marker. This dialog opens
/// by itself and only once, so a backdrop click must not acknowledge it unread.
export function LaunchReleaseNotes() {
  const loaded = useAppSettingsLoaded();
  const seen = useAppSettingsStore((s) => s.settings.release_notes_seen_version);
  const [versions, setVersions] = useState<AppVersions | null>(null);
  const [closed, setClosed] = useState(false);

  useEffect(() => {
    if (import.meta.env.DEV || import.meta.env.VITE_WEFTCUT_E2E === "1") return;
    let alive = true;
    window.api.app.versions()
      .then((v) => { if (alive) setVersions(v); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const trustOpen = useProjectTrust((s) => s.open);
  const fromVersion = versions ? launchOriginVersion(seen, versions.previousApp) : undefined;
  const notes = !loaded || !versions || closed ? [] : launchReleaseNotes(releaseHistory(versions.app), seen, versions.previousApp);
  const newest = notes[0];
  const showing = !!newest && !trustOpen;
  useEffect(() => {
    useLaunchNotesShowing.setState(showing, true);
    return () => useLaunchNotesShowing.setState(false, true);
  }, [showing]);

  if (!showing) return null;
  return (
    <ReleaseNotesDialog
      notes={notes}
      fromVersion={fromVersion}
      dismissOnPointerOutside={false}
      onClose={() => {
        setClosed(true);
        void setAppSettings({ release_notes_seen_version: newest.version })
          .catch((error) => console.warn("[release-notes] seen", error));
      }}
    />
  );
}

function NotesBlock({ block }: { block: Block }) {
  switch (block.kind) {
    case "heading": return <h3><Inlines parts={block.inlines} /></h3>;
    case "paragraph": return <p><Inlines parts={block.inlines} /></p>;
    case "list": return <NotesList items={block.items} />;
  }
}

function NotesList({ items }: { items: ListItem[] }) {
  return (
    <ul>
      {items.map((item, i) => (
        <li key={i}>
          <Inlines parts={item.inlines} />
          {item.children.length > 0 && <NotesList items={item.children} />}
        </li>
      ))}
    </ul>
  );
}

function Inlines({ parts }: { parts: Inline[] }) {
  return parts.map((part, i) => {
    switch (part.kind) {
      case "text": return part.text;
      case "strong": return <strong key={i}>{part.text}</strong>;
      case "em": return <em key={i}>{part.text}</em>;
      case "code": return <code key={i}>{part.text}</code>;
    }
  });
}
