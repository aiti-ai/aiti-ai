import type { Translate } from "@/lib/i18n/types";

interface Props {
  loading: boolean;
  prompt: string | null;
  translate: Translate;
  onClose: () => void;
}

export function SystemPromptPanel({ loading, prompt, translate, onClose }: Props) {
  return (
    <section className="system-prompt-panel" aria-label={translate("system.prompt")}>
      {/* Header bar: title + close at the top-right (parity with the session-info
          popover's sticky top bar in AppShell). */}
      <div className="system-prompt-header">
        <span className="system-prompt-title">{translate("system.prompt")}</span>
        <button
          type="button"
          className="system-prompt-close"
          title={translate("i18n.close")}
          aria-label={translate("i18n.close")}
          onClick={onClose}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
      <div className="system-prompt-scroll">
        {prompt ? (
          <div className="system-prompt-text">{prompt}</div>
        ) : (
          <div className="system-prompt-empty">
            {prompt === ""
              ? translate("system.empty")
              : loading
                ? translate("system.loading")
                : translate("system.load")}
          </div>
        )}
      </div>

    </section>
  );
}
