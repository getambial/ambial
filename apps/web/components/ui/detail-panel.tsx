"use client";

import { X } from "lucide-react";
import { type HTMLAttributes, type ReactNode, useCallback, useEffect, useId, useRef } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { IconButton } from "./icon-button";

export type DetailPanelProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title: ReactNode;
  eyebrow?: ReactNode;
  /** Status or summary shown under the title. */
  meta?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  /** Actions pinned to the bottom of the panel. Keep one primary action. */
  footer?: ReactNode;
};

/**
 * Details for the record selected in a list, shown beside it so the list keeps its place.
 * The caller decides placement: a sticky column on wide screens, the full width on narrow ones.
 */
export function DetailPanel({
  title,
  eyebrow,
  meta,
  onClose,
  closeLabel = t("controls.closeDetails"),
  footer,
  className,
  children,
  ...props
}: DetailPanelProps) {
  const titleId = useId();
  return (
    <section
      {...props}
      aria-labelledby={titleId}
      data-slot="detail-panel"
      className={cn(
        "flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-surface",
        className,
      )}
    >
      <header className="flex items-start justify-between gap-3 border-b border-border py-3 pr-2 pl-5">
        <div className="min-w-0 pt-1">
          {eyebrow ? (
            <div className="mb-0.5 text-caption text-muted-foreground">{eyebrow}</div>
          ) : null}
          <h2 id={titleId} className="text-section break-words">
            {title}
          </h2>
          {meta ? <div className="mt-1.5">{meta}</div> : null}
        </div>
        {onClose ? (
          <IconButton label={closeLabel} onClick={onClose}>
            <X />
          </IconButton>
        ) : null}
      </header>
      <div className="grid min-h-0 flex-1 content-start gap-6 overflow-y-auto px-5 py-5">
        {children}
      </div>
      {footer ? (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-subtle px-5 py-3">
          {footer}
        </footer>
      ) : null}
    </section>
  );
}

export type DetailSectionProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title: ReactNode;
  /** A quiet link or button beside the section title. */
  action?: ReactNode;
};

/** A titled group inside a detail panel. */
export function DetailSection({
  title,
  action,
  className,
  children,
  ...props
}: DetailSectionProps) {
  const titleId = useId();
  return (
    <section {...props} aria-labelledby={titleId} className={cn("grid gap-3", className)}>
      <div className="flex min-h-6 items-center justify-between gap-3">
        <h3 id={titleId} className="text-caption font-medium text-muted-foreground">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Below this width the detail panel replaces the list rather than sitting beside it. */
const stackedQuery = "(max-width: 1023px)";

/**
 * Keeps a list and its detail panel usable together. When a record opens, the panel is
 * scrolled fully into view if its actions would be below the fold. On narrow screens, where
 * the panel replaces the list, closing it returns to the list position the person left.
 * Call `rememberListPosition` when a row is opened.
 */
export function useDetailPanelReveal(openId: string | undefined) {
  const panelRef = useRef<HTMLDivElement>(null);
  const listScroll = useRef<number | null>(null);
  useEffect(() => {
    const panel = panelRef.current;
    const stacked = window.matchMedia(stackedQuery).matches;
    if (openId && panel) {
      if (stacked || panel.getBoundingClientRect().bottom > window.innerHeight) {
        panel.scrollIntoView({ block: "start" });
      }
    } else if (!openId && listScroll.current !== null) {
      window.scrollTo({ top: listScroll.current });
      listScroll.current = null;
    }
  }, [openId]);
  const rememberListPosition = useCallback(() => {
    if (window.matchMedia(stackedQuery).matches) listScroll.current = window.scrollY;
  }, []);
  return { panelRef, rememberListPosition };
}
