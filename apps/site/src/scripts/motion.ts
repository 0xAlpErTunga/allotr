// All of the site's motion. Rule: content must be FULLY visible without JS and with the "reduced motion" preference; initial
// states (hidden, undrawn) are set by JS only when motion is on.
//
// Markup (data-* attributes):
//   data-split            heading reveals word by word behind a mask (hero)
//   data-fade             other hero elements appear in sequence
//   data-reveal           rises in when entering the screen (staggered when several enter together)
//   data-scene            pinned scene: .steps li steps + data-at="n" elements in the SVG (n ≥ 1 drawn/revealed on scroll;
//                         0 = visible from the start). .d-path is drawn as a line, data-packet="#path" travels along the path.


const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---------- UI behavior independent of motion ----------

const header = document.querySelector<HTMLElement>("[data-header]");
const onScroll = () => header?.classList.toggle("scrolled", window.scrollY > 8);
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();

const menuBtn = document.querySelector<HTMLButtonElement>("[data-menu]");
const mobileNav = document.getElementById("mobile-nav");
menuBtn?.addEventListener("click", () => {
  const open = mobileNav?.dataset.open !== "true";
  if (mobileNav) mobileNav.dataset.open = String(open);
  menuBtn.setAttribute("aria-expanded", String(open));
});

// Language menu: closes on an outside click and on Escape.
const lang = document.querySelector<HTMLDetailsElement>("[data-lang]");
document.addEventListener("click", (e) => {
  if (lang?.open && !lang.contains(e.target as Node)) lang.open = false;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && lang?.open) lang.open = false;
});

// Copy buttons: data-copy="text"
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy ?? "");
      const old = b.textContent;
      b.textContent = b.dataset.done ?? "✓";
      setTimeout(() => (b.textContent = old), 1400);
    } catch {
      /* no clipboard permission: skip silently */
    }
  });
}

// Loops in the visuals (CSS animations) only play while on screen: the `.in` class. With reduced motion CSS stops them anyway.
{
  const io = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)), { threshold: 0.15 });
  for (const el of document.querySelectorAll("[data-live]")) io.observe(el);
}

// ---------- GSAP scenes (scenes.ts) ----------
// Only where there's something to animate: a page without any of these (a docs article) never downloads GSAP.
const SCENE_TARGETS = [
  "[data-scene]", "[data-split]", "[data-fade]", "[data-reveal]", "[data-demo]", "[data-timeline]", ".hero .hero-copy",
].join(",");
// With reduced motion the scenes do nothing (content is static and fully visible), so GSAP isn't downloaded at all.
if (document.querySelector(SCENE_TARGETS) && !reduced.matches) void import("./scenes.ts");
