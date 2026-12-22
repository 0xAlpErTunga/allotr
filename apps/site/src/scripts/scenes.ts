// The site's GSAP scenes (see motion.ts for the markup). Loaded by motion.ts only on pages that have something to animate,
// so the docs articles don't download GSAP at all.

import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";

gsap.registerPlugin(ScrollTrigger, SplitText);

document.documentElement.classList.add("js-motion");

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
    const { motion } = context.conditions as { motion: boolean };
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

    // Rise in when entering the screen
    gsap.set("[data-reveal]", { autoAlpha: 0, y: 36 });
    ScrollTrigger.batch("[data-reveal]", {
      start: "top 88%",
      once: true,
      onEnter: (els) => gsap.to(els, { autoAlpha: 1, y: 0, duration: 0.9, stagger: 0.09, ease: "power3.out", overwrite: true }),
    });

    // The hero text drifts away slightly on scroll (the mockup stays put)
    for (const hero of document.querySelectorAll<HTMLElement>(".hero")) {
      const inner = hero.querySelector(".hero-copy");
      if (inner) gsap.to(inner, { yPercent: 18, autoAlpha: 0.15, ease: "none", scrollTrigger: { trigger: hero, start: "top top", end: "bottom top", scrub: true } });
    }

    // Seller setup timeline: the line fills on scroll
    for (const tl of document.querySelectorAll<HTMLElement>("[data-timeline]")) {
      const line = tl.querySelector(".tl-line");
      const vertical = window.innerWidth <= 900;
      if (line) gsap.fromTo(line, vertical ? { scaleY: 0 } : { scaleX: 0 }, { ...(vertical ? { scaleY: 1 } : { scaleX: 1 }), ease: "none", scrollTrigger: { trigger: tl, start: "top 80%", end: "bottom 60%", scrub: true } });
    }

    // Live mockups
    for (const el of document.querySelectorAll<HTMLElement>("[data-demo=log]")) logDemo(el);

    return () => {
      for (const f of undo.splice(0)) f();
    };
  },
);

// Refresh measurements once fonts and images have settled (this module may load after the load event).
if (document.readyState === "complete") ScrollTrigger.refresh();
else window.addEventListener("load", () => ScrollTrigger.refresh());
