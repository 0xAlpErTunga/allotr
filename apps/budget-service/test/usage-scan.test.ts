// When the relay scans the chain for the usage fee: rarely in the background, and up to date before a fee is quoted, a top-up, a
// refund and a change of plan rates. The real ledger and store on a fake chain that counts every RPC call.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import { USDC, chain as baseChain, randomNonce } from "@allotrxyz/shared";
import { usageFeeLedger, type AgentTransfer, type UsageLogs } from "@allotrxyz/spend-controller";
import { createBudgetService, type Eip3009Auth, type RelayChain } from "../src/service.ts";
import { FEE_READ_SCANS_PER_HOUR, type SpendChain } from "../src/spend.ts";
import { openUsageStore, planRates, readOnlyUnknown } from "../src/usage-store.ts";
import { USAGE_SCAN_SECONDS, startUsageScan } from "../src/usage-scan.ts";

const address = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const AGENT = address(0xa1), OWNER = address(0xb1), SELLER = address(0xc1), FEE_TO = address(0xd1), STRANGER = address(0xe1), RELAYER = address(0xf1);
const SIG = `0x${"11".repeat(65)}` as Hex;
const KEY = "k".repeat(43);
const START = 1_700_000_000;

function world(o: { proBps?: number; confirm?: () => boolean | "throw"; clock?: () => number } = {}) {
  let ms = START * 1000;
  const time = o.clock ?? (() => ms);
  const zero = time();
  let down = false;
  let txn = 0;
  const transfers: AgentTransfer[] = [];
  const calls = { head: 0, logs: 0 };
  const head = () => 1_000n + BigInt(Math.floor((time() - zero) / 2_000));
  const rpc = async <T>(f: () => T): Promise<T> => {
    if (down) throw new Error("RPC down");
    return f();
  };
  const logs: UsageLogs = {
    latestBlock: () => (calls.head++, rpc(head)),
    transfersFrom: (agents, from, to) => (calls.logs++, rpc(() => transfers.filter((t) => agents.some((a) => a === t.from) && t.block >= from && t.block <= to))),
    topUpFees: () => (calls.logs++, rpc(() => [])),
    senderOf: async () => RELAYER, // only asked for transfers to the fee recipient, and only the relay sends those here
  };
  const store = openUsageStore(":memory:");
  const rates = planRates({ store, proBps: o.proBps ?? 25, now: () => Math.floor(time() / 1000) });
  const usage = readOnlyUnknown(usageFeeLedger({ store, logs, bps: 25, recipient: FEE_TO, relayers: [RELAYER], now: time, blockSeconds: 2, rateOf: (a, ago) => rates.rateOf(a, ago) }), store);
  let balance = 5_000_000n;
  const transfer = (to: Address, value: bigint) => {
    const tx = `0x${(++txn).toString(16).padStart(64, "0")}` as Hex;
    transfers.push({ from: AGENT, to, value, block: head(), tx });
    balance -= value;
    return tx;
  };
  const sent: string[] = [];
  const spend = {
    readGrant: async () => ({ owner: OWNER, agent: AGENT, token: USDC.address, revoked: false }),
    usdcBalance: async () => balance,
    verifySignature: async () => true,
    simulate: async () => ({ ok: true }),
    send: async () => (sent.push("topup"), `0x${"cc".repeat(32)}` as Hex),
  } as unknown as SpendChain;
  const chain = {
    simulateRefund: async () => ({ ok: true }),
    sendRefund: async (a: Eip3009Auth) => (sent.push(getAddress(a.to) === FEE_TO ? "fee" : "refund"), transfer(getAddress(a.to), a.value)),
    confirmTransfer: async () => {
      const r = o.confirm?.() ?? true;
      if (r === "throw") throw new Error("receipt timeout");
      return r;
    },
  } as unknown as RelayChain;
  const log: string[] = [];
  const app = createBudgetService({
    relayer: RELAYER, chain, maxTopUp: 10_000_000n, maxPerHour: 30, chainId: baseChain.id, usdc: USDC.address, now: () => Math.floor(time() / 1000), log: (m) => log.push(m),
    spend: { chain: spend, controller: address(2), fee: { min: 0n, bps: 25, grant: 10_000n, recipient: FEE_TO }, usage },
    plans: { rates, key: KEY },
  });
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const soon = () => String(Math.floor(time() / 1000) + 600);
  const auth = (to: Address, value: bigint) => ({ authorization: { from: AGENT, to, value: String(value), validAfter: "0", validBefore: soon(), nonce: randomNonce() }, signature: SIG });
  return {
    usage, store, rates, calls, sent, log,
    pass: (seconds: number) => (ms += seconds * 1000),
    down: (v: boolean) => (down = v),
    pay: (value: bigint) => transfer(SELLER, value),
    quote: async (agent: Address = AGENT) => {
      const r = await app.request(`/spend/fee?agent=${agent}`);
      return { status: r.status, body: (await r.json()) as { owed: string; bps: number } };
    },
    topUp: (fee = 0n) => send("POST", "/spend/topup", { grantId: "1", amount: "1000000", fee: String(fee), feeRecipient: fee ? FEE_TO : zeroAddress, nonce: randomNonce(), deadline: soon(), signature: SIG }),
    refund: (value: bigint, fee = 0n) => send("POST", "/spend/refund", { grantId: "1", ...auth(OWNER, value), ...(fee ? { fee: auth(FEE_TO, fee) } : {}) }),
    plans: (at: number, agents: { agent: Address; until: number }[]) => send("PUT", "/internal/plan-rates", { at, agents }, { authorization: `Bearer ${KEY}` }),
    /** The agent is followed; the last scan was a minute ago. */
    start: async () => {
      await usage.tick();
      await usage.recordTopUp(AGENT, OWNER, 0n);
      ms += 60_000;
      await usage.tick();
      ms += 60_000;
      calls.head = calls.logs = 0;
    },
  };
}
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

