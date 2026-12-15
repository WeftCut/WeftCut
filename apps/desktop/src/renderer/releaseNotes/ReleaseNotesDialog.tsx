import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppVersions } from "../../shared/ipc";

import { AppDialog } from "../components/AppDialog";
import { openExternal, RELEASES_URL } from "../app/links";
import { Button } from "@/components/ui/button";
import { setAppSettings, useAppSettingsLoaded, useAppSettingsStore } from "../settings/appSettingsStore";
import { launchReleaseNotes, releaseHistory, releaseSummary, type Block, type Inline, type ListItem, type ReleaseNotes } from "./releaseNotes";
import { useLaunchNotesShowing } from "./launchNotesShowing";
import { useProjectTrust } from "../motifs/projectTrust";

interface ReleaseNotesDialogProps {
  notes: readonly ReleaseNotes[];
  onClose: () => void;
}

function FullNotes({ version }: { version: string }) {
  const { t } = useTranslation();
  return (
    <Button variant="ghost" size="lg" className="mr-auto"
      onClick={() => openExternal(`${RELEASES_URL}/tag/v${version}`)}>
      {t("help.release_notes_full")}
    </Button>
  );
}

export function ReleaseNotesDialog({ notes, onClose }: ReleaseNotesDialogProps) {
  const { t, i18n } = useTranslation();
  const summaries = notes.map(releaseSummary);
  const latest = summaries[0];
  if (!latest) return null;
  const multiple = summaries.length > 1;
  const advice = summaries.filter(note => note.advice.length > 0);
  return (
    <AppDialog
      title={multiple ? t("help.release_notes_history") : t("help.release_notes_title", { version: latest.version })}
      onClose={onClose}
      dismissOnPointerOutside={false}
      panelClassName="settings-panel release-notes-dialog"
    >
      <div className="settings-body">
        <div className="settings-card release-notes">
          {!i18n.language.startsWith("en") && (
            <p className="settings-blurb">{t("help.release_notes_language")}</p>
          )}
          {advice.length > 0 && (
            <section className="release-advice">
              <strong>{t("help.release_notes_advice")}</strong>
              {advice.map(note => (
                <div key={note.version}>
                  {multiple && <span className="release-advice-version">{note.version}</span>}
                  <div>{note.advice.map((block, i) => <NotesBlock key={i} block={block} />)}</div>
                </div>
              ))}
            </section>
          )}
          {multiple ? summaries.map((note, index) => (
            <details className="release-version" key={note.version} open={index === 0}>
              <summary>
                <strong>{note.version}</strong>
                <span><Inlines parts={note.title} /></span>
                {index === 0 && <small>{t("help.release_notes_latest")}</small>}
              </summary>
              {note.blocks.map((block, i) => <NotesBlock key={i} block={block} />)}
              <FullNotes version={note.version} />
            </details>
          )) : latest.blocks.map((block, i) => <NotesBlock key={i} block={block} />)}
        </div>
      </div>
      <footer className="release-notes-footer">
        {!multiple && <FullNotes version={latest.version} />}
        <Button variant="default" size="lg" onClick={onClose} autoFocus>
          {t("help.release_notes_close")}
        </Button>
      </footer>
    </AppDialog>
  );
}

/// Closing the launch dialog acknowledges all included versions at once.
/// Help opens the full history without changing this marker.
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
