/**
 * Model-wizard deep links used by the quickstart surfaces (guide steps / chips / demo dialog).
 *
 * `openFreeModels()` is the "free models" entry: it jumps straight to the wizard's
 * free-models tab, because a blank instance usually has no model at all and the free
 * community plugins are the zero-key way to take the first test drive.
 *
 * The wizard is a lazy extension (its ~480K client chunk loads on first interaction), so the
 * `openTab` service may be absent on a cold page: materialize it once, then retry; a toast is
 * the last resort (never silently do nothing).
 */
import { extSvc, ensureMaterialized, t } from "./host-shim";

function callOpenTab(tab: string): boolean {
  try {
    const svc = extSvc<(tab?: string) => void>("aiti-model-wizard.openTab");
    if (typeof svc === "function") { svc(tab); return true; }
  } catch { /* ignore */ }
  try {
    const g = (window as unknown as { __aitiModelWizardOpenTab?: (t?: string) => void }).__aitiModelWizardOpenTab;
    if (typeof g === "function") { g(tab); return true; }
  } catch { /* ignore */ }
  return false;
}

function toastFallback(): void {
  try { extSvc<{ show: (msg: string) => void }>("pi-web.toast")?.show?.(t("qs.free.toast")); } catch { /* ignore */ }
}

/** Open Model Wizard on its free-models tab. */
export function openFreeModels(): void {
  if (callOpenTab("free")) return;
  void ensureMaterialized("aiti-model-wizard")
    .then(() => { if (!callOpenTab("free")) toastFallback(); })
    .catch(() => toastFallback());
}
