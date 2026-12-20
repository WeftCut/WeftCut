import type { ReactNode } from "react";

interface PanelEmptyStateProps {
  as?: "div" | "aside" | "section";
  ariaLabel?: string | undefined;
  testId?: string | undefined;
  className?: string | undefined;
  title?: string | undefined;
  message: ReactNode;
  messageClassName?: string | undefined;
  detail?: ReactNode;
}

/** Shared top-left empty state for tool Panels so sibling tabs align on one
 *  inset and type scale (`--panel-inset`, `styles/workspace.css`). */
export function PanelEmptyState({
  as: Tag = "div",
  ariaLabel,
  testId,
  className,
  title,
  message,
  messageClassName,
  detail,
}: PanelEmptyStateProps) {
  return (
    <Tag
      className={className ? `panel-empty ${className}` : "panel-empty"}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {title !== undefined && <p className="panel-empty-title">{title}</p>}
      <p className={messageClassName}>{message}</p>
      {detail !== undefined && <p className="panel-empty-detail">{detail}</p>}
    </Tag>
  );
}
