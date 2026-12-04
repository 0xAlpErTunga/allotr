// A dropdown that looks the same in every browser.
//
// The native <select> opens the operating system's own list (blue highlight on macOS/Windows), which CSS can't restyle
// outside Chromium's newest builds. This is a small listbox in the panel's own style, following the WAI-ARIA "select-only
// combobox" pattern: a button with role="combobox" owns a role="listbox" popup and points at the highlighted option with
// aria-activedescendant, so focus never leaves the button.
//
// Keyboard: ↓/↑/Enter/Space open it; while open ↓/↑ move, Home/End jump, Enter/Space pick, Esc closes without picking, Tab
// closes; typing a letter jumps to the next option that starts with it. A click outside closes it. The list opens upwards
// when there's no room below.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** BCP 47 tag when the label is in another language (the language picker). */
  lang?: string;
}

export function Select<T extends string>({ value, options, onChange, ariaLabel, disabled, className }: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [up, setUp] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const selected = Math.max(0, options.findIndex((o) => o.value === value));
  const current = options[selected];

  const show = (at = selected) => {
    if (disabled || !options.length) return;
    // Open upwards if the list wouldn't fit below the button (max height 280 + gap) and there's more room above.
    const r = btn.current?.getBoundingClientRect();
    if (r) {
      const need = Math.min(280, options.length * 36 + 10) + 8;
      setUp(window.innerHeight - r.bottom < need && r.top > window.innerHeight - r.bottom);
    }
    setActive(at);
    setOpen(true);
  };
  const pick = (i: number) => {
    const o = options[i];
    setOpen(false);
    btn.current?.focus();
    if (o && o.value !== value) onChange(o.value);
  };

  // Close on a click outside.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  // Keep the highlighted option in view.
  useEffect(() => {
    if (open) (list.current?.children[active] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const last = options.length - 1;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        show();
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); setActive((i) => Math.min(last, i + 1)); return;
      case "ArrowUp": e.preventDefault(); setActive((i) => Math.max(0, i - 1)); return;
      case "Home": e.preventDefault(); setActive(0); return;
      case "End": e.preventDefault(); setActive(last); return;
      case "Enter": case " ": e.preventDefault(); pick(active); return;
      case "Escape": e.preventDefault(); setOpen(false); return;
      case "Tab": setOpen(false); return;
    }
    // Type-ahead: the next option whose label starts with the typed letter.
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLocaleLowerCase();
      for (let n = 1; n <= options.length; n++) {
        const i = (active + n) % options.length;
        if (options[i].label.toLocaleLowerCase().startsWith(k)) {
          setActive(i);
          break;
        }
      }
    }
  };

  return (
    <div ref={wrap} className={`select${className ? ` ${className}` : ""}`}>
      <button
        ref={btn}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        disabled={disabled}
        className="select-btn"
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKey}
      >
        <span lang={current?.lang}>{current?.label ?? ""}</span>
      </button>
      {open && (
        <ul ref={list} id={`${id}-list`} role="listbox" aria-label={ariaLabel} className={`select-list${up ? " up" : ""}`}>
          {options.map((o, i) => (
            <li
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === selected}
              lang={o.lang}
              className={i === active ? "active" : undefined}
              onMouseEnter={() => setActive(i)}
              // Keep focus on the button so the keyboard keeps working after a click
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(i)}
            >
              <span>{o.label}</span>
              {i === selected && (
                <svg aria-hidden="true" viewBox="0 0 12 12" width="12" height="12" fill="none"><path d="M2.5 6.2 5 8.5l4.5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
