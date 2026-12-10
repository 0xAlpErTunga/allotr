// One shared clock for the wallet section: home.ts plays the cards from it and stage3d.ts flies the coins from it,
// so a coin lands on a card exactly when that card reacts.
export const FLOW_PERIOD = 8; // seconds per loop
// Coin hops between the cards: [start, end] in seconds; hop k goes from card k to card k + 1.
export const FLOW_HOPS: readonly (readonly [number, number])[] = [[0.5, 1.5], [2.4, 3.4], [4.4, 5.4]];
export const flowTime = () => (performance.now() / 1000) % FLOW_PERIOD;
