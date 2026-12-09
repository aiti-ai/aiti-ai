/**
 * aiti-provider-usage · provider 余额/配额查询扩展（pi-web 去 fork 化第二批 B1）
 *
 * 把 pi-web fork 的 provider-usage 适配器体系（15+ 家 provider，2026-09-13 落地）
 * 外迁为独立扩展；core 恢复上游 v0.9.1 原实现（8 家官方直连 + ModelsConfig 内嵌
 * Summary）。上游每次演进 provider-usage 不再与我方冲突（原 -336 替换型分歧清零）。
 *
 * 架构：
 *   - server：适配器注册表（adapters/* 自注册）+ aggregate 总览（TTL 5min、并发 3）
 *     + 单查门面；经宿主 api 分发（/api/extensions/aiti-provider-usage/*，自带门禁）
 *   - client：sessionStatsInline 插槽 = 会话统计行尾部的账号剩余额度 chip（数值 +
 *     悬停摘要）；sessionInfoPanel 插槽 = 会话信息面板「剩余额度」区块（provider
 *     列表 + 当前会话账号配额明细）。各自 feature 开关即时回落
 *   - 数据：extra.backendUsage = 宿主 get_usage 协议快照（core 上提，扩展只做展示；
 *     不轮询、不发额外请求）
 *   - 认证零配置：宿主 loader 已把 @earendil-works/* alias 到宿主 node_modules
 *     （同版本同实例），ModelRuntime.getAuth 与 core 同源
 *
 * 契约：docs/pi-web-defork-batch-2026-09-plan.md §2；插槽 lib/ext/types.ts sessionInfoPanel。
 */
import { getUsageLogin, isProviderUsageId, invalidateUsageOverviewCache, listThirdPartyUsageAdapters, listUsageAdapters, listUsageLogins, queryProviderUsage, queryUsageOverview, setHostUsageAdapterSource } from "./lib/server/index.ts";
import { configureQwenaiAuth } from "./lib/server/qianwenai-auth.ts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** Third-party dynamic adapter ids from the host slot (§4-B3b); empty on old hosts. */
function hostThirdPartyAdapterIds(): string[] {
  try {
    return listThirdPartyUsageAdapters().map((adapter) => adapter.id);
  } catch {
    return [];
  }
}

