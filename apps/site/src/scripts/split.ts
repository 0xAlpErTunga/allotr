// The amounts under the split budget (Split.astro), in step with the 3D bars (splitclock.ts). It also drives the flat bars
// shown without WebGL.
import { flag, liveLoop, setText } from "./live.ts";
import { CUT, JOIN, PAY, REFUSED_TURN, SHARES, spentBy, splitTime } from "./splitclock.ts";

for (const el of document.querySelectorAll<HTMLElement>("[data-shares]")) {
  const rows = [...el.querySelectorAll<HTMLElement>("[data-sr]")];
  const values = rows.map((r) => r.querySelector("[data-sv]"));
  const total = el.querySelector("[data-st]");
  liveLoop(el, () => {
    const T = splitTime();
    let sum = 0;
    rows.forEach((r, i) => {
      const v = spentBy(i, T, PAY * 0.8);
      sum += v;
      setText(values[i], v.toFixed(2));
      r.style.setProperty("--p", (spentBy(i, T) / SHARES[i]).toFixed(3));
    });
    setText(total, sum.toFixed(2));
    flag(el, "apart", T >= CUT + 0.55 && T < JOIN + 0.15);
    flag(el, "full", T >= REFUSED_TURN && T < JOIN);
  });
}
