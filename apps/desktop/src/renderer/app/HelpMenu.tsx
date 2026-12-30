import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Menu, MenuItem, MenuSeparator } from "../menu/Menu";
import type { AppVersions } from "../../shared/ipc";
import { AboutDialog } from "./AboutDialog";
import { DiagnosticReport } from "./DiagnosticReport";
import { UpdateDialog } from "./UpdateDialog";
import { releaseHistory } from "../releaseNotes/releaseNotes";
import { ReleaseNotesDialog } from "../releaseNotes/ReleaseNotesDialog";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { showExampleProjects } from "../examples/exampleProjectsStore";

/// The Help menu — the in-app update check (UpdateDialog), issue reporting
/// (diagnostic export + a GitHub draft), this version's release notes and the
/// About box, and the way to the example projects. Self-contained: the dialog
/// open state lives here, so AppMenuBar stays prop-driven chrome; the examples
/// dialog is the editor's (`ExampleProjectsHost`), since a walkthrough step
/// brings it up too.
export function HelpMenu() {
  const { t } = useTranslation();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // The renderer bundle has no package.json access: the version identity comes
  // from main, once, for About and What's New alike.
  const [versions, setVersions] = useState<AppVersions | null>(null);
  useEffect(() => {
    let alive = true;
    window.api.app.versions()
      .then((next) => { if (alive) setVersions(next); })
      .catch(() => {
        // Version identity is informational; About shows "…" without it.
      });
    return () => { alive = false; };
  }, []);
  const notes = versions === null ? [] : releaseHistory(versions.app);
  return (
    <>
      <Menu label={t("menu.help")}>
        <MenuItem
          label={t("help.keyboard_shortcuts")}
          onSelect={() => setShortcutsOpen(true)}
        />
        <MenuItem
          label={t("help.example_projects")}
          onSelect={() => showExampleProjects("threads")}
        />
        <MenuSeparator />
        <MenuItem
          label={t("help.check_updates")}
          onSelect={() => setUpdatesOpen(true)}
        />
        <MenuItem
          label={t("help.report_issue")}
          onSelect={() => setReportOpen(true)}
        />
        <MenuItem
          label={t("help.whats_new")}
          disabled={notes.length === 0}
          onSelect={() => setNotesOpen(true)}
        />
        <MenuSeparator />
        <MenuItem
          label={t("help.about")}
          onSelect={() => setAboutOpen(true)}
        />
      </Menu>
      {aboutOpen && <AboutDialog versions={versions} onClose={() => setAboutOpen(false)} />}
      {updatesOpen && <UpdateDialog onClose={() => setUpdatesOpen(false)} />}
      {notesOpen && (
        <ReleaseNotesDialog notes={notes} onClose={() => setNotesOpen(false)} />
      )}
      {reportOpen && <DiagnosticReport onClose={() => setReportOpen(false)} />}
      {shortcutsOpen && <KeyboardShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
    </>
  );
}
