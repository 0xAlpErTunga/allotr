// Usage fee ledger, scanning on demand: `catchUp` brings the ledger level with the chain before a fee is quoted or charged, with
// as few RPC calls as possible, and says so when it can't.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, Hex } from "viem";
import { CATCH_UP_FRESH_MS, CATCH_UP_WAIT_MS, MemoryUsageStore, blockPace, usageFeeLedger, type AgentTransfer, type UsageLogs } from "../src/index.ts";

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const AGENT = address(0xa1), OWNER = address(0xb1), SELLER = address(0xc1), FEE_TO = address(0xd1);

/** A chain with a block every `block` seconds (2) on a clock the test moves; every RPC call is counted. `told`: what the ledger is told about that. */
function world(o: { rateOf?: (a: Address, ago: number) => number | undefined; maxChunksPerTick?: number; block?: number; told?: number } = {}) {
  const block = o.block ?? 2;
  let ms = 0;
  let down = false;
  let gate: Promise<void> | undefined;
  const transfers: AgentTransfer[] = [];
  const calls = { head: 0, logs: 0 };
  const ranges: [bigint, bigint][] = [];
  const head = () => 1_000n + BigInt(Math.floor(ms / (block * 1000) + 1e-6));
  const rpc = async <T>(f: () => T): Promise<T> => {
    await gate;
    if (down) throw new Error("RPC down");
    return f();
  };
  const logs: UsageLogs = {
    latestBlock: () => (calls.head++, rpc(head)),
    transfersFrom: (agents, from, to) => (calls.logs++, ranges.push([from, to]), rpc(() => transfers.filter((t) => agents.some((a) => a.toLowerCase() === t.from) && t.block >= from && t.block <= to))),
  };
  const store = new MemoryUsageStore();
  const ledger = usageFeeLedger({
    store, logs, bps: 25, recipient: FEE_TO, now: () => ms, blockSeconds: o.told ?? block,
    ...(o.rateOf && { rateOf: o.rateOf }), ...(o.maxChunksPerTick && { maxChunksPerTick: o.maxChunksPerTick }),
  });
  return {
    ledger, store, calls, ranges, head,
    pass: (seconds: number) => (ms += seconds * 1000),
    down: (v: boolean) => (down = v),
    hold: () => {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      return () => ((gate = undefined), open());
    },
    transfers,
    pay: (value: bigint) => transfers.push({ from: AGENT, to: SELLER, value, block: head(), tx: `0x${transfers.length.toString(16).padStart(64, "0")}` as Hex }),
    /** Followed since now, ledger level with the chain. */
    start: async () => {
      await ledger.tick();
      await ledger.recordTopUp(AGENT, OWNER, 0n);
      ms += 60_000;
      await ledger.tick();
      calls.head = calls.logs = 0;
      ranges.length = 0;
    },
  };
}
const owed = async (w: ReturnType<typeof world>) => (await w.ledger.owed(AGENT)).owed;

test("catchUp: spending the background scan hasn't seen yet is in the debt; ten calls at once make one scan", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(120);
  assert.equal(await owed(w), 0n); // the ledger alone doesn't know
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, () => w.ledger.catchUp())), Array(10).fill(true));
  assert.equal(await owed(w), 2_500n);
  assert.deepEqual(w.calls, { head: 1, logs: 1 });
});

test("catchUp: a scan of the last seconds is good enough, an older one isn't", async () => {
  const w = world();
  await w.start();
  w.pass(CATCH_UP_FRESH_MS / 1000 - 1);
  assert.equal(await w.ledger.catchUp(), true);
  assert.equal(w.calls.head, 0);
  w.pass(1);
  assert.equal(await w.ledger.catchUp(), true);
  assert.equal(w.calls.head, 1);
});

test("catchUp: a failed scan answers false and leaves the ledger as it was; the next seconds don't try again; then nothing is lost or counted twice", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  w.down(true);
  assert.equal(await w.ledger.catchUp(), false);
  assert.equal(await owed(w), 0n);
  const tried = w.calls.head;
  assert.equal(await w.ledger.catchUp(), false);
  assert.equal(w.calls.head, tried); // not asked again
  w.down(false);
  w.pass(6);
  assert.equal(await w.ledger.catchUp(), true);
  assert.equal(await owed(w), 2_500n);
  w.pass(60);
  assert.equal(await w.ledger.catchUp(), true);
  assert.equal(await owed(w), 2_500n);
});

test("catchUp: a slow scan isn't waited for longer than the limit, and still finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  const release = w.hold();
  const answer = w.ledger.catchUp();
  t.mock.timers.tick(CATCH_UP_WAIT_MS);
  assert.equal(await answer, false);
  release();
  await w.ledger.tick(); // joins the scan that is still running
  assert.equal(await owed(w), 2_500n);
  assert.equal(w.calls.head, 1);
});

test("catchUp: a running scan that read the head too long ago is followed by one more", async () => {
  const w = world();
  await w.start();
  w.pass(60);
  const release = w.hold();
  const running = w.ledger.tick();
  w.pass(30);
  w.pay(1_000_000n);
  const answer = w.ledger.catchUp();
  release();
  await running;
  w.pass(10);
  assert.equal(await answer, true);
  assert.equal(w.calls.head, 2);
});