// ── in the background ─────────────────────────────────────────────────────

/** RPC units (Alchemy: eth_blockNumber 10, eth_getLogs 60) of an hour in which nothing happens. */
async function idleHour(t: TestContext, seconds: number) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START * 1000 });
  const w = world({ clock: Date.now });
  await w.usage.tick();
  await w.usage.recordTopUp(AGENT, OWNER, 0n);
  t.mock.timers.tick(seconds * 1000);
  w.calls.head = w.calls.logs = 0;
  const scan = startUsageScan({ usage: w.usage, seconds });
  await flush();
  for (let s = 0; s < 3600 - 1; s++) {
    t.mock.timers.tick(1000);
    await flush();
  }
  scan.stop();
  t.mock.timers.reset();
  return { ...w.calls, units: w.calls.head * 10 + w.calls.logs * 60 };
}

test("an idle hour: 31,200 RPC units with a scan every 15 s, 1,560 with the default of 5 minutes", async (t) => {
  assert.equal(USAGE_SCAN_SECONDS, 300);
  assert.deepEqual(await idleHour(t, 15), { head: 240, logs: 480, units: 31_200 });
  assert.deepEqual(await idleHour(t, USAGE_SCAN_SECONDS), { head: 12, logs: 24, units: 1_560 });
});

test("a scan made for a top-up postpones the background one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START * 1000 });
  const w = world({ clock: Date.now });
  const scan = startUsageScan({ usage: w.usage, seconds: 300 });
  await flush();
  assert.equal(w.calls.head, 1);
  t.mock.timers.tick(200_000);
  await w.usage.catchUp();
  assert.equal(w.calls.head, 2);
  t.mock.timers.tick(299_000); // the first timer has passed by now
  await flush();
  assert.equal(w.calls.head, 2);
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(w.calls.head, 3);
  scan.stop();
});

