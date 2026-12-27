"use client";

import type { CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getPiWebChangelogUrl } from "@/lib/app-update";

/**
 * Small "changelog" link rendered next to update actions.
 *
 * Opens the docs site's changelog page (localized) in a new tab, so the
 * operator can see what changed before installing anything.
 */
export function ChangelogLink({ compact, style }: { compact?: boolean; style?: CSSProperties }) {
  const { t, locale } = useI18n();
  return (
    <a
      href={getPiWebChangelogUrl(locale)}
      target="_blank"
      rel="noopener noreferrer"
      title={t("updateCenter.changelog")}
      style={{
        display: "inline-flex",
        alignItems: "center",
        alignSelf: "center",
        flexShrink: 0,
        gap: 2,
        padding: "2px 4px",
        borderRadius: 4,
        fontSize: compact ? 11 : 12,
        color: "var(--text-muted)",
        textDecoration: "none",
        whiteSpace: "nowrap",
        ...style,
      }}
    >
      {t("updateCenter.changelog")}
      <span aria-hidden="true">↗</span>
    </a>
  );
}
