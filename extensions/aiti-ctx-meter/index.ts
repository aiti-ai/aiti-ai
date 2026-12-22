/**
 * aiti-ctx-meter · input-area context ring indicator (client-only, no server segment).
 *
 * Plan: docs/aiti-ctx-meter-plan.md
 *   - compactLead (desktop): ring left of the compact button, showing context % (colored by extra.context.urgency)
 *   - modelInfoLead (small screen, two host render points): the same ring before the ModelSelector
 *   - hover / focus → a card with used/window tokens, the remaining window and the compaction state
 *   - click → extra.openSessionInfo() opens the host session stats panel (token breakdown + compaction button)
 *
 * Balance/quota display belongs to the host provider-usage panel (deduplicated 2026-09-13);
 * this extension no longer takes over the sessionStats slot.
 *
 * All data arrives through slot extra (context/compact) on host state events: zero polling,
 * and the host carries no presentation logic (plan §4). The compaction three-state seam is the
 * streamingActions proposal's compaction subset (plan §5).
 */
export default {
  id: "aiti-ctx-meter",
  name: "上下文圆环（context %）",
  icon: "icons/meter-vertical.svg",
  client: "dist/aiti-ctx-meter-client.mjs",
  ui: {
    i18n: {
      en: {
        "ext.displayName": "Context Meter (context %)",
        "meter.title": "Context",
        "meter.none": "No context data yet (idle or external backend)",
        "meter.remaining": "Remaining",
        "meter.openStats": "Click for session stats",
        "meter.compacting": "Compacting…",
        "meter.queued": "Compaction queued",
      },
      "zh-CN": {
        "meter.title": "上下文",
        "meter.none": "暂无上下文数据（空闲会话或外部后端）",
        "meter.remaining": "剩余",
        "meter.openStats": "点击查看会话统计",
        "meter.compacting": "压缩中…",
        "meter.queued": "压缩已排队",
      },
    },
  },
};
