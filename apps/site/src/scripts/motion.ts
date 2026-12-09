// All of the site's motion. Rule: content must be FULLY visible without JS and with the "reduced motion" preference; initial
// states (hidden, undrawn) are set by JS only when motion is on.
//
// Markup (data-* attributes):
//   data-split            heading reveals word by word behind a mask (hero)
//   data-fade             other hero elements appear in sequence
//   data-reveal           rises in when entering the screen (staggered when several enter together)
//   data-parallax="0.2"   moves slower/opposite while scrolling (value = speed)
//   data-scene            pinned scene: .steps li steps + data-at="n" elements in the SVG (n ≥ 1 drawn/revealed on scroll;
//                         0 = visible from the start). .d-path is drawn as a line, data-packet="#path" travels along the path.
//   data-net              the network animation in the hero background (canvas)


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

// ---------- Hero network (canvas) ----------

function startNet(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  type Node = { x: number; y: number; ox: number; oy: number };
  type Packet = { a: number; b: number; t: number; speed: number; ok: boolean };
  let nodes: Node[] = [];
  let edges: [number, number][] = [];
  let packets: Packet[] = [];
  let w = 0;
  let h = 0;
  let raf = 0;
  let visible = true;
  const mouse = { x: 0, y: 0 };

  // The network (nodes, edges) is rebuilt only when the width changes or the height exceeds the built area.
  // The hero's height can shift a few pixels with its content; rebuilding every time reset the network and the
  // packets in flight (the background seemed to "disappear").
  let builtW = -1;
  let builtH = -1;
  const size = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (w !== builtW || h > builtH) build();
  };

  const build = () => {
    builtW = w;
    builtH = h + 240; // no rebuild needed if the height grows a little
    const step = w < 700 ? 70 : 92;
    nodes = [];
    // Fixed-seed pseudo-random: the same pattern on every load.
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let y = step / 2; y < builtH + step; y += step) {
      for (let x = step / 2; x < w + step; x += step) {
        const nx = x + (rnd() - 0.5) * step * 0.7;
        const ny = y + (rnd() - 0.5) * step * 0.7;
        nodes.push({ x: nx, y: ny, ox: nx, oy: ny });
      }
    }
    edges = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[i].x - nodes[j].x;
        const dy = nodes[i].y - nodes[j].y;
        if (dx * dx + dy * dy < step * step * 1.6 && rnd() > 0.45) edges.push([i, j]);
      }
    }
    packets = [];
  };

  const draw = (time: number) => {
    if (!w || !h) return; // hidden or not laid out yet: nothing to draw (and no division by zero below)
    ctx.clearRect(0, 0, w, h);
    const px = (mouse.x - 0.5) * 14;
    const py = (mouse.y - 0.5) * 14;
    for (const n of nodes) {
      n.x = n.ox + px * (n.oy / h);
      n.y = n.oy + py * (n.ox / w);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(244,244,245,0.07)";
    ctx.beginPath();
    for (const [a, b] of edges) {
      ctx.moveTo(nodes[a].x, nodes[a].y);
      ctx.lineTo(nodes[b].x, nodes[b].y);
    }
    ctx.stroke();
    // All nodes in one path and one fill (a separate path per node meant hundreds of fill calls per frame)
    ctx.fillStyle = "rgba(195,197,203,0.3)";
    ctx.beginPath();
    for (const n of nodes) {
      ctx.moveTo(n.x + 1.3, n.y);
      ctx.arc(n.x, n.y, 1.3, 0, Math.PI * 2);
    }
    ctx.fill();
    // Payment packets: lights moving along the edges; now and then a green one (receipt).
    if (time && packets.length < Math.min(26, edges.length / 6) && Math.random() < 0.12) {
      const [a, b] = edges[Math.floor(Math.random() * edges.length)];
      packets.push(Math.random() < 0.5 ? { a, b, t: 0, speed: 0.006 + Math.random() * 0.01, ok: Math.random() < 0.25 } : { a: b, b: a, t: 0, speed: 0.006 + Math.random() * 0.01, ok: Math.random() < 0.25 });
    }
    // Speed in "per 60 Hz frame" units scaled by the real frame time: the same pace on 60 and 120 Hz screens; a long gap
    // (tab back in front) doesn't make packets jump.
    const dt = time && last ? Math.min(time - last, 50) / (1000 / 60) : 1;
    last = time;
    for (const p of packets) {
      p.t += p.speed * dt;
      const A = nodes[p.a];
      const B = nodes[p.b];
      const x = A.x + (B.x - A.x) * p.t;
      const y = A.y + (B.y - A.y) * p.t;
      const tx = A.x + (B.x - A.x) * Math.max(0, p.t - 0.25);
      const ty = A.y + (B.y - A.y) * Math.max(0, p.t - 0.25);
      const color = p.ok ? "76,195,138" : "244,244,245";
      const g = ctx.createLinearGradient(tx, ty, x, y);
      g.addColorStop(0, `rgba(${color},0)`);
      g.addColorStop(1, `rgba(${color},0.9)`);
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.fillStyle = `rgba(${color},1)`;
      ctx.beginPath();
      ctx.arc(x, y, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    packets = packets.filter((p) => p.t < 1);
  };

  let last = 0; // the previous frame's time (rAF ms)
  const loop = (time: number) => {
    draw(time);
    raf = visible && !reduced.matches ? requestAnimationFrame(loop) : 0;
  };
  const resume = () => {
    if (!raf && visible && !reduced.matches) (last = 0), (raf = requestAnimationFrame(loop));
  };

  size();
  draw(0);
  resume();
  new ResizeObserver(() => {
    size();
    draw(0);
  }).observe(canvas);
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    resume();
  }).observe(canvas);
  window.addEventListener("pointermove", (e) => {
    mouse.x = e.clientX / window.innerWidth;
    mouse.y = e.clientY / window.innerHeight;
  }, { passive: true });
  reduced.addEventListener("change", () => (reduced.matches ? draw(0) : resume()));
}

for (const c of document.querySelectorAll<HTMLCanvasElement>("canvas[data-net]")) startNet(c);

// Loops in the visuals (CSS animations) only play while on screen: the `.in` class. With reduced motion CSS stops them anyway.
{
  const io = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)), { threshold: 0.15 });
  for (const el of document.querySelectorAll("[data-live]")) io.observe(el);
}

// ---------- GSAP scenes (scenes.ts) ----------
// Only where there's something to animate: a page without any of these (a docs article) never downloads GSAP.
const SCENE_TARGETS = [
  "[data-scene]", "[data-split]", "[data-fade]", "[data-reveal]", "[data-parallax]", "[data-count]", "[data-demo]", "[data-iso]",
  "[data-timeline]", "[data-step]", "[data-logo3d]", "[data-pays]", "[data-fill]", "[data-line]", "[data-meter]", "[data-lines]",
  ".hero .hero-copy", ".final .orb", ".setup .bar",
].join(",");
// With reduced motion the scenes do nothing (content is static and fully visible), so GSAP isn't downloaded at all.
if (document.querySelector(SCENE_TARGETS) && !matchMedia("(prefers-reduced-motion: reduce)").matches) void import("./scenes.ts");
