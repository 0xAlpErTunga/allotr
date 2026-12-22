// Homepage behavior: scroll-driven CSS variables (hero tilt, story chapters, statement words) and the lazy WebGL
// stage. Content is fully readable without this script; it only adds state.
import { APPROVED, LOUPE_PERIOD, LOUPE_RESET, START, VERDICT, moveLoupe } from "./loupe.ts";
import { flag, liveLoop, setText } from "./live.ts";
import { BLOCK, CHANGE, LIMIT, change, passed, popAt, vaultTime } from "./vaultclock.ts";

const root = document.documentElement;
root.classList.add("lp-js");
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const wide = matchMedia("(min-width: 1000px)");
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

const hero = document.querySelector<HTMLElement>("[data-sec=hero]");
const story = document.querySelector<HTMLElement>("[data-sec=story]");
const chapters = [...document.querySelectorAll<HTMLElement>("[data-ch]")];
const visuals = [...document.querySelectorAll<HTMLElement>("[data-v]")];
const bars = [...document.querySelectorAll<HTMLElement>("[data-r]")];
const statement = document.querySelector<HTMLElement>("[data-words]");
const words = statement ? [...statement.children] as HTMLElement[] : [];
let current = -1;

function show(i: number) {
  if (i === current) return;
  current = i;
  // The current chapter in front; earlier ones left the way they were going, later ones wait off to their side.
  const place = (el: HTMLElement, n: number) => {
    el.classList.toggle("on", n === i);
    el.classList.toggle("past", n < i);
  };
  chapters.forEach(place);
  // The 3D stage plays each chapter's scene on a clock from this moment (not from the scroll position).
  dispatchEvent(new CustomEvent("lp-chapter", { detail: i }));
  visuals.forEach((v, n) => {
    place(v, n);
    // Restart the visual's own loops (typing, meter fill) as it comes in.
    v.classList.remove("in");
    if (n === i && !reduced) requestAnimationFrame(() => v.classList.add("in"));
  });
}

function read() {
  const vh = innerHeight;
  if (hero) root.style.setProperty("--hp", clamp(-hero.getBoundingClientRect().top / hero.offsetHeight).toFixed(3));
  if (story && wide.matches && chapters.length) {
    const r = story.getBoundingClientRect();
    const sp = clamp(-r.top / Math.max(1, r.height - vh));
    const n = chapters.length;
    // Hysteresis: switch only once the scroll is well past a chapter boundary, so small scroll jitter at a
    // boundary doesn't flip chapters back and forth (each flip restarts the landing animation).
    const f = sp * n, next = Math.min(n - 1, Math.floor(f));
    if (current < 0 || Math.abs(next - current) > 1 || Math.abs(f - Math.max(next, current)) > 0.06) show(next);
    bars.forEach((b, i) => b.style.setProperty("--f", clamp(sp * n - i).toFixed(3)));
  }
  if (statement && !reduced) {
    const r = statement.getBoundingClientRect();
    const t = clamp((vh * 0.9 - r.top) / (r.height + vh * 0.45));
    words.forEach((w, i) => w.style.setProperty("--o", (0.14 + 0.86 * clamp(t * words.length * 1.15 - i)).toFixed(3)));
  }
}

// While the story is pinned the wheel scrolls it at about half speed, eased, so a fast flick can't race
// through the chapters. It never stops or snaps: at either end the page scrolls normally again. Keys and touch are
// left alone.
const storySlow = (() => {
  if (!story || !chapters.length || reduced) return;
  const FACTOR = 0.5, MAX_STEP = 68;
  let goal = 0, pos = 0, anim = 0;
  const bounds = () => { const top = story.getBoundingClientRect().top + scrollY; return [top, top + story.offsetHeight - innerHeight]; };
  const inside = (dy: number) => {
    if (!wide.matches) return false;
    const [top, end] = bounds();
    const y = anim ? goal : scrollY;
    return dy > 0 ? y >= top - 1 && y < end - 1 : y > top + 1 && y <= end + 1;
  };
  const run = () => {
    const d = goal - pos;
    pos = Math.abs(d) < 0.5 ? goal : pos + d * 0.16;
    scrollTo({ top: pos, behavior: "instant" });
    anim = pos === goal ? 0 : requestAnimationFrame(run);
  };
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || Math.abs(e.deltaY) < Math.abs(e.deltaX) || !e.deltaY) return;
    if (!inside(e.deltaY)) { cancelAnimationFrame(anim); anim = 0; return; }
    e.preventDefault();
    const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1);
    const [top, end] = bounds();
    if (!anim) { pos = scrollY; goal = scrollY; }
    goal = Math.min(end, Math.max(top, goal + Math.max(-MAX_STEP, Math.min(MAX_STEP, px * FACTOR))));
    if (!anim) anim = requestAnimationFrame(run);
  };
  // A wheel listener that can cancel the scroll keeps the browser from scrolling the page off the main thread, so it
  // is only attached while the story is on (or next to) the screen; the rest of the page scrolls the fast way.
  let attached = false;
  new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting === attached) return;
    attached = entry.isIntersecting;
    if (attached) addEventListener("wheel", onWheel, { passive: false });
    else { removeEventListener("wheel", onWheel); cancelAnimationFrame(anim); anim = 0; }
  }, { rootMargin: "200px 0px" }).observe(story);
})();
void storySlow;

