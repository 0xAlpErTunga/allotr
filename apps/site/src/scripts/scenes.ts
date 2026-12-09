// The site's GSAP scenes (see motion.ts for the markup). Loaded by motion.ts only on pages that have something to animate,
// so the docs articles don't download GSAP at all.

import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { DrawSVGPlugin } from "gsap/DrawSVGPlugin";
import { SplitText } from "gsap/SplitText";
import { MotionPathPlugin } from "gsap/MotionPathPlugin";

gsap.registerPlugin(ScrollTrigger, DrawSVGPlugin, SplitText, MotionPathPlugin);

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

// Things the scenes leave outside GSAP's own revert (observers, added nodes): undone when the breakpoint changes, so
// crossing 901 px back and forth doesn't stack observers or leave a "typing" dot behind.
const undo: (() => void)[] = [];

function whenVisible(el: Element, tl: gsap.core.Timeline) {
  tl.pause();
  const io = new IntersectionObserver(([e]) => (e.isIntersecting ? tl.play() : tl.pause()), { threshold: 0.2 });
  io.observe(el);
  undo.push(() => io.disconnect());
}

function chatDemo(el: HTMLElement) {
  const steps = [...el.querySelectorAll<HTMLElement>("[data-step]")];
  const meter = el.querySelector<HTMLElement>("[data-meter]");
  const body = el.querySelector<HTMLElement>(".win-body");
  const typing = document.createElement("div");
  typing.className = "typing";
  typing.innerHTML = "<i></i><i></i><i></i>";
  undo.push(() => typing.remove());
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
      for (const f of undo.splice(0)) f();
      for (const s of document.querySelectorAll("[data-scene]")) s.classList.remove("pinned", "live");
      for (const s of document.querySelectorAll(".steps li.active, .steps li.lit")) s.classList.remove("active", "lit");
    };
  },
);

// Refresh measurements once fonts and images have settled (this module may load after the load event).
if (document.readyState === "complete") ScrollTrigger.refresh();
else window.addEventListener("load", () => ScrollTrigger.refresh());
