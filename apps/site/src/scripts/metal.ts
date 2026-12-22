// The light that travels over the metal headings (landing.css) only runs while a heading is on screen.
const seen = new IntersectionObserver((entries) => {
  for (const e of entries) e.target.classList.toggle("shine", e.isIntersecting);
});
for (const el of document.querySelectorAll(".lp h1, .lp h2")) seen.observe(el);

export {}; // a module of its own: no shared names with the other scripts
