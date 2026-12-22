// Cards that catch the light: every element matching [data-lit]'s value (a selector, inside that element) gets a soft
// light on its surface and a bright edge near the pointer, also when the pointer is only close to it. Without a mouse
// the light stays in the middle of the screen, so cards light up as they are scrolled past.
const REACH = 260; // px from a card at which its edge starts to light up

const touch = matchMedia("(hover: none)").matches;
const cards: { card: HTMLElement; light: HTMLElement; near: boolean }[] = [];
for (const root of document.querySelectorAll<HTMLElement>("[data-lit]")) {
  for (const card of root.querySelectorAll<HTMLElement>(root.dataset.lit!)) {
    const light = document.createElement("i");
    light.className = "lit";
    light.setAttribute("aria-hidden", "true");
    card.append(light);
    cards.push({ card, light, near: false });
  }
}

let x = -1e4, y = -1e4, raf = 0;
function update() {
  raf = 0;
  if (touch) { x = innerWidth / 2; y = innerHeight * 0.42; }
  const boxes = cards.map((c) => c.card.getBoundingClientRect()); // all reads before the writes
  cards.forEach((c, i) => {
    const b = boxes[i];
    const near = x > b.left - REACH && x < b.right + REACH && y > b.top - REACH && y < b.bottom + REACH;
    if (near) {
      c.light.style.setProperty("--x", `${Math.round(x - b.left)}px`);
      c.light.style.setProperty("--y", `${Math.round(y - b.top)}px`);
    }
    if (near !== c.near) { c.near = near; c.light.classList.toggle("on", near); }
  });
}
const ask = () => { if (!raf) raf = requestAnimationFrame(update); };

if (cards.length) {
  if (!touch) {
    addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") { x = e.clientX; y = e.clientY; ask(); } }, { passive: true });
    document.documentElement.addEventListener("pointerleave", () => { x = y = -1e4; ask(); });
  }
  addEventListener("scroll", ask, { passive: true });
  ask();
}

export {}; // a module of its own: no shared names with the other scripts
