// Homepage behavior: scroll-driven CSS variables (hero tilt, story chapters, statement words) and the lazy WebGL
// stage. Content is fully readable without this script; it only adds state.
import { FLOW_PERIOD, flowTime } from "./flowclock.ts";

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

// ---------- Live product cards: the wallet steps and the two doors play short loops while on screen ----------
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);
/** Value that moves from `a` to `b` during [t0, t1] and back to `a` during [r0, r1] (the loop rewinding). */
const tween = (T: number, a: number, b: number, t0: number, t1: number, r0 = 99, r1 = 99) =>
  T < r0 ? lerp(a, b, ease(clamp((T - t0) / (t1 - t0)))) : lerp(b, a, ease(clamp((T - r0) / (r1 - r0))));
const setText = (el: Element | null | undefined, v: string) => { if (el && el.textContent !== v) el.textContent = v; };
const setMeter = (m: Element | null | undefined, used: number, limit: number, d = 2) => {
  if (!m) return;
  setText(m.querySelector("[data-v]"), used.toFixed(d));
  (m.querySelector(".k-track i") as HTMLElement | null)?.style.setProperty("--w", `${Math.max(2, (used / limit) * 100).toFixed(1)}%`);
};
const flag = (el: Element | null | undefined, cls: string, on: boolean) => { if (el && el.classList.contains(cls) !== on) el.classList.toggle(cls, on); };

function liveLoop(el: HTMLElement, frame: (now: number) => void) {
  if (reduced) return;
  el.classList.add("live");
  let raf = 0, on = false;
  const tick = (now: number) => { frame(now / 1000); raf = on ? requestAnimationFrame(tick) : 0; };
  new IntersectionObserver(([e]) => { on = e.isIntersecting; if (on && !raf) raf = requestAnimationFrame(tick); }, { rootMargin: "100px" }).observe(el);
}

const flowEl = document.querySelector<HTMLElement>(".lp-flow");
if (flowEl) {
  const card = (i: number) => flowEl.querySelector<HTMLElement>(`[data-card="${i}"]`);
  const k = (key: string) => flowEl.querySelector(`[data-k="${key}"]`);
  const m = (key: string) => flowEl.querySelector(`[data-m="${key}"]`);
  const step = (key: string) => flowEl.querySelector(`[data-s="${key}"]`);
  const paths = [["/trials?sickle-cell", "0x1d38…cce6"], ["/outcomes?sickle-cell", "0x6bd6…9a41"], ["/papers?sickle-cell", "0x941a…e07c"]];
  let loop = -1;
  liveLoop(flowEl, () => {
    const T = flowTime();
    const n = Math.floor(performance.now() / 1000 / FLOW_PERIOD);
    if (n !== loop) { loop = n; const [p, tx] = paths[n % paths.length]; setText(k("path"), p); setText(k("tx"), tx); }
    const R0 = 7.2, R1 = 7.9; // rewind
    setText(k("bal"), tween(T, 24.4, 23.4, 0.5, 1.3, R0, R1).toFixed(2));
    setMeter(m("gday"), tween(T, 3.2, 4.2, 0.5, 1.3, R0, R1), 5);
    setMeter(m("lday"), tween(T, 3.2, 4.2, 1.5, 2.2, R0, R1), 5);
    setMeter(m("ltot"), tween(T, 8.2, 9.2, 1.5, 2.2, R0, R1), 20);
    const buf = T < 4.4 ? tween(T, 0.96, 1.96, 3.4, 4.0) : T < R0 ? tween(T, 1.96, 1.95, 4.4, 4.6) : lerp(1.95, 0.96, ease(clamp((T - R0) / (R1 - R0))));
    setText(k("buf"), buf.toFixed(2));
    setMeter(m("buf"), buf, 2);
    const shown = (a: number) => T >= a && T < 7.4;
    flag(step("ok"), "show", shown(1.7));
    flag(step("no"), "show", shown(6.4));
    flag(step("refill"), "show", shown(3.6));
    flag(step("idle"), "show", !shown(4.0));
    flag(step("402"), "show", shown(4.0));
    flag(step("paid"), "show", shown(5.4));
    flag(step("200"), "show", shown(5.9));
    flag(step("tx"), "show", shown(6.2));
    const hot = (a: number, b: number) => T >= a && T < b;
    flag(card(0), "hot", hot(0.5, 1.3));
    flag(card(1), "hot", hot(1.5, 2.3));
    flag(card(1), "hot-err", hot(6.4, 7.1));
    flag(card(2), "hot", hot(3.4, 4.2));
    flag(card(3), "hot", hot(5.4, 6.2));
  });
}

