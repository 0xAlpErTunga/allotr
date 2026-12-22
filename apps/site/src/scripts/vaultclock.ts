// The clock of the "Your money stays in your wallet" scene. stage3d.ts moves the coins from it and home.ts updates the
// numbers from it, so a number changes exactly when its coin arrives.
//
// One loop is one day: five coins (1 USDC each, the example grant's daily limit) go wallet → limit ring → agent wallet,
// each is spent as small payments, the sixth is turned back at the ring, then a new day starts.
export const PERIOD = 14.8;
export const LIMIT = 5;
const FIRST = 0.5, STEP = 1.9;
export const FLY = 1.05; // wallet → agent
export const AT_GATE = 0.5; // share of the flight at which the coin is in the ring
export const passAt = (i: number) => FIRST + i * STEP;
export const BLOCK = { start: 11, hit: 11.42, home: 12.1, reset: 14.2 };
// The coin that was waiting in the agent wallet turns into small payments at the mouth of its tube.
export const POP = 0.3;
export const CHANGE = { n: 5, gap: 0.17, fly: 0.62 };
export const popAt = (i: number) => passAt(i) + FLY;
/** Small payment k of pass i: leaves at, lands at, on which row. */
export const change = (i: number, k: number, rows: number) => {
  const from = popAt(i) + POP * 0.8 + k * CHANGE.gap;
  return { from, to: from + CHANGE.fly, row: (i * 2 + k) % Math.max(1, rows) };
};
export const vaultTime = () => (performance.now() / 1000) % PERIOD;
/** How many coins have gone through the ring today. */
export const passed = (T: number) => {
  if (T >= BLOCK.reset) return 0;
  let n = 0;
  for (let i = 0; i < LIMIT; i++) if (T >= passAt(i) + FLY * AT_GATE) n++;
  return n;
};
