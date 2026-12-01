// Language picker (English default, Turkish selectable). Used in the panel's sidebar, under the sign-in box and on the local page.

import { LANGS, setLang, useLang, useT } from "./i18n/index.ts";

export function LangSwitch() {
  const lang = useLang();
  const t = useT();
  return (
    <div className="chips lang-switch" role="group" aria-label={t.common.language}>
      {LANGS.map((l) => (
        <button key={l.id} className={lang === l.id ? "on" : ""} aria-pressed={lang === l.id} lang={l.id} onClick={() => setLang(l.id)}>
          {l.label}
        </button>
      ))}
    </div>
  );
}
