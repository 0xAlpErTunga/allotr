// The "try the limit" demo on the home page (components/landing/TryLimit.astro). All state lives here, in cents;
// nothing is paid or sent.
const box = document.querySelector<HTMLElement>("[data-try]");

if (box) {
  const $ = <T extends Element = HTMLElement>(s: string) => box.querySelector<T>(s)!;
  const range = $<HTMLInputElement>("#try-limit");
  const fill = $("[data-fill]"), ghost = $("[data-ghost]"), log = $("[data-log]"), status = $("[data-status]");
  const reset = $<HTMLButtonElement>("[data-reset]"), empty = $("[data-empty]");
  const buys = [...box.querySelectorAll<HTMLButtonElement>("[data-buy]")];
  const KEEP = 3;
  let spent = 0;
  const usd = (cents: number) => (cents / 100).toFixed(2);
  const limit = () => Number(range.value) * 100;
  const left = () => Math.max(0, limit() - spent);
  const price = (b: HTMLElement) => Number(b.dataset.buy);
  const say = (template: string, item: string, cents: number) =>
    template.replace("{item}", item).replace("{price}", usd(cents)).replace("{left}", usd(left()));

  function draw() {
    const cap = limit();
    $("[data-limit]").textContent = range.value;
    $("[data-cap]").textContent = usd(cap);
    $("[data-spent]").textContent = usd(spent);
    range.setAttribute("aria-valuetext", box!.dataset.aria!.replace("{n}", range.value));
    range.style.setProperty("--f", `${((Number(range.value) - 1) / 9) * 100}%`);
    fill.style.width = `${Math.min(100, (spent / cap) * 100)}%`;
    // Refused payments stay clickable (trying one is the point); they only look different.
    for (const b of buys) b.classList.toggle("over", price(b) > left());
    reset.disabled = !spent && !log.childElementCount;
  }

  // While a button is pointed at or focused, the bar shows how much of the limit it would take.
  function preview(b: HTMLElement | null) {
    ghost.classList.toggle("on", !!b);
    if (!b) return;
    const cap = limit(), from = Math.min(spent, cap);
    ghost.classList.toggle("over", price(b) > left());
    ghost.style.left = `${(from / cap) * 100}%`;
    ghost.style.width = `${(Math.min(price(b), cap - from) / cap) * 100}%`;
  }

  function buy(b: HTMLButtonElement) {
    const cents = price(b), name = b.dataset.name!, ok = cents <= left();
    if (ok) spent += cents;
    const row = box!.querySelector<HTMLTemplateElement>(`template[data-row=${ok ? "paid" : "refused"}]`)!
      .content.firstElementChild!.cloneNode(true) as HTMLElement;
    row.querySelector("span")!.textContent = name;
    row.querySelector("b")!.textContent = usd(cents);
    log.prepend(row);
    while (log.childElementCount > KEEP) log.lastElementChild!.remove();
    empty.hidden = true;
    status.textContent = say(ok ? box!.dataset.paid! : box!.dataset.refused!, name, cents);
    if (!ok) {
      const track = fill.closest<HTMLElement>(".lp-try-track")!;
      track.classList.remove("no");
      void track.offsetWidth; // restart the shake
      track.classList.add("no");
    }
    draw();
    // After a payment the pointer is still on the button: a red preview of the next one would look like an error.
    preview(!ok && b.matches(":hover, :focus-visible") ? b : null);
  }

  for (const b of buys) {
    b.addEventListener("click", () => buy(b));
    b.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") preview(b); });
    b.addEventListener("pointerleave", () => preview(null));
    b.addEventListener("focus", () => { if (b.matches(":focus-visible")) preview(b); });
    b.addEventListener("blur", () => preview(null));
  }
  range.addEventListener("input", draw);
  reset.addEventListener("click", () => {
    spent = 0;
    log.replaceChildren();
    empty.hidden = false;
    status.textContent = "";
    draw();
    buys[0].focus({ preventScroll: true }); // the reset button is disabled now; don't lose the keyboard position
  });
  draw();
}
