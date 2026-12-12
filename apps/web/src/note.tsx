// The result of an action (done, or why it failed) as a note the user can close: it stays until they close it or the next
// action replaces it, so nobody has to reload the page to get rid of it.
import type { CSSProperties, ReactNode } from "react";
import { useT } from "./i18n/index.ts";

export function Note({ ok = false, onClose, style, children }: { ok?: boolean; onClose: () => void; style?: CSSProperties; children: ReactNode }) {
  const t = useT();
  return (
    <div className={`${ok ? "ok" : "warn"} note`} style={style} role={ok ? "status" : "alert"}>
      <div className="note-text">{children}</div>
      <button type="button" className="note-x" aria-label={t.common.close} title={t.common.close} onClick={onClose}>
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
      </button>
    </div>
  );
}
