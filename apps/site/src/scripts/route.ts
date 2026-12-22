// The words and the paper of the seller scenes, in step with the 3D coins (routeclock.ts): Route.astro on /sellers and the
// receipt printer alone on the home page.
import { flag, liveLoop } from "./live.ts";
import { A, B, TILL, printed, routeTime, tillTime } from "./routeclock.ts";

const paper = (el: HTMLElement, T: number, from: number, tear: number) => {
  const p = el.querySelector<HTMLElement>("[data-paper]");
  p?.style.setProperty("--print", (T < tear + 0.6 ? printed(T, from) : 0).toFixed(3));
  flag(p, "torn", T >= tear && T < tear + 0.6);
};

for (const el of document.querySelectorAll<HTMLElement>("[data-route]")) {
  const steps = [...el.querySelectorAll<HTMLElement>("[data-rs]")];
  // [passed from, until], [failed from, until]; the first step passes in both rounds
  const ok = [A.valid, A.done, A.settled, A.print + 0.3];
  liveLoop(el, () => {
    const T = routeTime();
    steps.forEach((s, i) => {
      flag(s, "ok", (T >= ok[i] && T < A.tear) || (i === 0 && T >= B.valid && T < B.end));
      flag(s, "err", (i === 1 || i === 3) && T >= B.failed + (i === 3 ? 0.4 : 0) && T < B.end);
    });
    paper(el, T, A.print, A.tear);
  });
}
for (const el of document.querySelectorAll<HTMLElement>("[data-till]")) {
  liveLoop(el, () => paper(el, tillTime(), TILL.print, TILL.tear));
}