// Agents door: the rings fill as sub-agents pay; researcher-2 reaches its share and is paused.
const taskEl = document.querySelector<HTMLElement>("[data-task]");
if (taskEl) {
  const rows = [...taskEl.querySelectorAll<HTMLElement>("[data-m]")];
  const spent = taskEl.querySelector("[data-k=spent]");
  const paused = taskEl.querySelector("[data-s=paused]");
  const ends: Record<string, number> = { r1: 4.6, w: 3.4, r2: 3.6 };
  const P = 7.5;
  liveLoop(taskEl, (now) => {
    const T = now % P;
    let total = 0;
    rows.forEach((r) => {
      const share = Number(r.dataset.share), used = Number(r.dataset.used);
      const v = tween(T, 0, used, 0.4, ends[r.dataset.m!], 6.6, 7.3);
      total += v;
      setText(r.querySelector("[data-v]"), v.toFixed(2));
      r.style.setProperty("--p", (v / share).toFixed(3));
      if (r.dataset.m === "r2") flag(r, "warn", v >= used - 0.005);
    });
    setText(spent, total.toFixed(2));
    flag(paused, "show", T >= 3.7 && T < 6.6);
    flag(taskEl, "hot-warn", T >= 3.7 && T < 4.5);
  });
}

// Sellers door: every ~1.4 s one agent sends a coin into the API; when it lands the API flashes, the check pops and
// the totals count up.
const feedEl = document.querySelector<HTMLElement>("[data-feed]");
if (feedEl) {
  const agents = [...feedEl.querySelectorAll<HTMLElement>(".lp-rain-a")];
  const coins = [...feedEl.querySelectorAll<HTMLElement>(".lp-rain-c")];
  const count = feedEl.querySelector("[data-k=count]"), recv = feedEl.querySelector("[data-k=recv]");
  const amounts = [0.01, 0.05, 0.002, 0.01, 0.02];
  const order = [1, 3, 0, 2];
  let c = 128, r = 2.46, i = 0, next = 0, land = 0;
  const restart = (el: Element | undefined, cls: string) => { if (!el) return; el.classList.remove(cls); void (el as HTMLElement).offsetWidth; el.classList.add(cls); };
  liveLoop(feedEl, (now) => {
    if (land && now >= land) {
      land = 0;
      c += 1; r += amounts[i % amounts.length]; i += 1;
      setText(count, String(c)); setText(recv, r.toFixed(2));
      restart(feedEl, "land");
    }
    if (now < next) return;
    if (next === 0) { next = now + 0.6; return; }
    next = now + 1.4;
    const lane = order[i % order.length];
    restart(coins[lane], "go");
    restart(agents[lane], "fire");
    land = now + 0.95;
  });
}

// Seller check: each seller is checked in turn (spinner), then its verdict lands; the loop holds, then starts over.
const trustEl = document.querySelector<HTMLElement>("[data-trust]");
if (trustEl) {
  const rows = [...trustEl.querySelectorAll<HTMLElement>("[data-row]")];
  const P = 10;
  liveLoop(trustEl, (now) => {
    const T = now % P;
    rows.forEach((row, i) => {
      const t0 = 0.6 + i * 2.2, t1 = t0 + 1.1;
      flag(row, "scan", T >= t0 && T < t1);
      flag(row, "done", T >= t1 && T < P - 0.8);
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
