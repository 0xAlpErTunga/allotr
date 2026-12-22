// The clock of the "You run your API, we handle the chain" scene (Route.astro) and of the small receipt printer on the
// home page (Receipt.astro): stage3d.ts moves the coins from it, route.ts the words and the paper.
// Round one: a payment is checked, the API does its work, the payment is settled on Base, a receipt is printed. Round two:
// the payment is fine but the API fails, so the coin goes back and nothing is charged.
export const ROUTE_PERIOD = 18.4;
/** Round one: the coin reaches the ring, its four checks pass, it waits over the API, waits over the block, lands on the printer. */
export const A = { from: 0.3, ring: 1.2, check: 1.4, valid: 2.6, go: 2.9, api: 3.7, done: 5.2, leave: 5.4, block: 6.3, settled: 7.1, out: 8.1, till: 9.0, print: 9.3, tear: 12.0 };
/** Round two: the same up to the API, which fails; the coin goes back the way it came. */
export const B = { from: 12.2, ring: 13.1, check: 13.2, valid: 14.0, go: 14.2, api: 14.9, failed: 15.9, back: 16.3, gone: 17.4, end: 18.1 };
export const CHECKS = 4;

/** The home page's printer: a coin every round. */
export const TILL_PERIOD = 7.4;
export const TILL = { from: 0.3, till: 1.3, print: 1.6, tear: 6.5 };

const LINES = 7, LINE = 0.24;
/** How much of the paper is out (0..1): line by line, like a till, `from` seconds on. */
export const printed = (T: number, from: number) => {
  const u = Math.max(0, (T - from) / LINE), n = Math.floor(u), k = Math.min(1, (u - n) / 0.55);
  return Math.min(1, (n + k * k * (3 - 2 * k)) / LINES);
};
export const printing = (T: number, from: number) => T >= from && T < from + LINES * LINE;
export const routeTime = () => (performance.now() / 1000) % ROUTE_PERIOD;
export const tillTime = () => (performance.now() / 1000) % TILL_PERIOD;