test("catchUp: a gap too long for one round is reported as not level, and a caller's cap only stops new scans", async () => {
  const w = world({ maxChunksPerTick: 2 });
  await w.start();
  w.pass(3 * 200 * 2); // three ranges
  assert.equal(await w.ledger.catchUp(), false);
  assert.equal(await w.ledger.catchUp({ allow: () => false }), false);
  assert.equal(w.calls.head, 1);
  assert.equal(await w.ledger.catchUp(), true);
  let asked = 0;
  assert.equal(await w.ledger.catchUp({ allow: () => (asked++, false) }), true); // fresh: the cap isn't even asked
  assert.equal(asked, 0);
});

test("a round every 5 minutes is one getLogs range, also with a timer up to 90 s late", async () => {
  const w = world();
  await w.start();
  for (const s of [300, 300, 390, 300]) {
    w.pass(s);
    await w.ledger.tick();
  }
  assert.equal(w.ranges.length, 4);
  for (const [from, to] of w.ranges) assert.ok(to - from + 1n <= 200n, `${from}-${to}`);
  assert.equal(w.ranges.at(-1)![1], w.head() - 3n); // three blocks behind the head, as before
  for (let i = 1; i < 4; i++) assert.equal(w.ranges[i]![0], w.ranges[i - 1]![1] + 1n); // no gap, no overlap
});

test("the rate is asked for the time of the transfer, not of the scan", async () => {
  const end = 100; // Pro until second 100 of this chain
  let ms = 0;
  const w = world({ rateOf: (_a, ago) => (ms / 1000 - ago < end ? 10 : undefined) });
  await w.start(); // 60 s have passed
  w.pass(20);
  w.pay(1_000_000n); // at 80 s: Pro
  w.pass(40);
  w.pay(1_000_000n); // at 120 s: base rate
  w.pass(200);
  ms = 320_000;
  await w.ledger.tick();
  assert.equal(await owed(w), 1_000n + 2_500n);
});

test("a record created while the head can't be read starts where the chain should be by now, not minutes back at the cursor", async () => {
  const w = world();
  await w.ledger.tick();
  w.pass(200);
  w.pay(9_000_000n); // before the relay knew the agent
  w.pass(20);
  w.down(true);
  await w.ledger.recordTopUp(AGENT, OWNER, 0n);
  assert.equal(w.store.get(AGENT)!.since, w.head());
  w.down(false);
  w.pass(20);
  await w.ledger.tick();
  assert.equal(await owed(w), 0n);
});

test("reading an unknown agent's debt while its first top-up is confirmed doesn't overwrite the record", async () => {
  const w = world();
  await w.ledger.tick();
  const release = w.hold();
  const read = w.ledger.owed(AGENT);
  await w.ledger.recordTopUp(AGENT, OWNER, 5n, `0x${"ab".repeat(32)}`, w.head());
  release();
  await read;
  assert.equal((await w.ledger.owed(AGENT)).paid, 5n);
});

test("a chain with a block every 0.2 s: the scan stays 6 s behind the head, not 3 blocks, and the start of a new record is not guessed minutes too early", async () => {
  const w = world({ block: 0.2 });
  await w.start();
  // Moved to a later block by a reorg one second deep: counted once
  w.pay(40_000_000n);
  w.pass(1);
  await w.ledger.tick();
  w.transfers[0]!.block = w.head();
  w.pass(60);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(AGENT)).spent, 40_000_000n);
  // Another agent's first top-up while the head can't be read: what it spent before isn't charged
  const other = address(0xa2);
  w.pass(290);
  w.transfers.push({ from: other, to: SELLER, value: 50_000_000n, block: w.head(), tx: `0x${"ee".repeat(32)}` });
  w.pass(5);
  w.down(true);
  await w.ledger.recordTopUp(other, OWNER, 0n);
  w.down(false);
  w.pass(20);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(other)).owed, 0n);
});

test("without being told otherwise the ledger takes 0.2 s per block", async () => {
  let head = 10_000n;
  const asked: bigint[] = [];
  const store = new MemoryUsageStore();
  const ledger = usageFeeLedger({ store, bps: 25, recipient: FEE_TO, logs: { latestBlock: async () => head, transfersFrom: async (_a, _f, to) => (asked.push(to), []) } });
  await ledger.recordTopUp(AGENT, OWNER, 0n);
  await ledger.tick();
  head += 100n;
  await ledger.tick();
  assert.deepEqual(asked, [head - 30n]);
});

test("blockPace: measured from the chain's last blocks; a chain that can't be read keeps the value it had", async () => {
  let down = false, step = 0.2;
  const pub = { getBlock: async (p?: { blockNumber: bigint }) => {
    if (down) throw new Error("RPC down");
    const number = p?.blockNumber ?? 50_000n;
    return { number, timestamp: BigInt(Math.floor(Number(number) * step)) };
  } };
  const pace = blockPace(pub as never, 2);
  assert.equal(pace.seconds(), 2); // not measured yet
  await pace.measure();
  assert.equal(pace.seconds(), 0.2);
  step = 1;
  down = true;
  await pace.measure();
  assert.equal(pace.seconds(), 0.2);
  down = false;
  await pace.measure();
  assert.equal(pace.seconds(), 1);
  pace.stop();
});
