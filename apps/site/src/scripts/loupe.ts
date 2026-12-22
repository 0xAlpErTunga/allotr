// "Your agent checks every seller first" (Trust.astro): a loupe goes down the list of sellers. Under it a name is larger
// and in its verdict's colour; once the name has been read, the verdict is written below it. This file is the clock and
// the loupe's place on the page: home.ts calls moveLoupe() on every frame, and so does stage3d.ts just before it draws
// the metal ring at the same place (same frame time in, same place out, so the ring never trails the lens).
export const LOUPE_PERIOD = 12.6;
/** When the loupe starts to read each name; it reads for READ seconds and the verdict follows. */
export const START = [0.7, 3.7, 6.7] as const;
export const READ = 1.7, VERDICT = 1.85;
/** The reported seller waits for the user until this moment. */
export const APPROVED = 9.9, LOUPE_RESET = 12.2;
const ZOOM = 1.32;

const list = document.querySelector<HTMLElement>("[data-trust]");
const zoom = list?.querySelector<HTMLElement>("[data-zoom]");
const lens = list?.querySelector<HTMLElement>("[data-a=lens]");
const names = [...(list?.querySelectorAll<HTMLElement>("[data-host]") ?? [])];
const copies = [...(zoom?.children ?? [])] as HTMLElement[];

type Row = { x0: number; x1: number; y: number };
let rows: Row[] = [], r = 0, pad = 0;
const measure = () => {
  if (!list || !zoom || !lens) return;
  const o = list.getBoundingClientRect();
  r = lens.offsetWidth / 2;
  pad = r * 2;
  rows = names.map((el, i) => {
    const b = el.getBoundingClientRect(), x = b.left - o.left, y = b.top - o.top;
    copies[i].style.transform = `translate(${x + pad}px, ${y + pad}px)`;
    // it stops just past the name, or at the edge of a narrow screen
    return { x0: x + r * 0.15, x1: Math.min(x + b.width + r * 1.2, o.width - r * 0.55), y: y + b.height / 2 };
  });
};
if (list) new ResizeObserver(measure).observe(list);
document.fonts?.ready.then(measure);

const ease = (u: number) => { const k = Math.min(1, Math.max(0, u)); return k * k * (3 - 2 * k); };
/** Along each name while it is read, then to the next one; after the last, back up to the first. */
function at(T: number) {
  const n = rows.length, t = T < START[0] ? T + LOUPE_PERIOD : T;
  let i = n - 1;
  while (i > 0 && t < START[i]) i--;
  const a = rows[i], b = rows[(i + 1) % n];
  const leave = i === n - 1 ? LOUPE_RESET : START[i + 1] - 0.75, due = i === n - 1 ? LOUPE_PERIOD + START[0] : START[i + 1];
  if (t < leave) return { x: a.x0 + (a.x1 - a.x0) * ease((t - START[i]) / READ), y: a.y };
  const u = ease((t - leave) / (due - leave));
  return { x: a.x1 + (b.x0 - a.x1) * u, y: a.y + (b.y - a.y) * u };
}
let last = -1;
/** `now`: the animation frame's own time in ms. */
export function moveLoupe(now: number) {
  if (now === last || !zoom || !lens || !rows.length) return;
  last = now;
  const T = (now / 1000) % LOUPE_PERIOD;
  const { x, y } = at(T);
  lens.style.transform = `translate(${x - r}px, ${y - r}px)`;
  zoom.style.inset = `${-pad}px`;
  zoom.style.transformOrigin = `${x + pad}px ${y + pad}px`;
  zoom.style.transform = `scale(${ZOOM})`;
  zoom.style.clipPath = `circle(${(r * 0.97) / ZOOM}px at ${x + pad}px ${y + pad}px)`;
  zoom.style.setProperty("--x", `${x + pad}px`);
  zoom.style.setProperty("--y", `${y + pad}px`);
}
