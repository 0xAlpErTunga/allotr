// Helpers for the visuals that play in a loop while they are on screen.
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

export const setText = (el: Element | null | undefined, v: string) => { if (el && el.textContent !== v) el.textContent = v; };
export const flag = (el: Element | null | undefined, cls: string, on: boolean) => { if (el && el.classList.contains(cls) !== on) el.classList.toggle(cls, on); };

/** Calls `frame` (seconds) on every animation frame while `el` is on screen; never with reduced motion. */
export function liveLoop(el: HTMLElement, frame: (now: number) => void) {
  if (reduced) return;
  el.classList.add("live");
  let raf = 0, on = false;
  const tick = (now: number) => { frame(now / 1000); raf = on ? requestAnimationFrame(tick) : 0; };
  new IntersectionObserver(([e]) => { on = e.isIntersecting; if (on && !raf) raf = requestAnimationFrame(tick); }, { rootMargin: "100px" }).observe(el);
}