let ticking = false;
const onScroll = () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => { ticking = false; read(); });
};
addEventListener("scroll", onScroll, { passive: true });
addEventListener("resize", onScroll);
wide.addEventListener("change", () => { current = -1; read(); });
read();
if (!wide.matches) show(0);

// ---------- Live scenes: they play short loops while on screen ----------
const ease = (t: number) => t * t * (3 - 2 * t);
// The wallet scene's numbers and the service rows, in step with the 3D coins (vaultclock.ts).
const vaultEl = document.querySelector<HTMLElement>("[data-vault]");
if (vaultEl) {
  const k = (key: string) => vaultEl.querySelector(`[data-vk="${key}"]`);
  const rows = [...vaultEl.querySelectorAll<HTMLElement>("[data-vs]")];
  liveLoop(vaultEl, () => {
    const T = vaultTime();
    setText(k("n"), String(passed(T)));
    flag(vaultEl, "full", T >= BLOCK.hit && T < BLOCK.reset);
    // a coin lands (+1) as the one before it starts being spent (−1 over the small payments)
    let bal = 1;
    const paid = new Set<number>();
    for (let i = 0; i < LIMIT; i++) {
      const land = popAt(i), end = change(i, CHANGE.n - 1, rows.length).from;
      if (T >= land) bal += 1 - ease(clamp((T - land - 0.2) / (end - land - 0.2)));
      for (let j = 0; j < CHANGE.n; j++) { const c = change(i, j, rows.length); if (T >= c.to && T < c.to + 0.35) paid.add(c.row); }
    }
    setText(k("bal"), bal.toFixed(2));
    rows.forEach((r, i) => flag(r, "paid", paid.has(i)));
  });
}

// Seller check: the loupe reads each name, then its verdict is written (loupe.ts).
const trustEl = document.querySelector<HTMLElement>("[data-trust]");
if (trustEl) {
  const rows = [...trustEl.querySelectorAll<HTMLElement>("[data-row]")];
  liveLoop(trustEl, (now) => {
    moveLoupe(now * 1000);
    const T = now % LOUPE_PERIOD;
    rows.forEach((row, i) => {
      flag(row, "done", T >= START[i] + VERDICT && T < LOUPE_RESET);
      if (i === 2) flag(row, "paid", T >= APPROVED && T < LOUPE_RESET);
    });
  });
}

// Door cards lean toward the pointer.
for (const door of document.querySelectorAll<HTMLElement>(".lp-door")) {
  if (reduced) break;
  door.addEventListener("pointermove", (e) => {
    const b = door.getBoundingClientRect();
    door.style.setProperty("--tx", (((e.clientX - b.left) / b.width - 0.5) * 2).toFixed(3));
    door.style.setProperty("--ty", (((e.clientY - b.top) / b.height - 0.5) * 2).toFixed(3));
  });
  door.addEventListener("pointerleave", () => { door.style.removeProperty("--tx"); door.style.removeProperty("--ty"); });
}

// Hero title: on wide screens each line stays on one row (the mark sits at the end of the first), so the font is
// scaled down until every line fits, the first with room to its right for the coins. Without JS, or on phones, the lines wrap as usual.
const mega = document.querySelector<HTMLElement>(".lp-mega");
if (mega) {
  const fit = () => {
    mega.style.removeProperty("font-size");
    mega.classList.remove("fit");
    if (innerWidth < 900) return;
    mega.classList.add("fit");
    const lines = [...mega.querySelectorAll<HTMLElement>(".lp-line")];
    const avail = mega.clientWidth;
    // the first line (with the mark) leaves a good fifth free for the coins circling the mark
    const scale = Math.min(1, ...lines.map((l, i) => (avail * (i === 0 ? 0.78 : 0.98)) / l.scrollWidth));
    if (scale < 1) mega.style.fontSize = `${(parseFloat(getComputedStyle(mega).fontSize) * scale).toFixed(1)}px`;
  };
  fit();
  document.fonts?.ready.then(fit);
  let rt = 0;
  addEventListener("resize", () => { clearTimeout(rt); rt = window.setTimeout(fit, 120); });
}

// ---------- The WebGL stage: never with reduced motion or without WebGL2 ----------
// Started as soon as this script runs (not on window load: that waited for every image and font first). The model and
// its decoder are already downloading from <link rel="preload"> in Base, so the script, model and decoder arrive in
// parallel. Until the stage is up the hero's flat mark stays hidden (landing.css); gl-off shows it when 3D can't run.
const canvas = document.querySelector<HTMLCanvasElement>("[data-gl]");
const webgl = (() => {
  try { return !!document.createElement("canvas").getContext("webgl2"); } catch { return false; }
})();
if (canvas && webgl && !reduced && !canvas.dataset.on) {
  canvas.dataset.on = "1";
  import("./stage3d.ts")
    .then((m) => m.mountStage(canvas))
    .then(() => root.classList.add("gl-on"))
    .catch(() => root.classList.add("gl-off"));
} else if (!canvas?.dataset.on) {
  root.classList.add("gl-off");
}
