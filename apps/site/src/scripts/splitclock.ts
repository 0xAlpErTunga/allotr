// The clock of the "One budget, split between your agents" scene: stage3d.ts moves the bars and coins from it, split.ts
// shows the amounts from it. One task budget is cut into three shares, the agents pay from their own share, the third
// uses its share up and its next payment is refused, then the shares join again and show what the task spent in total.
export const SPLIT_PERIOD = 15;
export const BUDGET = 2;
export const SHARES = [1, 0.6, 0.4] as const;
/** The bar is cut and moves apart; the parts join again; what each spent becomes one sum; it empties for the next round. */
export const CUT = 1.6, CUT_END = 2.6, JOIN = 11.4, JOIN_END = 12.2, SUM = 12.9, RESET = 14.4;
/** A payment's coin flies this long; the amount counts up as it lands. */
export const PAY = 0.75;
/** The third agent's payment that no longer fits. */
export const REFUSED = 7.4, REFUSED_TURN = REFUSED + 0.4;
export const PAYS: readonly { who: 0 | 1 | 2; at: number; usdc: number }[] = [
  { who: 0, at: 3.1, usdc: 0.14 }, { who: 2, at: 3.5, usdc: 0.12 }, { who: 1, at: 3.9, usdc: 0.08 },
  { who: 2, at: 4.6, usdc: 0.13 }, { who: 0, at: 5.0, usdc: 0.12 }, { who: 1, at: 5.5, usdc: 0.06 },
  { who: 2, at: 6.0, usdc: 0.15 }, { who: 0, at: 6.6, usdc: 0.1 },
  { who: 0, at: 8.6, usdc: 0.13 }, { who: 1, at: 9.1, usdc: 0.09 }, { who: 0, at: 10.0, usdc: 0.12 },
];

const smooth = (t: number) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
/** What agent `i` has spent at T; `delay` shifts it (the bar fills as the coin leaves, the text counts as it lands). */
export const spentBy = (i: number, T: number, delay = 0) =>
  PAYS.reduce((s, p) => s + (p.who === i ? p.usdc * smooth((T - p.at - delay) / 0.4) : 0), 0) * (1 - smooth((T - RESET) / 0.45));
/** The end of the round, for the page without JS or with reduced motion. */
export const spentTotal = (i: number) => PAYS.reduce((s, p) => s + (p.who === i ? p.usdc : 0), 0);
export const splitTime = () => (performance.now() / 1000) % SPLIT_PERIOD;
