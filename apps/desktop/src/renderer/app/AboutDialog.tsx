import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  CheckIcon,
  ClapperboardIcon,
  CopyIcon,
  StarIcon,
  type LucideProps,
} from "lucide-react";

import { AppDialog } from "../components/AppDialog";
import { AppIcon } from "@/components/AppIcon";
import { Button } from "@/components/ui/button";
import type { AppVersions } from "../../shared/ipc";
import {
  AUTHOR_URL,
  LICENSE_URL,
  openExternal,
  REPO_URL,
  THIRD_PARTY_NOTICES_URL,
} from "./links";

interface AboutDialogProps {
  /// Null until main answers; the version reads "…" meanwhile.
  versions: AppVersions | null;
  onClose: () => void;
}

/// Brand mark shaped to AppIcon's LucideProps contract so it scales with the
/// layout theme alongside lucide glyphs.
function GitHubMark({ className, ...props }: LucideProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      {...props}
    >
      <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.64 3.01 8.58 7.18 9.97.52.1.72-.23.72-.5 0-.25-.01-1.08-.01-1.95-2.92.63-3.54-1.24-3.54-1.24-.48-1.21-1.17-1.53-1.17-1.53-.95-.65.07-.64.07-.64 1.05.07 1.61 1.08 1.61 1.08.94 1.6 2.46 1.14 3.06.87.09-.68.37-1.14.67-1.4-2.33-.26-4.78-1.17-4.78-5.19 0-1.15.41-2.09 1.08-2.82-.11-.26-.47-1.33.1-2.78 0 0 .88-.28 2.89 1.08a10.1 10.1 0 0 1 5.26 0c2-1.36 2.88-1.08 2.88-1.08.58 1.45.22 2.52.11 2.78.67.73 1.08 1.67 1.08 2.82 0 4.03-2.46 4.92-4.8 5.18.38.33.71.97.71 1.96 0 1.42-.01 2.56-.01 2.91 0 .28.19.61.73.5A10.5 10.5 0 0 0 22.5 12c0-5.8-4.7-10.5-10.5-10.5Z" />
    </svg>
  );
}

/// The Help → About box: brand hero, maintainer card, license links, and a
/// footer pairing environment copy with the GitHub support link. Layout
/// classes live in misc.css.
export function AboutDialog({ versions, onClose }: AboutDialogProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  // "Copied" feedback reverts after a beat so the button is reusable.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copyVersionInfo = () => {
    const info = versions
      ? `WeftCut ${versions.app} | Electron ${versions.electron} | Chrome ${versions.chrome} | ${versions.platform} ${versions.arch}`
      : "WeftCut";
    void navigator.clipboard
      .writeText(info)
      .then(() => setCopied(true))
      .catch(() => {
        // Clipboard can be unavailable (permissions); the copy is a courtesy.
      });
  };

  return (
    <AppDialog
      title={t("help.about")}
      onClose={onClose}
      panelClassName="settings-panel about-dialog-panel"
    >
      <div className="settings-body">
        <div className="about-dialog">
          <div className="about-hero">
            <img
              className="about-logo"
              src="./icons/icon.svg"
              alt=""
              aria-hidden
              width={52}
              height={52}
            />
            <p className="about-name">{t("app.title")}</p>
            <p className="about-version">
              {t("help.version", { version: versions?.app ?? "…" })}
            </p>
          </div>
          <div className="about-content">
            <section className="about-author-card">
              <div className="about-author-avatar" aria-hidden>
                <AppIcon icon={ClapperboardIcon} size="heading" />
              </div>
              <div className="about-author-identity">
                <p className="about-author-role">{t("help.author_role")}</p>
                <p className="about-author-name">{t("help.author_name")}</p>
              </div>
              <div className="about-author-links">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => openExternal(AUTHOR_URL)}
                  title={AUTHOR_URL}
                >
                  <AppIcon icon={GitHubMark} size="body" aria-hidden />
                  <span>{t("help.author_github")}</span>
                </Button>
              </div>
            </section>
            <div className="about-legal">
              {/* License + notices lines carry inline links; Trans swaps the
                  <mit>/<notices> tags in the locale strings for link buttons. */}
              <p className="about-meta">
                <Trans
                  i18nKey="help.license_mit"
                  components={{
                    mit: (
                      <button
                        type="button"
                        className="about-link"
                        onClick={() => openExternal(LICENSE_URL)}
                      />
                    ),
                  }}
                />
              </p>
              <p className="about-meta">
                <Trans
                  i18nKey="help.third_party"
                  components={{
                    notices: (
                      <button
                        type="button"
                        className="about-link"
                        onClick={() => openExternal(THIRD_PARTY_NOTICES_URL)}
                      />
                    ),
                  }}
                />
              </p>
            </div>
          </div>
        </div>
      </div>
      <footer className="about-footer">
        <Button variant="secondary" onClick={copyVersionInfo}>
          <AppIcon icon={copied ? CheckIcon : CopyIcon} size="body" aria-hidden />
          <span>{copied ? t("help.copied") : t("help.copy_version")}</span>
        </Button>
        <Button
          variant="default"
          onClick={() => openExternal(REPO_URL)}
          title={REPO_URL}
        >
          <AppIcon icon={StarIcon} size="body" aria-hidden />
          <span>{t("help.support_project")}</span>
        </Button>
      </footer>
    </AppDialog>
  );
}
