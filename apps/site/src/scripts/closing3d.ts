// Inner pages: the homepage's 3D closing (the two-bar mark with coins round it). The WebGL stage (stage3d.ts) is
// loaded only when the closing comes near the screen, never with reduced motion or without WebGL2; until then, and
// in those cases, the flat mark (.gl-fallback) shows.
const canvas = document.querySelector<HTMLCanvasElement>("[data-gl]");
const slot = document.querySelector<HTMLElement>('[data-a="closing"]');
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const webgl = (() => {
  try { return !!document.createElement("canvas").getContext("webgl2"); } catch { return false; }
})();

if (canvas && slot && webgl && !reduced) {
  const io = new IntersectionObserver(([e]) => {
    if (!e.isIntersecting) return;
    io.disconnect();
    import("./stage3d.ts")
      .then((m) => m.mountStage(canvas))
      .then(() => document.documentElement.classList.add("gl-on"))
      .catch(() => {});
  }, { rootMargin: "800px 0px" });
  io.observe(slot);
}

export {};
