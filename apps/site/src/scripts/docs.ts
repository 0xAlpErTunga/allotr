// The docs' small helpers: copy buttons, tabs, search, the place in "On this page". Every page reads fine without them.
const root = document.querySelector<HTMLElement>("[data-docs]");
if (root) {
  const { copyLabel = "Copy", copiedLabel = "Copied" } = root.dataset;
  const COPY = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
  const DONE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  // Sections that moved to their own page: an old link such as /docs/agents#fees goes there
  const moved = root.querySelector<HTMLElement>("[data-moved]")?.dataset.moved;
  const goMoved = () => {
    let id = location.hash.slice(1);
    try { id = decodeURIComponent(id); } catch { return; }
    const to = moved && id && !document.getElementById(id) && (JSON.parse(moved) as Record<string, string>)[id];
    if (to) location.replace(to);
  };
  goMoved();
  window.addEventListener("hashchange", goMoved);

  // Code samples: a copy button on each
  for (const pre of root.querySelectorAll<HTMLPreElement>("pre")) {
    let box = pre.parentElement!;
    if (!box.classList.contains("dcode")) {
      box = document.createElement("div");
      box.className = "dcode";
      pre.replaceWith(box);
      box.append(pre);
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dcopy";
    b.innerHTML = COPY;
    b.ariaLabel = b.title = copyLabel;
    b.addEventListener("click", async () => {
      await navigator.clipboard.writeText(pre.textContent!.trimEnd()).then(() => {
        b.innerHTML = DONE;
        b.ariaLabel = b.title = copiedLabel;
        setTimeout(() => ((b.innerHTML = COPY), (b.ariaLabel = b.title = copyLabel)), 1500);
      }, () => {});
    });
    box.append(b);
  }

  // "Copy page": the guide as Markdown
  const page = root.querySelector<HTMLButtonElement>("[data-copy-page]");
  page?.addEventListener("click", async () => {
    const label = page.querySelector("span")!;
    const old = label.textContent;
    try {
      const res = await fetch(page.dataset.copyPage!);
      if (!res.ok) return;
      await navigator.clipboard.writeText(await res.text());
      label.textContent = copiedLabel;
      setTimeout(() => (label.textContent = old), 1500);
    } catch {
      /* offline or no clipboard permission: the link next to it still works */
    }
  });

  // Tabs: <div class="tabs"><div data-label="Claude">…</div>…</div>
  root.querySelectorAll<HTMLElement>(".tabs").forEach((tabs, t) => {
    const panels = [...tabs.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !!c.dataset.label);
    const list = document.createElement("div");
    list.className = "tablist";
    list.role = "tablist";
    const buttons = panels.map((p, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.role = "tab";
      b.textContent = p.dataset.label!;
      b.id = `tab-${t}-${i}`;
      p.id = `panel-${t}-${i}`;
      p.role = "tabpanel";
      b.setAttribute("aria-controls", p.id);
      p.setAttribute("aria-labelledby", b.id);
      b.addEventListener("click", () => show(i));
      return b;
    });
    const show = (n: number) => panels.forEach((p, i) => {
      p.hidden = i !== n;
      buttons[i]!.ariaSelected = String(i === n);
      buttons[i]!.tabIndex = i === n ? 0 : -1;
    });
    list.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      const n = (buttons.indexOf(document.activeElement as HTMLButtonElement) + step + buttons.length) % buttons.length;
      show(n);
      buttons[n]!.focus();
    });
    list.append(...buttons);
    tabs.prepend(list);
    tabs.classList.add("ready");
    show(0);
  });

  // The menu starts closed where it sits above the text
  const menu = root.querySelector<HTMLDetailsElement>("[data-docs-menu]");
  const narrow = matchMedia("(max-width: 900px)");
  const fold = () => menu && (menu.open = !narrow.matches);
  fold();
  narrow.addEventListener("change", fold);
  menu?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });

  // "On this page": the section being read
  const links = [...root.querySelectorAll<HTMLAnchorElement>(".docs-toc a")];
  const heads = links.map((a) => document.getElementById(decodeURIComponent(a.hash.slice(1))));
  if (links.length) {
    const mark = () => {
      let at = heads.findLastIndex((h) => h && h.getBoundingClientRect().top < 140);
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) at = links.length - 1;
      links.forEach((a, i) => a.toggleAttribute("data-here", i === Math.max(0, at)));
    };
    addEventListener("scroll", mark, { passive: true });
    mark();
  }

  // Search: "/" or Ctrl/Cmd+K. The list is fetched the first time it's opened.
  type Entry = { page: string; title: string; url: string; text: string };
  const box = document.querySelector<HTMLDialogElement>("[data-search]")!;
  const input = box.querySelector("input")!;
  const results = box.querySelector<HTMLUListElement>("[data-results]")!;
  const empty = box.querySelector<HTMLElement>("[data-empty]")!;
  const plain = (s: string) => s.toLocaleLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");
  let entries: Promise<(Entry & { t: string; p: string; b: string })[]> | undefined;
  const load = () => (entries ??= fetch(box.dataset.search!).then((r) => r.json() as Promise<Entry[]>).then((l) => l.map((e) => ({ ...e, t: plain(e.title), p: plain(e.page), b: plain(e.text) })))
    .catch(() => ((entries = undefined), [])));
  const open = () => (box.showModal(), input.select(), void load());
  let turn = 0;
  const find = async () => {
    const mine = ++turn;
    const words = plain(input.value).split(/\s+/).filter(Boolean);
    const list = await load();
    if (mine !== turn) return;
    const hits = !words.length ? [] : list
      .map((e) => ({ e, score: words.reduce((sum, w) => {
        const s = (e.t.includes(w) ? 10 : 0) + (e.p.includes(w) ? 5 : 0) + (e.b.includes(w) ? 1 : 0);
        return s && sum >= 0 ? sum + s : -1;
      }, 0) }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
    results.replaceChildren(...hits.map(({ e }) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = e.url;
      const at = Math.max(0, e.b.indexOf(words[0]!) - 40);
      for (const [tag, text] of [["small", e.page], ["b", e.title], ["span", (at ? "…" : "") + e.text.slice(at, at + 130)]] as const) {
        const x = document.createElement(tag);
        x.textContent = text;
        a.append(x);
      }
      li.append(a);
      return li;
    }));
    results.querySelector("a")?.classList.add("on");
    empty.hidden = !words.length || hits.length > 0;
  };
  input.addEventListener("input", () => void find());
  box.addEventListener("click", (e) => {
    if (e.target === box || (e.target as Element).closest("a")) box.close();
  });
  box.addEventListener("keydown", (e) => {
    const all = [...results.querySelectorAll("a")];
    const at = all.findIndex((a) => a.classList.contains("on"));
    if (e.key === "Enter" && all[at]) return e.preventDefault(), all[at].click();
    const to = e.key === "ArrowDown" ? all[at + 1] : e.key === "ArrowUp" ? all[at - 1] : undefined;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") e.preventDefault();
    if (!to) return;
    all[at]?.classList.remove("on");
    to.classList.add("on");
    to.scrollIntoView({ block: "nearest" });
  });
  root.querySelector("[data-find]")!.addEventListener("click", open);
  document.addEventListener("keydown", (e) => {
    const typing = (e.target as Element).closest?.("input, textarea, select, [contenteditable]");
    if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
      e.preventDefault();
      if (!box.open) open();
    }
  });
}
export {};
