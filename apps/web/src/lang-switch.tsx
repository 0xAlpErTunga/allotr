// Language picker: a dropdown of every language in i18n/index.ts (works the same with two languages or twenty).
// Used in the panel's sidebar, under the sign-in box and on the local page.

import { Select } from "./select.tsx";
import { LANGS, setLang, useLang, useT, type Lang } from "./i18n/index.ts";

export function LangSwitch() {
  const lang = useLang();
  const t = useT();
  return (
    <div className="lang-switch">
      <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="8" cy="8" r="6.3" />
        <path d="M1.7 8h12.6M8 1.7c1.8 1.9 2.6 3.9 2.6 6.3S9.8 12.4 8 14.3C6.2 12.4 5.4 10.4 5.4 8S6.2 3.6 8 1.7Z" />
      </svg>
      <Select<Lang> value={lang} ariaLabel={t.common.language} onChange={setLang} options={LANGS.map((l) => ({ value: l.id, label: l.label, lang: l.id }))} />
    </div>
  );
}
