/**
 * Registers the two commit-dialog actions (plan §9.3) into aiti-folder's
 * commit-actions registry:
 *
 *   "Work items (N)" — session binding manager: opens the binding face (list,
 *                    bind more, unbind, insert refs at the top); falls back to
 *                    the picker when nothing is bound yet.
 *   "Commit rule"    — opens the rule panel scoped to this dialog's repo root.
 *
 * The legacy single-pick behavior stays: with no binding the Work item button
 * opens the picker directly and prepends the formatted header (idempotent).
 * Soft dependency — materializes aiti-folder once if the slot is not there
 * yet, and stays silent (no buttons) when the slot is genuinely absent.
 */
import { ensureMaterialized, extSvc, t } from "./host-shim";
import { pickWorkItem } from "./workitem-picker";
import { prependHeader } from "./pick-header";
import { openRulePanel } from "./rule-panel";
import { currentSession, getBinding, bindItems, touchRepo, type BoundItem } from "./session-binding";
import { notifyBindingChanged } from "./binding-events";
import { openFloat } from "../../../_shared/ext-float-dock";
import { BINDING_KEY } from "./keys";

interface CommitActionCtx {
  root: string;
  scope?: "single" | "plan";
  getMessage: () => string;
  setMessage: (updater: (m: string) => string) => void;
  getFiles: () => string[];
  applyHeader?: (header: string, sep?: string) => void;
}

interface CommitActionsService {
  register?: (r: {
    id: string;
    order?: number;
    factory: (ctx: CommitActionCtx) => { label: string; title?: string; onClick: (ctx: CommitActionCtx) => void | Promise<void> } | null;
  }) => (() => void) | void;
}

/** Header block from the bound items: every ref on its own line (D2). */
function headerOf(items: BoundItem[]): string {
  return items.map((i) => i.ref).filter(Boolean).join("\n");
}

export function registerCommitAction(): void {
  void (async () => {
    let svc = extSvc<CommitActionsService>("aiti-folder.commit-actions");
    if (!svc?.register) {
      try { await ensureMaterialized("aiti-folder"); } catch { /* absent */ }
      svc = extSvc<CommitActionsService>("aiti-folder.commit-actions");
    }
    if (!svc?.register) return;

    const workItemAction = {
      id: "aiti-codehub.work-item",
      order: 90,
      factory: (ctx: CommitActionCtx) => {
        const sess = currentSession();
        const sessionId = sess.sessionId;
        const labelCount = sessionId ? bindingCount(sessionId) : -1;
        return {
          label: labelCount >= 0 ? t("ch.commitAction.workItemN", { count: labelCount }) : t("ch.commitAction.workItem"),
          title: t("ch.commitAction.workItemTitle"),
          onClick: async (c: CommitActionCtx) => {
            if (!sessionId) {
              // No session (e.g. host without the session service): legacy path.
              const r = await pickWorkItem();
              const header = String(r?.text || "").trim();
              if (header) applyTo(c, header);
              return;
            }
            const binding = await getBinding(sessionId);
            if (!binding || binding.items.length === 0) {
              // Nothing bound: straight to the picker; the pick binds the session.
              const r = await pickWorkItem();
              if (r) {
                const item = r.item as unknown as Record<string, unknown>;
                await bindItems(sessionId, sess.cwd, [{
                  key: String(item.key ?? item.id ?? ""),
                  number: typeof item.number === "number" ? item.number : undefined,
                  title: item.title,
                  type: item.type,
                  status: item.status,
                  provider: r.provider,
                  url: item.webUrl,
                  scope: item.scope,
                }]);
                notifyBindingChanged();
                const fresh = await getBinding(sessionId);
                const header = headerOf(fresh?.items || []);
                if (header) applyTo(c, header);
              }
              return;
            }
            void touchRepo(sessionId, c.root);
            openFloat(BINDING_KEY);
          },
        };
      },
    };

    const ruleAction = {
      id: "aiti-codehub.commit-rule",
      order: 91,
      factory: (ctx: CommitActionCtx) => ({
        label: t("ch.commitAction.commitRule"),
        title: t("ch.commitAction.commitRuleTitle"),
        onClick: (c: CommitActionCtx) => {
          openRulePanel(c.root);
        },
      }),
    };

    svc.register(workItemAction);
    svc.register(ruleAction);
  })();
}

/** Insert the header through applyHeader (plan dialogs: every group) or setMessage. */
function applyTo(ctx: CommitActionCtx, header: string): void {
  if (typeof ctx.applyHeader === "function") ctx.applyHeader(header, "\n\n");
  else ctx.setMessage((m: string) => prependHeader(header, m, "\n\n"));
}

/* ── a tiny label cache so the button label can show the count without
      suspending the factory (factories run on every dialog render) ── */
const countCache = new Map<string, number>();
let countLoaded = false;

function bindingCount(sessionId: string): number {
  if (countCache.has(sessionId)) return countCache.get(sessionId)!;
  if (!countLoaded) {
    countLoaded = true;
    void getBinding(sessionId).then((b) => {
      countCache.set(sessionId, b?.items?.length || 0);
      notifyBindingChanged();
    });
  }
  return 0;
}
