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

import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { DrawSVGPlugin } from "gsap/DrawSVGPlugin";
import { SplitText } from "gsap/SplitText";
import { MotionPathPlugin } from "gsap/MotionPathPlugin";

gsap.registerPlugin(ScrollTrigger, DrawSVGPlugin, SplitText, MotionPathPlugin);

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
    ctx.fillStyle = "rgba(195,197,203,0.3)";
    for (const n of nodes) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
    // Payment packets: lights moving along the edges; now and then a green one (receipt).
    if (time && packets.length < Math.min(26, edges.length / 6) && Math.random() < 0.12) {
      const [a, b] = edges[Math.floor(Math.random() * edges.length)];
      packets.push(Math.random() < 0.5 ? { a, b, t: 0, speed: 0.006 + Math.random() * 0.01, ok: Math.random() < 0.25 } : { a: b, b: a, t: 0, speed: 0.006 + Math.random() * 0.01, ok: Math.random() < 0.25 });
    }
    for (const p of packets) {
      p.t += p.speed;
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

  const loop = (time: number) => {
    draw(time);
    raf = visible && !reduced.matches ? requestAnimationFrame(loop) : 0;
  };
  const resume = () => {
    if (!raf && visible && !reduced.matches) raf = requestAnimationFrame(loop);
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

// ---------- GSAP sahneleri ----------

document.documentElement.classList.add("js-motion");

function sceneTimeline(scene: HTMLElement) {
  const root = scene.querySelector<HTMLElement>(".diagram");
  const svg = root?.querySelector("svg");
  const tl = gsap.timeline({ defaults: { ease: "power2.out" } });
  if (!root) return { tl, count: 0 };
  const items = [...root.querySelectorAll<HTMLElement | SVGElement>("[data-at]")];
  const count = Math.max(1, ...items.map((el) => Number(el.dataset.at)));
  for (let i = 1; i <= count; i++) {
    const at = i - 1;
    const group = items.filter((el) => Number(el.dataset.at) === i);
    const paths = group.filter((el) => el.classList.contains("d-path") && el.dataset.arrow === undefined);
    const packets = group.filter((el) => el.dataset.packet);
    const rest = group.filter((el) => !paths.includes(el) && !packets.includes(el));
    if (paths.length) tl.fromTo(paths, { drawSVG: "0%" }, { drawSVG: "100%", duration: 0.55, stagger: 0.08, ease: "power1.inOut" }, at);
    if (rest.length) tl.fromTo(rest, { autoAlpha: 0, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.4, stagger: 0.12 }, at + 0.15);
    // Sequence diagram: the arrow line grows from the left/right.
    for (const line of group.flatMap((el) => [...el.querySelectorAll<HTMLElement>("[data-line]")])) {
      const fromRight = line.classList.contains("l");
      tl.fromTo(line, { scaleX: 0, transformOrigin: fromRight ? "right" : "left" }, { scaleX: 1, duration: 0.4, ease: "power2.inOut" }, at + 0.15);
    }
    if (!svg) continue;
    for (const p of packets) {
      const route = svg.querySelector<SVGPathElement>(p.dataset.packet!);
      if (!route) continue;
      tl.fromTo(p, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.05 }, at);
      tl.to(p, { motionPath: { path: route, align: route, alignOrigin: [0.5, 0.5] }, duration: 0.6, ease: "power1.inOut" }, at);
      tl.to(p, { autoAlpha: 0, duration: 0.1 }, at + 0.6);
    }
  }
  tl.to({}, { duration: 0.5 }); // a short pause at the end so the last step can be read
  return { tl, count };
}

// ---------- Live UI mockups (video-like loop) ----------
// Plays only while on screen; untouched with reduced motion (static, full content).

function whenVisible(el: Element, tl: gsap.core.Timeline) {
  tl.pause();
  new IntersectionObserver(([e]) => (e.isIntersecting ? tl.play() : tl.pause()), { threshold: 0.2 }).observe(el);
}

function chatDemo(el: HTMLElement) {
  const steps = [...el.querySelectorAll<HTMLElement>("[data-step]")];
  const meter = el.querySelector<HTMLElement>("[data-meter]");
  const body = el.querySelector<HTMLElement>(".win-body");
  const typing = document.createElement("div");
  typing.className = "typing";
  typing.innerHTML = "<i></i><i></i><i></i>";
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 2.5, defaults: { ease: "power2.out" } });
  tl.set(steps, { autoAlpha: 0, y: 8 }).set(meter, { scaleX: 0 });
  tl.add(() => { if (typing.parentNode) typing.remove(); });
  steps.forEach((s, i) => {
    const isTool = s.classList.contains("tool");
    // The "typing" indicator isn't added as a new line (the box grew and shrank, shifting the hero's height);
    // it sits over the already reserved (invisible) slot of the next message.
    if (i > 0 && body) {
      tl.add(() => {
        typing.style.top = `${s.offsetTop}px`;
        typing.style.left = `${s.offsetLeft}px`;
        body.appendChild(typing);
      }, "+=0.15").to({}, { duration: isTool ? 0.6 : 1.1 }).add(() => typing.remove());
    }
    tl.to(s, { autoAlpha: 1, y: 0, duration: 0.45 }, i === 0 ? 0.4 : ">");
    if (s.classList.contains("ok")) tl.to(meter, { scaleX: i === steps.length - 2 ? 1 : 0.15, duration: 0.6 }, "<");
    if (s.classList.contains("warn")) tl.to({}, { duration: 1.4 });
  });
  tl.to({}, { duration: 4 });
  whenVisible(el, tl);
}