test("an outage: retried after 15, 30, 60… s, logged once, and its end once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START * 1000 });
  const w = world({ clock: Date.now });
  const lines: string[] = [];
  w.down(true);
  const scan = startUsageScan({ usage: w.usage, seconds: 300, log: (m) => lines.push(m), error: (m) => lines.push(m) });
  await flush();
  const at: number[] = [];
  let n = w.calls.head;
  for (let s = 1; s <= 700; s++) {
    t.mock.timers.tick(1000);
    await flush();
    if (w.calls.head > n) (n = w.calls.head), at.push(s);
  }
  assert.deepEqual(at, [15, 45, 105, 225, 465]); // then every 300 s
  w.down(false);
  t.mock.timers.tick(65_000);
  await flush();
  assert.deepEqual(lines, ["usage scan failed (retrying): RPC down", "usage scan recovered"]);
  scan.stop();
});

test("a gap one round can't close goes on after 15 s; a bad interval is refused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START * 1000 });
  let rounds = 0;
  const scan = startUsageScan({ usage: { tick: async () => ++rounds, scanAge: () => (rounds < 3 ? undefined : 0) }, seconds: 300 });
  await flush();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(15_000);
    await flush();
  }
  assert.equal(rounds, 3);
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(rounds, 3);
  scan.stop();
  for (const seconds of [NaN, 0, -5, Infinity]) assert.throws(() => startUsageScan({ usage: { tick: async () => 0, scanAge: () => 0 }, seconds }), /BUDGET_USAGE_SCAN_SECONDS/);
});

// ── before a quote, a top-up and a refund ─────────────────────────────────

test("GET /spend/fee: the quote includes spending since the last scan; ten reads at once are one scan", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  const quotes = await Promise.all(Array.from({ length: 10 }, () => w.quote()));
  assert.deepEqual(quotes.map((q) => q.body.owed), Array(10).fill("2500"));
  assert.deepEqual(w.calls, { head: 1, logs: 2 });
});

test("GET /spend/fee: an address the relay doesn't know never makes it scan", async () => {
  const w = world();
  await w.start();
  assert.equal((await w.quote(STRANGER)).body.owed, "0");
  assert.deepEqual(w.calls, { head: 0, logs: 0 });
});

test("GET /spend/fee: at most so many scans an hour for reads; past that the stored ledger answers, and a top-up still scans", async () => {
  const w = world();
  await w.start();
  for (let i = 0; i < FEE_READ_SCANS_PER_HOUR + 30; i++) {
    assert.equal((await w.quote()).status, 200);
    w.pass(11);
  }
  assert.equal(w.calls.head, FEE_READ_SCANS_PER_HOUR);
  w.pay(1_000_000n);
  w.pass(30);
  assert.equal((await w.quote()).body.owed, "0");
  const r = await w.topUp();
  assert.equal(r.status, 402);
  assert.equal(((await r.json()) as { owed: string }).owed, "2500");
  assert.equal((await w.quote()).body.owed, "2500"); // the client reads again: the top-up's scan is there for it
});

test("top-up: spending since the last scan is charged; the quote and the top-up share one scan", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  assert.equal((await w.topUp()).status, 402);
  const owed = BigInt((await w.quote()).body.owed);
  assert.equal((await w.topUp(owed)).status, 200);
  assert.equal(w.calls.head, 1);
  assert.equal((await w.quote()).body.owed, "0");
});

test("refund: a payment made after the last scan is charged before everything goes back; only the last few blocks wait", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(10); // more than the scan's distance to the head (3 blocks = 6 s)
  w.pay(400_000n); // just now: found by the next scan, as it always was
  assert.equal((await w.refund(3_600_000n)).status, 402); // the whole balance without the fee
  assert.equal((await w.refund(3_597_500n, 2_500n)).status, 200);
  assert.deepEqual(w.sent, ["fee", "refund"]);
  w.pass(60);
  assert.equal((await w.quote()).body.owed, "1000"); // the late one isn't lost
});

test("a failed scan: the ledger as it is decides, and neither a top-up nor a refund is blocked", async () => {
  const w = world();
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  await w.usage.tick(); // 2500 owed
  w.pay(1_000_000n);
  w.pass(60);
  w.down(true);
  assert.equal((await w.quote()).body.owed, "2500");
  assert.equal((await w.topUp()).status, 402); // the known debt is still asked for
  assert.equal((await w.topUp(2_500n)).status, 200);
  assert.equal((await w.refund(3_000_000n)).status, 200);
  w.down(false);
  w.pass(60);
  assert.equal((await w.quote()).body.owed, "2500"); // the second payment, once
});

