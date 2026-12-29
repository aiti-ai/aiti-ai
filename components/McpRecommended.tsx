"use client";

import type { McpRecommendedItem } from "@/lib/mcp-recommended";
import {
  mcpRecommendedNeedsFields,
  mcpRecommendedTarget,
  mcpRecommendedText,
  mcpRecommendedTransport,
} from "@/lib/mcp-recommended";
import type { McpInstallSourceProfile } from "@/lib/ext/mcp-install-source";
import { revealHiddenCharacters } from "@/lib/mcp-server-display";
import { useI18n } from "@/hooks/useI18n";
import {
  ConfigButton,
  ConfigDetailActions,
  ConfigDetailGrid,
  ConfigDetailGridRow,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigDetailTitle,
  ConfigScopeTag,
} from "./SettingsUi.tsx";
import {
  mcpRecommendedInstalledServer,
  mcpRecommendedInstallSourceKey,
  mcpRecommendedPrimaryAction,
} from "./mcp-recommended-helpers.ts";
import type { McpServerInfo } from "@/lib/api-types";

/**
 * Settings › MCP's recommended-item detail: description, command/URL, the
 * detected download source, and the add flow. Entries with placeholder fields
 * open the add pane (configure) while the rest add directly to the global
 * mcp.json; an already-installed name jumps to that row instead.
 */
export function McpRecommendedDetail({
  item,
  installSource,
  servers,
  busy,
  controlsBusy,
  failure,
  onAdd,
  onConfigure,
  onOpenInAdd,
  onShowServer,
}: {
  item: McpRecommendedItem;
  installSource: McpInstallSourceProfile;
  servers: readonly McpServerInfo[];
  /** This item's direct add is on its way. */
  busy: boolean;
  /** Another change, save or load is on its way. */
  controlsBusy: boolean;
  /** Why the last direct add of this item failed, already translated. */
  failure: string | null;
  onAdd: (item: McpRecommendedItem) => void;
  onConfigure: (item: McpRecommendedItem) => void;
  onOpenInAdd: (item: McpRecommendedItem) => void;
  onShowServer: (server: McpServerInfo) => void;
}) {
  const { t, locale } = useI18n();
  const installed = mcpRecommendedInstalledServer(item, servers);
  const needsFields = mcpRecommendedNeedsFields(item);
  const action = mcpRecommendedPrimaryAction(installed !== undefined, needsFields);
  const transport = mcpRecommendedTransport(item);
  const target = revealHiddenCharacters(mcpRecommendedTarget(item));
  const title = revealHiddenCharacters(mcpRecommendedText(item.title, locale));
  const category = item.category ? revealHiddenCharacters(mcpRecommendedText(item.category, locale)) : undefined;
  const description = revealHiddenCharacters(mcpRecommendedText(item.description, locale));
  const disabled = busy || controlsBusy;
  const primaryLabel = action === "show"
    ? t("mcp.recommended.showAdded")
    : action === "configure"
      ? t("mcp.recommended.configureAdd")
      : busy
        ? t("mcp.recommended.adding")
        : t("mcp.recommended.add");

  return (
    <ConfigDetailStack>
      <div className="config-detail-heading">
        <ConfigDetailHeader>
          <ConfigDetailHeaderInfo>
            <ConfigScopeTag scope="global">{category ?? t("mcp.recommended.group")}</ConfigScopeTag>
            <ConfigDetailTitle>{title}</ConfigDetailTitle>
          </ConfigDetailHeaderInfo>
          <ConfigDetailActions>
            <ConfigButton
              variant="primary"
              size="small"
              disabled={disabled}
              aria-busy={busy || undefined}
              onClick={() => {
                if (action === "show" && installed) onShowServer(installed);
                else if (action === "configure") onConfigure(item);
                else onAdd(item);
              }}
            >
              {primaryLabel}
            </ConfigButton>
            <ConfigButton size="small" disabled={disabled} onClick={() => onOpenInAdd(item)}>
              {t("mcp.recommended.openInAdd")}
            </ConfigButton>
          </ConfigDetailActions>
        </ConfigDetailHeader>
      </div>

      <p className="mcp-config-line mcp-recommended-description">{description}</p>

      <ConfigDetailGrid>
        {category && (
          <ConfigDetailGridRow label={t("mcp.recommended.category")}>{category}</ConfigDetailGridRow>
        )}
        <ConfigDetailGridRow label={t("mcp.detail.transport")}>
          {t(`mcp.transport.${transport}`)}
        </ConfigDetailGridRow>
        <ConfigDetailGridRow
          label={transport === "http" ? t("mcp.detail.url") : t("mcp.detail.command")}
          tone="plain"
          mono
          className="mcp-config-code"
        >
          {target}
        </ConfigDetailGridRow>
        <ConfigDetailGridRow label={t("mcp.recommended.source")}>
          {t(mcpRecommendedInstallSourceKey(item, installSource))}
        </ConfigDetailGridRow>
        {item.homepage && (
          <ConfigDetailGridRow label={t("mcp.recommended.homepage")} tone="plain">
            <a className="mcp-recommended-link" href={item.homepage} target="_blank" rel="noopener noreferrer">
              {revealHiddenCharacters(item.homepage)}
            </a>
          </ConfigDetailGridRow>
        )}
      </ConfigDetailGrid>

      {needsFields && !installed && (
        <p className="mcp-config-line is-warning">{t("mcp.recommended.setup")}</p>
      )}
      {!needsFields && !installed && (
        <p className="mcp-config-line is-dim">{t("mcp.recommended.addedHint")}</p>
      )}
      {failure && (
        <p role="alert" className="mcp-config-line is-error">
          {t("mcp.recommended.addFailed")} {failure}
        </p>
      )}
    </ConfigDetailStack>
  );
}