function budgetDemo(el: HTMLElement) {
  const fills = [...el.querySelectorAll<HTMLElement>("[data-fill]")];
  const rows = [...el.querySelectorAll<HTMLElement>("[data-pays] li")];
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 1.5 });
  tl.fromTo(fills, { scaleX: 0, transformOrigin: "left" }, { scaleX: 1, duration: 2.2, stagger: 0.25, ease: "power2.out" });
  tl.fromTo(rows, { autoAlpha: 0, x: -8 }, { autoAlpha: 1, x: 0, duration: 0.4, stagger: 0.5 }, 0.6);
  tl.to({}, { duration: 3 });
  tl.to(rows, { autoAlpha: 0, duration: 0.4 });
  whenVisible(el, tl);
}

function logDemo(el: HTMLElement) {
  const box = el.querySelector<HTMLElement>("[data-lines]");
  if (!box) return;
  const pool = [...box.children].map((n) => n.cloneNode(true) as HTMLElement);
  let k = 0;
  const tl = gsap.timeline({ repeat: -1 });
  tl.add(() => {
    const ln = pool[k++ % pool.length].cloneNode(true) as HTMLElement;
    box.appendChild(ln);
    gsap.fromTo(ln, { autoAlpha: 0, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.35 });
    while (box.children.length > 14) box.firstElementChild?.remove();
  }).to({}, { duration: 0.9 });
  whenVisible(el, tl);
}

// Loops in the visuals (CSS animations) only play while on screen: the `.in` class. With reduced motion CSS stops them anyway.
{
  const io = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)), { threshold: 0.15 });
  for (const el of document.querySelectorAll("[data-live]")) io.observe(el);
}

const mm = gsap.matchMedia();