test("a fee whose receipt couldn't be read isn't asked for again while the chain can't be scanned, nor after the scan finds it", async () => {
  let confirm: boolean | "throw" = "throw";
  const w = world({ confirm: () => confirm });
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  await w.usage.tick();
  assert.equal((await w.refund(1_000_000n, 2_500n)).status, 202); // the fee went out, its receipt didn't come
  assert.deepEqual(w.sent, ["fee"]);
  confirm = true;
  w.pass(60);
  w.down(true);
  assert.equal((await w.quote()).status, 503); // the client takes this as "nothing to pay"
  assert.equal((await w.refund(1_000_000n)).status, 200);
  assert.deepEqual(w.sent, ["fee", "refund"]);
  w.down(false);
  w.pass(60);
  assert.equal((await w.quote()).body.owed, "0"); // found on-chain
});

// ── a change of plan rates ────────────────────────────────────────────────

test("plan rates: spending before the change keeps its old rate, spending after gets the new one", async () => {
  const w = world({ proBps: 10 });
  await w.start();
  w.pay(1_000_000n); // base rate
  w.pass(60);
  assert.equal((await w.plans(1, [{ agent: AGENT, until: START + 100_000 }])).status, 200);
  assert.equal(w.calls.head, 1);
  w.pass(30);
  w.pay(1_000_000n); // Pro
  w.pass(60);
  await w.plans(2, []); // left the plan
  w.pass(30);
  w.pay(1_000_000n); // base rate again
  w.pass(60);
  assert.equal((await w.quote()).body.owed, String(2_500 + 1_000 + 2_500));
});

test("plan rates: a list that changes nobody's rate scans nothing (it comes every minute)", async () => {
  const w = world({ proBps: 10 });
  await w.start();
  await w.plans(1, [{ agent: AGENT, until: START + 7_200 }]);
  w.calls.head = 0;
  for (let i = 2; i < 30; i++) {
    w.pass(60);
    await w.plans(i, [{ agent: AGENT, until: START + 7_200 + i * 60 }, { agent: STRANGER, until: START + 7_200 }]);
  }
  await w.plans(30, [{ agent: AGENT, until: START + 7_200 }]); // STRANGER gone: not followed, nothing to charge
  assert.equal(w.calls.head, 0);

  const same = world(); // Pro pays the base rate (today's tariff): no list can change a price
  await same.start();
  await same.plans(1, [{ agent: AGENT, until: START + 7_200 }]);
  await same.plans(2, []);
  assert.equal(same.calls.head, 0);
});

test("plan rates: when the scan fails the change waits for the next push, for the agents it concerns only", async () => {
  const w = world({ proBps: 10 });
  await w.start();
  w.pay(1_000_000n);
  w.pass(60);
  w.down(true);
  const list = [{ agent: AGENT, until: START + 100_000 }, { agent: STRANGER, until: START + 100_000 }];
  assert.equal((await w.plans(1, list)).status, 200);
  assert.equal(w.rates.rateOf(AGENT), undefined);
  assert.equal(w.rates.rateOf(STRANGER), 10);
  w.down(false);
  w.pass(60);
  await w.plans(2, list);
  assert.equal(w.rates.rateOf(AGENT), 10);
  assert.equal((await w.quote()).body.owed, "2500");
});

test("plan rates: a plan that ran out between two scans still covers what was spent before its end", async () => {
  const w = world({ proBps: 10 });
  await w.start();
  const until = START + 200;
  await w.plans(1, [{ agent: AGENT, until }]);
  w.pass(40);
  w.pay(1_000_000n); // at 160 s: Pro
  w.pass(100);
  w.pay(1_000_000n); // at 260 s: over
  w.pass(60);
  assert.equal((await w.quote()).body.owed, String(1_000 + 2_500));
});
