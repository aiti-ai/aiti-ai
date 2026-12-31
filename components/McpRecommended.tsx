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
export interface McpRecommendedAdapterState {
  installed: boolean;
  disabled: boolean;
  blocked: boolean;
  targetPath?: string;
  canEnableProject: boolean;
  busy: boolean;
  onEnable: () => void;
  onDisable: () => void;
  onEnableProject: () => void;
}

export function McpRecommendedDetail({
  item,
  installSource,
  servers,
  busy,
  controlsBusy,
  failure,
  adapterState,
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
  /** pi-mcp-adapter effective state when the adapter is active. */
  adapterState?: McpRecommendedAdapterState;
  onAdd: (item: McpRecommendedItem) => void;
  onConfigure: (item: McpRecommendedItem) => void;
  onOpenInAdd: (item: McpRecommendedItem) => void;
  onShowServer: (server: McpServerInfo) => void;
}) {
  const { t, locale } = useI18n();
  const localInstalled = mcpRecommendedInstalledServer(item, servers);
  const adapter = adapterState;
  const installed = adapter ? adapter.installed : localInstalled !== undefined;
  const needsFields = mcpRecommendedNeedsFields(item);
  const action = mcpRecommendedPrimaryAction(installed, needsFields);
  const transport = mcpRecommendedTransport(item);
  const target = revealHiddenCharacters(mcpRecommendedTarget(item));
  const title = revealHiddenCharacters(mcpRecommendedText(item.title, locale));
  const category = item.category ? revealHiddenCharacters(mcpRecommendedText(item.category, locale)) : undefined;
  const description = revealHiddenCharacters(mcpRecommendedText(item.description, locale));
  const disabled = busy || controlsBusy || adapter?.busy === true;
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
            {adapter ? (
              <>
                {adapter.installed && localInstalled && (
                  <ConfigButton size="small" disabled={disabled} onClick={() => onShowServer(localInstalled)}>
                    {t("mcp.recommended.showAdded")}
                  </ConfigButton>
                )}
                {!adapter.installed && (
                  <ConfigButton
                    variant="primary"
                    size="small"
                    disabled={disabled}
                    aria-busy={busy || undefined}
                    onClick={() => (needsFields ? onConfigure(item) : onAdd(item))}
                  >
                    {busy ? t("mcp.recommended.adding") : needsFields ? t("mcp.recommended.configureAdd") : t("mcp.recommended.add")}
                  </ConfigButton>
                )}
                {adapter.installed && adapter.disabled && (
                  <>
                    <ConfigButton variant="primary" size="small" disabled={disabled} onClick={adapter.onEnable}>
                      {t("mcp.recommended.enable")}
                    </ConfigButton>
                    {adapter.canEnableProject && (
                      <ConfigButton size="small" disabled={disabled} onClick={adapter.onEnableProject}>
                        {t("mcp.recommended.enableProject")}
                      </ConfigButton>
                    )}
                  </>
                )}
                {adapter.installed && !adapter.disabled && (
                  <ConfigButton size="small" disabled={disabled} onClick={adapter.onDisable}>
                    {t("mcp.recommended.disable")}
                  </ConfigButton>
                )}
              </>
            ) : (
              <ConfigButton
                variant="primary"
                size="small"
                disabled={disabled}
                aria-busy={busy || undefined}
                onClick={() => {
                  if (action === "show" && localInstalled) onShowServer(localInstalled);
                  else if (action === "configure") onConfigure(item);
                  else onAdd(item);
                }}
              >
                {primaryLabel}
              </ConfigButton>
            )}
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
        {item.adapter && Object.keys(item.adapter).length > 0 && (
          <ConfigDetailGridRow label={t("mcp.recommended.adapterDefaults")} tone="plain" mono className="mcp-config-code">
            {Object.entries(item.adapter).map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`).join(", ")}
          </ConfigDetailGridRow>
        )}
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
      {adapter?.targetPath && (
        <p className="mcp-config-line is-dim">{t("mcp.recommended.adapterTarget", { path: revealHiddenCharacters(adapter.targetPath) })}</p>
      )}
      {adapter?.installed && adapter.disabled && (
        <p className="mcp-config-line is-warning">{t("mcp.recommended.disabled")}</p>
      )}
      {adapter?.installed && adapter.blocked && (
        <p className="mcp-config-line is-warning">{t("mcp.recommended.adapterBlocked")}</p>
      )}
      {failure && (
        <p role="alert" className="mcp-config-line is-error">
          {t("mcp.recommended.addFailed")} {failure}
        </p>
      )}
    </ConfigDetailStack>
  );
}