mm.add(
  { motion: "(prefers-reduced-motion: no-preference)", desktop: "(min-width: 901px)" },
  (context) => {
    const { motion, desktop } = context.conditions as { motion: boolean; desktop: boolean };
    if (!motion) return; // reduced motion: everything as is, fully visible

    // Hero heading: masked line/word reveal
    for (const el of document.querySelectorAll<HTMLElement>("[data-split]")) {
      SplitText.create(el, {
        type: "words,lines",
        mask: "lines",
        autoSplit: true,
        onSplit: (self) => {
          // The mask line clips overflow: so descenders of letters like g, y, ş (and the dots of Ü, İ) aren't cut,
          // the mask gets top/bottom padding, and a negative margin keeps the line height the same.
          for (const m of self.masks as HTMLElement[]) {
            m.style.padding = "0.08em 0 0.18em";
            m.style.margin = "-0.08em 0 -0.18em";
          }
          return gsap.from(self.words, { yPercent: 120, duration: 1.1, stagger: 0.045, ease: "expo.out", delay: 0.1 });
        },
      });
    }
    gsap.from("[data-fade]", { autoAlpha: 0, y: 18, duration: 0.9, stagger: 0.1, ease: "power3.out", delay: 0.45 });

    // Ekrana girince belirme
    gsap.set("[data-reveal]", { autoAlpha: 0, y: 36 });
    ScrollTrigger.batch("[data-reveal]", {
      start: "top 88%",
      once: true,
      onEnter: (els) => gsap.to(els, { autoAlpha: 1, y: 0, duration: 0.9, stagger: 0.09, ease: "power3.out", overwrite: true }),
    });

    // Paralaks
    for (const el of document.querySelectorAll<HTMLElement>("[data-parallax]")) {
      const speed = Number(el.dataset.parallax) || 0.2;
      gsap.to(el, { yPercent: -speed * 100, ease: "none", scrollTrigger: { trigger: el.closest("section") ?? el, start: "top bottom", end: "bottom top", scrub: true } });
    }

    // The hero text drifts away slightly on scroll (the mockup stays put)
    for (const hero of document.querySelectorAll<HTMLElement>(".hero")) {
      const inner = hero.querySelector(".hero-copy");
      if (inner) gsap.to(inner, { yPercent: 18, autoAlpha: 0.15, ease: "none", scrollTrigger: { trigger: hero, start: "top top", end: "bottom top", scrub: true } });
    }

    // Setup bars
    for (const bar of document.querySelectorAll<HTMLElement>(".setup .bar")) {
      gsap.fromTo(bar, { scaleX: 0 }, { scaleX: 1, ease: "none", scrollTrigger: { trigger: bar.closest("li"), start: "top 85%", end: "top 45%", scrub: true } });
    }

    // The light orb in the final call to action
    for (const orb of document.querySelectorAll<HTMLElement>(".final .orb")) {
      gsap.fromTo(orb, { scale: 0.6, autoAlpha: 0.3 }, { scale: 1.1, autoAlpha: 1, ease: "none", scrollTrigger: { trigger: orb.closest("section"), start: "top bottom", end: "center center", scrub: true } });
    }

    // Isometric drawings: lines are drawn when they enter the screen
    for (const svg of document.querySelectorAll<SVGElement>("[data-iso]")) {
      const lines = svg.querySelectorAll(".iso-l");
      gsap.fromTo(lines, { drawSVG: "0%" }, { drawSVG: "100%", duration: 1.4, stagger: 0.06, ease: "power2.inOut", scrollTrigger: { trigger: svg, start: "top 85%", once: true } });
    }

    // Counting numbers: in values like "~1 s" the number counts up from 0 (the rest of the text stays)
    for (const el of document.querySelectorAll<HTMLElement>("[data-count]")) {
      const text = el.textContent ?? "";
      const m = /(\d+(?:[.,]\d+)?)/.exec(text);
      if (!m) continue;
      const target = Number(m[1].replace(",", "."));
      const dec = m[1].includes(".") || m[1].includes(",") ? m[1].split(/[.,]/)[1].length : 1;
      const sep = m[1].includes(",") ? "," : ".";
      const o = { v: 0 };
      gsap.to(o, {
        v: target, duration: 1.2, ease: "power2.out",
        scrollTrigger: { trigger: el, start: "top 90%", once: true },
        onUpdate: () => (el.textContent = text.replace(m[1], o.v.toFixed(dec).replace(".", sep))),
        onComplete: () => (el.textContent = text),
      });
    }

    // Lit 3D logo: rotates on scroll, from a different direction on each page. Since it's at the very end of the page, the end is "page end"
    // (end: "max"); refreshPriority -1: its position is computed AFTER the spacing added by pinned scenes (otherwise
    // on pages with scenes the start was miscalculated and the logo never rotated).
    const spins: Record<string, [gsap.TweenVars, gsap.TweenVars]> = {
      right: [{ rotateX: 26, rotateY: -70 }, { rotateX: 8, rotateY: 18 }],
      left: [{ rotateX: 26, rotateY: 70 }, { rotateX: 8, rotateY: -18 }],
      up: [{ rotateX: -60, rotateY: -16 }, { rotateX: 14, rotateY: 12 }],
      down: [{ rotateX: 70, rotateY: 16 }, { rotateX: 6, rotateY: -12 }],
    };
    for (const obj of document.querySelectorAll<HTMLElement>("[data-logo3d]")) {
      const [from, to] = spins[obj.dataset.logo3d ?? ""] ?? spins.right;
      gsap.fromTo(obj, from, { ...to, ease: "none", scrollTrigger: { trigger: obj.closest("section") ?? obj, start: "top bottom", end: "max", scrub: 0.8, refreshPriority: -1 } });
    }

    // Seller setup timeline: the line fills on scroll
    for (const tl of document.querySelectorAll<HTMLElement>("[data-timeline]")) {
      const line = tl.querySelector(".tl-line");
      const vertical = window.innerWidth <= 900;
      if (line) gsap.fromTo(line, vertical ? { scaleY: 0 } : { scaleX: 0 }, { ...(vertical ? { scaleY: 1 } : { scaleX: 1 }), ease: "none", scrollTrigger: { trigger: tl, start: "top 80%", end: "bottom 60%", scrub: true } });
    }

    // Live mockups
    for (const el of document.querySelectorAll<HTMLElement>("[data-demo=chat]")) chatDemo(el);
    for (const el of document.querySelectorAll<HTMLElement>("[data-demo=budget]")) budgetDemo(el);
    for (const el of document.querySelectorAll<HTMLElement>("[data-demo=log]")) logDemo(el);

    // Sahneler
    for (const scene of document.querySelectorAll<HTMLElement>("[data-scene]")) {
      const { tl, count } = sceneTimeline(scene);
      const steps = [...scene.querySelectorAll<HTMLElement>(".steps li")];
      const setActive = (i: number) => steps.forEach((s, k) => s.classList.toggle("active", k === i));
      const grid = scene.querySelector<HTMLElement>(".scene-grid");
      if (scene.classList.contains("stack")) {
        // Stacked scene: no pinning; the diagram plays as it passes the screen, the steps below light up in turn.
        // Accumulating light: since the text is below the diagram, by the time it was read the progress had already moved
        // to later steps and the first steps always stayed dim. Now a reached step stays lit (`lit`), the one playing is also `active`.
        scene.classList.add("live");
        let reached = 0;
        const light = (i: number) => {
          reached = Math.max(reached, i);
          steps.forEach((s, k) => s.classList.toggle("lit", k <= reached));
          setActive(i);
        };
        light(0);
        ScrollTrigger.create({
          trigger: scene.querySelector(".diagram") ?? scene,
          start: "top 70%",
          end: "bottom 30%",
          scrub: 0.6,
          animation: tl,
          onUpdate: (self) => light(Math.min(steps.length - 1, Math.floor(self.progress * tl.duration() + 0.25))),
        });
      } else if (desktop && grid) {
        scene.classList.add("pinned");
        setActive(0);
        ScrollTrigger.create({
          trigger: grid,
          pin: true,
          start: () => `top ${document.querySelector<HTMLElement>("[data-header]")?.offsetHeight ?? 64}px`,
          end: () => `+=${Math.max(1, count) * window.innerHeight * 0.75}`,
          scrub: 0.6,
          animation: tl,
          invalidateOnRefresh: true,
          onUpdate: (self) => {
            const t = self.progress * tl.duration();
            setActive(Math.min(steps.length - 1, Math.max(0, Math.floor(t + 0.75))));
          },
        });
      } else {
        // No pinning on phones: the diagram is drawn on scroll, the steps appear one by one.
        ScrollTrigger.create({ trigger: scene.querySelector(".diagram") ?? scene, start: "top 75%", end: "bottom 35%", scrub: 0.6, animation: tl });
      }
    }

    return () => {
      for (const s of document.querySelectorAll("[data-scene]")) s.classList.remove("pinned", "live");
      for (const s of document.querySelectorAll(".steps li.active, .steps li.lit")) s.classList.remove("active", "lit");
    };
  },
);

// Refresh measurements once fonts and images have settled.
window.addEventListener("load", () => ScrollTrigger.refresh());
