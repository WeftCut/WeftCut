// The start screen's way to the example projects: one quiet line under New
// and Open, for the user with no project of their own yet (ADR 0204).
import { useTranslation } from "react-i18next";
import { FilmIcon } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";
import { showExampleProjects } from "./exampleProjectsStore";

export function ExampleEntry({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="startup-example-link" onClick={showExampleProjects} disabled={disabled}>
      <AppIcon icon={FilmIcon} size="body" strokeWidth={1.5} aria-hidden />
      <span className="startup-example-link-title">{t("startup.example_entry_title")}</span>
      <span className="startup-example-link-sep" aria-hidden="true">·</span>
      <span className="startup-example-link-detail">{t("startup.example_entry_detail")}</span>
    </button>
  );
}