export default {
  id: "aiti-provider-usage",
  name: "Provider Usage",
  client: "dist/aiti-provider-usage.mjs",
  icon: "icons/chart-column.svg",
  // 服务出口（2026-09-17）：aiti-model-wizard 等消费方经 ctx.services 取余额总览，
  // 复用同一份 TTL 缓存/并发闸门——不新增上游请求面（跨扩展通信一律 ctx.services）
  provides: ["aiti-provider-usage.overview"],
  features: [
    {
      id: "providerUsage.enabled",
      type: "boolean",
      label: "剩余额度面板",
      placeholder: "会话信息面板余额区块（15+ 家 provider）；关闭后信息面板不显示余额区（上游同形）",
      enabled: true,
    },
    {
      id: "usageChip",
      type: "boolean",
      label: "工具条额度徽标",
      placeholder: "会话统计行尾部显示当前会话账号剩余额度（悬停看摘要，点击打开会话信息看明细）",
      enabled: true,
    },
  ],
  ui: {
    sessionInfoPanel: [{ id: "panel", label: "剩余额度" }],
    sessionStatsInline: [{ id: "quota-chip", label: "i18n:providerUsage.chip.label" }],
    // i18n：8 个 fork key 随 UI 外迁（core 已删同名 key，恢复上游 key 集）；另含
    // 上游 Summary 7 key 的自持副本——扩展自包含，不依赖 core 翻译表。
    i18n: {
      "zh-CN": {
        "providerUsage.remainingQuota": "剩余额度",
        "providerUsage.currentSession": "当前会话",
        "providerUsage.loading": "查询中…",
        "providerUsage.notQueried": "尚未查询",
        "providerUsage.limit": "限额",
        "providerUsage.exhausted": "已耗尽",
        "providerUsage.used": "已用",
        "providerUsage.stateRateLimited": "限流",
        "providerUsage.stateExhausted": "已用满",
        "providerUsage.updated": "更新于 {time}",
        "providerUsage.refresh": "刷新用量",
        "providerUsage.refreshing": "正在刷新用量",
        "providerUsage.available": "可用",
        "providerUsage.chip.label": "剩余额度",
        "providerUsage.chip.tooltip": "额度",
        "providerUsage.account": "当前会话账号",
        "providerUsage.remaining": "剩余",
        "providerUsage.quotaExceeded": "配额耗尽",
        "providerUsage.plan": "套餐",
        "providerUsage.expires": "到期",
        "providerUsage.source": "来源",
        "providerUsage.lastTurn": "上一轮",
        "providerUsage.bucket.user_quota": "基础",
        "providerUsage.bucket.add_on_quota": "扩展",
        "providerUsage.bucket.org_resource_package": "组织",
        "providerUsage.bucket.five_hour": "5小时窗口",
        "providerUsage.bucket.weekly": "周窗口",
        "providerUsage.bucket.monthly_credits": "月度额度",
        "providerUsage.loginExpired": "控制台登录已过期",
        "providerUsage.login": "登录",
        "providerUsage.loggingIn": "等待授权…",
        "providerUsage.loginOpened": "已在新窗口打开授权页，完成后自动刷新",
        "providerUsage.loginOk": "登录成功",
        "providerUsage.loginTimeout": "登录超时，请重试",
        "providerUsage.loginFailed": "登录发起失败",
      },
      "zh-TW": {
        "providerUsage.remainingQuota": "剩餘額度",
        "providerUsage.currentSession": "當前會話",
        "providerUsage.loading": "查詢中…",
        "providerUsage.notQueried": "尚未查詢",
        "providerUsage.limit": "限額",
        "providerUsage.exhausted": "已耗盡",
        "providerUsage.used": "已用",
        "providerUsage.stateRateLimited": "限流",
        "providerUsage.stateExhausted": "已用滿",
        "providerUsage.updated": "更新於 {time}",
        "providerUsage.refresh": "重新整理用量",
        "providerUsage.refreshing": "正在重新整理用量",
        "providerUsage.available": "可用",
        "providerUsage.chip.label": "剩餘額度",
        "providerUsage.chip.tooltip": "額度",
        "providerUsage.account": "當前會話帳號",
        "providerUsage.remaining": "剩餘",
        "providerUsage.quotaExceeded": "配額耗盡",
        "providerUsage.plan": "套餐",
        "providerUsage.expires": "到期",
        "providerUsage.source": "來源",
        "providerUsage.lastTurn": "上一輪",
        "providerUsage.bucket.user_quota": "基礎",
        "providerUsage.bucket.add_on_quota": "擴展",
        "providerUsage.bucket.org_resource_package": "組織",
        "providerUsage.bucket.five_hour": "5小時窗口",
        "providerUsage.bucket.weekly": "週窗口",
        "providerUsage.bucket.monthly_credits": "月度額度",
        "providerUsage.loginExpired": "控制台登入已過期",
        "providerUsage.login": "登入",
        "providerUsage.loggingIn": "等待授權…",
        "providerUsage.loginOpened": "已在新視窗開啟授權頁，完成後自動重新整理",
        "providerUsage.loginOk": "登入成功",
        "providerUsage.loginTimeout": "登入逾時，請重試",
        "providerUsage.loginFailed": "登入發起失敗",
      },
      en: {
        "feat.providerUsage.enabled": "Remaining quota panel",
        "feat.usageChip": "Quota chip",
        "feat.panel": "Remaining quota",
        "providerUsage.remainingQuota": "Remaining quota",
        "providerUsage.currentSession": "current session",
        "providerUsage.loading": "Loading…",
        "providerUsage.notQueried": "Not queried",
        "providerUsage.limit": "limit",
        "providerUsage.exhausted": "exhausted",
        "providerUsage.used": "used",
        "providerUsage.stateRateLimited": "rate limited",
        "providerUsage.stateExhausted": "used up",
        "providerUsage.updated": "Updated {time}",
        "providerUsage.refresh": "Refresh usage",
        "providerUsage.refreshing": "Refreshing usage",
        "providerUsage.available": "Available",
        "providerUsage.chip.label": "Remaining quota",
        "providerUsage.chip.tooltip": "quota",
        "providerUsage.account": "Current session account",
        "providerUsage.remaining": "Remaining",
        "providerUsage.quotaExceeded": "Quota exhausted",
        "providerUsage.plan": "Plan",
        "providerUsage.expires": "Expires",
        "providerUsage.source": "Source",
        "providerUsage.lastTurn": "Last turn",
        "providerUsage.bucket.user_quota": "Base",
        "providerUsage.bucket.add_on_quota": "Add-on",
        "providerUsage.bucket.org_resource_package": "Org",
        "providerUsage.bucket.five_hour": "5h window",
        "providerUsage.bucket.weekly": "Weekly window",
        "providerUsage.bucket.monthly_credits": "Monthly credits",
        "providerUsage.loginExpired": "Console login expired",
        "providerUsage.login": "Log in",
        "providerUsage.loggingIn": "Waiting for approval…",
        "providerUsage.loginOpened": "Authorization page opened in a new window",
        "providerUsage.loginOk": "Logged in",
        "providerUsage.loginTimeout": "Login timed out, please retry",
        "providerUsage.loginFailed": "Could not start login",
      },
    },
  },
  server: {
    startup(ctx: any) {
      // QwenAI Token Plan credentials live under the extension config dir (0600).
      try { configureQwenaiAuth(typeof ctx?.configDir === "string" ? ctx.configDir : undefined); } catch { /* keep default path */ }
      // Host-side dynamic registration (§4-B3a): hand our adapters to the host
      // registry as the same object references (no copies) so pi-session quota
      // fallbacks can query ids we cover that the host's built-ins lack. The
      // registry's conflict policy skips its built-in ids; entries are removed
      // on shutdown/reload and re-registered here (idempotent).
      try {
        for (const adapter of listUsageAdapters()) ctx?.usageAdapters?.register?.(adapter);
      } catch (e) {
        console.warn(`[aiti-provider-usage] host usage-adapter registration skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Cache the host slot for the query/catalog surface (§4-B3b): third-party
      // dynamic adapters merge into the overview/query catalogs (own entries
      // filtered by ownership — they are already covered by the local catalog).
      try { setHostUsageAdapterSource(ctx?.usageAdapters ?? null); } catch { setHostUsageAdapterSource(null); }
      // 服务出口：与 REST /overview 同面（薄包，无独立状态）。缺席 services 总线时静默（REST 仍可用）。
      try {
        ctx?.services?.provide?.("aiti-provider-usage.overview", {
          overview: (force?: boolean) => queryUsageOverview(force === true),
          query: (providerId: string) =>
            isProviderUsageId(providerId) || hostThirdPartyAdapterIds().includes(providerId)
              ? queryProviderUsage(providerId)
              : Promise.resolve({ providerId, status: "unsupported", message: "Unsupported provider" }),
          invalidate: () => invalidateUsageOverviewCache(),
        });
      } catch { /* 服务总线不可用 → REST 端点兜底 */ }
    },
    api(req, ctx) {
      const path = ctx.path.join("/");
      if (ctx.method === "POST" && path === "overview") {
        return req
          .json()
          .catch(() => ({}))
          .then((body: { force?: unknown }) => {
            if (body?.force === true) invalidateUsageOverviewCache();
            return queryUsageOverview(body?.force === true).then((overview) => json(overview));
          });
      }
      // Console-session login (generic extension point for adapters that report
      // quota only behind a browser session). Providers register themselves via
      // registerUsageLogin(); adapters throw `loginRequired(id)`.
      if (ctx.method === "POST" && path === "logins") {
        return Promise.all(listUsageLogins().map((provider) => Promise.resolve(provider.status())))
          .then((logins) => json({ ok: true, logins }))
          .catch((error: unknown) => json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500));
      }
      if (ctx.method === "POST" && (path === "login/start" || path === "login/poll")) {
        return req
          .json()
          .catch(() => ({}))
          .then(async (body: { loginId?: unknown }) => {
            const requested = typeof body?.loginId === "string" ? body.loginId.trim() : "";
            const fallback = listUsageLogins()[0]?.id;
            const provider = getUsageLogin(requested || fallback || "");
            if (!provider) return json({ ok: false, error: "Unknown login provider" }, 400);
            if (path === "login/start") {
              const result = await provider.start();
              return json({ ok: true, loginId: provider.id, providerName: provider.providerName, ...result });
            }
            const result = await provider.poll();
            if (result.status === "ok") invalidateUsageOverviewCache();
            return json({ ok: true, loginId: provider.id, providerName: provider.providerName, ...result });
          })
          .catch((error: unknown) => json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500));
      }
      if (ctx.method === "POST" && path === "query") {
        return req
          .json()
          .catch(() => ({}))
          .then((body: { providerId?: unknown }) => {
            const providerId = typeof body?.providerId === "string" ? body.providerId : "";
            // Catalog = local ids ∪ third-party dynamic adapters from the host slot
            // (§4-B3b); the query facade itself resolves and fails-honest on misses.
            const hostIds = hostThirdPartyAdapterIds();
            if (!isProviderUsageId(providerId) && !hostIds.includes(providerId)) return json({ error: "Unsupported provider" }, 400);
            return queryProviderUsage(providerId).then((result) => json(result));
          });
      }
      return null;
    },
  },
};
