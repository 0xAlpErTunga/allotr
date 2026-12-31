// Funding from several grants: grant index, wallet order, top-up split across grants, FIFO lots and refunds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { openMcpDatabase } from "../src/sqlite.ts";
import { LotCredit } from "../src/credit.ts";
import { GrantFunding, GrantIndexer, bindSpendController, bufferCap, dailyLimitOf, type FundingGrant, type GrantReader } from "../src/funding.ts";
import { MemoryKv } from "../src/store.ts";

const A = "0x00000000000000000000000000000000000000aA" as Address; // the user's 1st wallet
const B = "0x00000000000000000000000000000000000000bB" as Address; // 2nd wallet
const X = "0x00000000000000000000000000000000000000cC" as Address; // someone else
const ORCH = "0x0000000000000000000000000000000000000001" as Address;
const FEE_TO = "0x00000000000000000000000000000000000000Fe" as Address;
const OTHER_ORCH = "0x0000000000000000000000000000000000000002" as Address;

type ChainGrant = { owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean };

function fakeReader(grants: ChainGrant[]) {
  const calls: bigint[][] = [];
  const reader: GrantReader = {
    count: async () => BigInt(grants.length),
    grants: async (ids) => (calls.push(ids), ids.map((id) => grants[Number(id) - 1])),
  };
  return { reader, calls };
}

test("grant index: only new grants are read; those for this orchestrator and the linked wallets, in wallet order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-fund-"));
  try {
    const db = openMcpDatabase(join(dir, "mcp.db"));
    const g = (owner: Address, agent = ORCH, over: Partial<ChainGrant> = {}): ChainGrant => ({ owner, agent, parent: 0n, expiry: 2_000_000_000, revoked: false, ...over });
    const chain = [g(B), g(A), g(X), g(A, OTHER_ORCH), g(A, ORCH, { revoked: true }), g(B, ORCH, { expiry: 1 })];
    const { reader, calls } = fakeReader(chain);
    const idx = new GrantIndexer({ reader, store: db.grants, batch: 4 });
    assert.equal(await idx.sync(), 6);
    assert.deepEqual(calls.map((c) => c.length), [4, 2]); // in batches
    assert.equal(await idx.sync(), 0); // no new grant: not read again
    chain.push(g(A));
    assert.equal(await idx.sync(), 1);
    assert.deepEqual(calls[calls.length - 1], [7n]);

    const ids = (owners: Address[]) => idx.grantsFor(ORCH, owners, 1_800_000_000).map((x) => x.id);
    assert.deepEqual(ids([A, B]), [2n, 7n, 1n]); // A first (no revoked #5), then B (no expired #6); no X's #3
    assert.deepEqual(ids([B, A]), [1n, 2n, 7n]); // the user changed the order
    assert.deepEqual(ids([]), []);

    // Revoked later: sync doesn't see it since there's no new grant, refresh does (only the ones that look live are read).
    chain[1] = { ...chain[1]!, revoked: true };
    assert.equal(await idx.sync(), 0);
    assert.deepEqual(ids([A, B]), [2n, 7n, 1n]);
    const before = calls.length;
    assert.equal(await idx.refresh(ORCH, 1_800_000_000), 1);
    assert.deepEqual(calls.slice(before).flat(), [1n, 2n, 3n, 7n]); // this agent's live grants; revoked #5, expired #6 and another agent's #4 aren't read
    assert.deepEqual(ids([A, B]), [7n, 1n]);
    assert.equal(await idx.refresh(ORCH, 1_800_000_000), 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fundingWorld(avail: Record<string, bigint>, fail: Set<string> = new Set(), owedFee?: bigint, surcharge?: bigint) {
  const paidUsage: bigint[] = [];
  const kv = new MemoryKv();
  const credit = new LotCredit(kv);
  const log: string[] = [];
  const grants: FundingGrant[] = [{ id: 1n, owner: A }, { id: 2n, owner: B }, { id: 3n, owner: A }];
  const funding = new GrantFunding({
    grants: async () => grants,
    credit,
    ops: {
      available: async (id) => avail[String(id)] ?? 0n,
      topUp: async (gr, amount) => {
        if (fail.has(`top:${gr.id}`)) throw new Error("the owner's balance isn't enough");
        log.push(`top #${gr.id} ${amount}`);
        avail[String(gr.id)] -= amount;
        return { txHash: `0xt${gr.id}` };
      },
      refund: async (gr, amount, fee) => {
        if (fail.has(`ref:${gr.id}`)) throw new Error("relay down");
        log.push(`refund #${gr.id} → ${gr.owner} ${amount}${fee ? ` + fee ${fee.amount}` : ""}`);
        return { txHash: `0xr${gr.id}` };
      },
      ...(owedFee !== undefined ? { refundFee: async () => ({ fee: owedFee, recipient: FEE_TO, ...(surcharge !== undefined && { surcharge }) }) } : {}),
      feePaid: (f: bigint) => void paidUsage.push(f),
    },
  });
  return { funding, credit, log, kv, paidUsage };
}

test("top-up: split across grants in order, a failing grant is skipped, a partial amount is returned, lots are kept with their source", async () => {
  const w = fundingWorld({ "1": 30n, "2": 50n, "3": 100n }, new Set(["top:2"]));
  assert.equal(await w.funding.available(), 180n);
  const r = await w.funding.topUp(100n);
  assert.deepEqual(w.log, ["top #1 30", "top #3 70"]); // #2 failed, completed from #3
  assert.equal(r.amount, 100n);
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 30n], ["spend:3", 70n]]);

  const w2 = fundingWorld({ "1": 10n }, new Set());
  assert.equal((await w2.funding.topUp(50n)).amount, 10n); // the remaining wasn't enough: partial
  const w3 = fundingWorld({ "1": 10n }, new Set(["top:1"]));
  await assert.rejects(w3.funding.topUp(5n), /couldn't top up from any grant/);
  await assert.rejects(fundingWorld({}).funding.topUp(5n), /no grant to top up from/);
});

test("paid top-up: amount + fee ≤ remaining for each grant; the fee isn't added to the lot, the total fee is returned", async () => {
  // Fee: 10% of the amount (rounded up), at least 3. The on-chain remaining covers the fee too.
  const feeOf = (x: bigint) => { const p = (x + 9n) / 10n; return p > 3n ? p : 3n; };
  const net = async (gross: bigint) => {
    let x = gross;
    while (x > 0n && x + feeOf(x) > gross) x--;
    return x;
  };
  const kv = new MemoryKv();
  const credit = new LotCredit(kv);
  const avail: Record<string, bigint> = { "1": 25n, "2": 1000n };
  const charged: string[] = [];
  const funding = new GrantFunding({
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: B }],
    credit,
    ops: {
      available: async (id) => avail[String(id)],
      net,
      topUp: async (gr, amount) => {
        const fee = feeOf(amount);
        assert.ok(amount + fee <= avail[String(gr.id)], "grant remaining exceeded");
        avail[String(gr.id)] -= amount + fee;
        charged.push(`#${gr.id} ${amount}+${fee}`);
        return { txHash: `0xt${gr.id}`, fee };
      },
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.equal(await funding.available(), (await net(25n)) + (await net(1000n)));
  const r = await funding.topUp(100n);
  assert.deepEqual(charged, ["#1 22+3", "#2 78+8"]); // #1's 25 exactly: 22 + a fee of at least 3
  assert.equal(r.amount, 100n);
  assert.equal(r.fee, 11n);
  assert.deepEqual(credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 22n], ["spend:2", 78n]]); // only what reached the agent
});

test("lots: payments come off the oldest; refunds FIFO, each part to its own owner; partial refund on error", async () => {
  const w = fundingWorld({ "1": 100n, "2": 100n, "3": 100n }, new Set());
  w.credit.addLot("spend:1", A, 40n);
  w.credit.addLot("spend:1", A, 10n); // same grant: merged
  w.credit.addLot("spend:2", B, 30n);
  w.credit.addLot("spend:3", A, 20n);
  assert.equal(w.credit.lots().length, 3);
  w.credit.sub(45n); // payment: 45 from #1
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 5n], ["spend:2", 30n], ["spend:3", 20n]]);

  const r = await w.funding.refund(50n);
  assert.deepEqual(w.log, [`refund #1 → ${A.toLowerCase()} 5`, `refund #2 → ${B.toLowerCase()} 30`, `refund #3 → ${A.toLowerCase()} 15`]);
  assert.equal(r.amount, 50n);
  w.credit.sub(r.amount); // the caller subtracts: same FIFO
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:3", 5n]]);

  const f = fundingWorld({}, new Set(["ref:2"]));
  f.credit.addLot("spend:1", A, 5n);
  f.credit.addLot("spend:2", B, 5n);
  f.credit.addLot("spend:3", A, 5n);
  const p = await f.funding.refund(15n);
  assert.equal(p.amount, 5n); // stopped at #2; #3 waits for the next refund (so FIFO isn't broken)
  f.credit.sub(p.amount);
  assert.deepEqual(f.credit.lots().map((l) => l.grant), ["spend:2", "spend:3"]);
});

test("refund: the whole accumulated usage fee goes with the FIRST refund call, independent of lot size", async () => {
  const w = fundingWorld({}, new Set(), 7n);
  w.credit.addLot("spend:1", A, 5n);
  w.credit.addLot("spend:2", B, 30n);
  const r = await w.funding.refund(35n);
  // In FIFO terms the fee eats #1's 5 and 2 of #2; the single call carries the whole fee (a small first lot can't 402 forever)
  assert.deepEqual(w.log, [`refund #2 → ${B.toLowerCase()} 28 + fee 7`]);
  assert.deepEqual([r.amount, r.fee], [28n, 7n]);
  w.credit.sub(r.amount + r.fee);
  assert.equal(w.credit.get(), 0n);

  // Debt ≥ everything refundable: a fee-only call (refund 0)
  const all = fundingWorld({}, new Set(), 50n);
  all.credit.addLot("spend:1", A, 5n);
  all.credit.addLot("spend:2", B, 10n);
  const ra = await all.funding.refund(15n);
  assert.deepEqual(all.log, [`refund #2 → ${B.toLowerCase()} 0 + fee 15`]);
  assert.deepEqual([ra.amount, ra.fee], [0n, 15n]);

  // Several lots after the fee: only the first call carries it
  const m = fundingWorld({}, new Set(), 3n);
  m.credit.addLot("spend:1", A, 10n);
  m.credit.addLot("spend:2", B, 10n);
  await m.funding.refund(20n);
  assert.deepEqual(m.log, [`refund #1 → ${A.toLowerCase()} 7 + fee 3`, `refund #2 → ${B.toLowerCase()} 10`]);

  const z = fundingWorld({}, new Set(), 0n); // no debt: as before
  z.credit.addLot("spend:1", A, 10n);
  assert.deepEqual((await z.funding.refund(10n)).fee, 0n);
  assert.deepEqual(z.log, [`refund #1 → ${A.toLowerCase()} 10`]);
});

test("refund: on a 402 with `owed` the plan is rebuilt once with the relay's figure (never above a fresh capped read); a second 402 fails", async () => {
  const kv = new MemoryKv();
  const credit = new LotCredit(kv);
  credit.addLot("spend:1", A, 20n);
  const calls: string[] = [];
  let relayOwed = 5n;
  let reads = 0;
  let freshCap = 100n; // what a fresh read of the debt returns (the fee source has checked it against the client's cap)
  const paid: bigint[] = [];
  const mk = (rejectAlways: boolean) => new GrantFunding({
    grants: async () => [],
    credit,
    ops: {
      available: async () => 0n,
      topUp: async () => ({ txHash: "0x" }),
      refundFee: async () => ({ fee: reads++ === 0 ? 2n : freshCap, recipient: FEE_TO }), // the first read is stale: a payment settled since
      feePaid: (f) => void paid.push(f),
      refund: async (_g, amount, fee) => {
        calls.push(`${amount}+${fee?.amount ?? 0n}`);
        if (rejectAlways || (fee?.amount ?? 0n) < relayOwed) throw Object.assign(new Error("relay 402"), { owed: relayOwed });
        return { txHash: "0xr" };
      },
    },
  });
  const r = await mk(false).refund(20n);
  assert.deepEqual(calls, ["18+2", "15+5"]);
  assert.deepEqual([r.amount, r.fee], [15n, 5n]);
  assert.deepEqual(paid, [5n]); // only the confirmed fee is reported to the fee source
  // The relay's 402 body asks for more than a fresh, cap-checked read allows: the smaller figure is used (and fails again).
  calls.length = 0;
  reads = 0;
  freshCap = 3n;
  relayOwed = 9n;
  await assert.rejects(mk(false).refund(20n), /refund failed/);
  assert.deepEqual(calls, ["18+2", "17+3"]);
  calls.length = 0;
  reads = 0;
  freshCap = 100n;
  relayOwed = 6n;
  await assert.rejects(mk(true).refund(20n), /refund failed/);
  assert.equal(calls.length, 2); // retried once only
});

test("an old single-grant credit record turns into a lot on first startup", () => {
  const kv = new MemoryKv();
  kv.set("credit", "spend:4", "777");
  const c = new LotCredit(kv, "lots", { key: "spend:4", owner: A });
  assert.deepEqual(c.lots(), [{ grant: "spend:4", owner: A.toLowerCase(), amount: 777n }]);
  assert.equal(kv.get("credit", "spend:4"), undefined);
  assert.equal(new LotCredit(kv, "lots", { key: "spend:4", owner: A }).get(), 777n); // doesn't migrate again
});

test("the database is bound to a single SpendController address; it won't open if the address changes", () => {
  const kv = new MemoryKv();
  const a = "0x00000000000000000000000000000000000000Aa" as Address;
  const b = "0x00000000000000000000000000000000000000Bb" as Address;
  bindSpendController(kv, a); // first startup: saved
  bindSpendController(kv, a.toLowerCase() as Address); // same address (case doesn't matter)
  assert.throws(() => bindSpendController(kv, b), /another SpendController/);
});

test("daily limit: a periodic limit is converted to a day; otherwise the total limit; 0 if neither", () => {
  const u6 = (s: string) => BigInt(Math.round(Number(s) * 1e6));
  assert.equal(dailyLimitOf({ periodLimit: u6("0.5"), period: 86_400, totalLimit: 0n }), u6("0.5"));
  assert.equal(dailyLimitOf({ periodLimit: u6("1"), period: 3_600, totalLimit: 0n }), u6("24")); // saatte 1
  assert.equal(dailyLimitOf({ periodLimit: u6("7"), period: 7 * 86_400, totalLimit: 0n }), u6("1")); // haftada 7
  assert.equal(dailyLimitOf({ periodLimit: 0n, period: 0, totalLimit: u6("3") }), u6("3"));
  assert.equal(dailyLimitOf({ periodLimit: 0n, period: 0, totalLimit: 0n }), 0n);
});

test("buffer cap: 25% of the daily limit, at least 0.50, at most 10", () => {
  const r = { ratioPct: 25, min: 500_000n, max: 10_000_000n };
  assert.equal(bufferCap(0n, r), 500_000n); // no grant / small grant → floor
  assert.equal(bufferCap(1_000_000n, r), 500_000n); // 1 per day → 25% = 0.25 < 0.50
  assert.equal(bufferCap(8_000_000n, r), 2_000_000n); // 8 per day → 2
  assert.equal(bufferCap(100_000_000n, r), 10_000_000n); // 100 per day → absolute cap 10
});

test("funding: the daily limits of usable grants are summed, an unreadable grant counts as 0", async () => {
  const gf = new GrantFunding({
    credit: new LotCredit(new MemoryKv()),
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: A }, { id: 3n, owner: A }],
    ops: {
      available: async () => 0n,
      dailyLimit: async (id) => (id === 3n ? Promise.reject(new Error("rpc")) : id * 1_000_000n),
      topUp: async () => ({ txHash: "0x" }),
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.equal(await gf.dailyLimit(), 3_000_000n);
});

test("refund minimum: the surcharge rides on the first call's fee but only the usage part is reported as a paid usage fee", async () => {
  const w = fundingWorld({}, new Set(), 10n, 7n); // fee 10 = 3 usage + 7 refund minimum
  w.credit.addLot("spend:1", A, 50n);
  const r = await w.funding.refund(50n);
  assert.deepEqual(w.log, [`refund #1 → ${A.toLowerCase()} 40 + fee 10`]);
  assert.deepEqual([r.amount, r.fee], [40n, 10n]);
  assert.deepEqual(w.paidUsage, [3n]);
});

// ── Owner's wallet, the one-time fee, relay calls with an unknown outcome ──────────

test("top-up is clipped to what the owner's wallet can pay; grants of one wallet share it; an unreadable wallet isn't clipped", async () => {
  const avail: Record<string, bigint> = { "1": 30n, "2": 50n, "3": 100n };
  const sent: string[] = [];
  const funding = new GrantFunding({
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: B }, { id: 3n, owner: A }],
    credit: new LotCredit(new MemoryKv()),
    ops: {
      available: async (id) => avail[String(id)]!,
      ownerFunds: async (o) => {
        if (o.toLowerCase() === B.toLowerCase()) throw new Error("RPC down");
        return 40n; // A: balance/allowance below its grants' 130
      },
      topUp: async (g, amount) => (sent.push(`#${g.id} ${amount}`), { txHash: `0xt${g.id}` }),
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.deepEqual((await funding.plan()).map((p) => p.available), [30n, 50n, 10n]); // #3 gets what #1 left of A's 40
  assert.equal(await funding.available(), 90n);
  assert.equal((await funding.topUp(1000n)).amount, 90n); // the owner has less than asked: what there is, not a failure
  assert.deepEqual(sent, ["#1 30", "#2 50", "#3 10"]);
});

test("usage debt (a flat fee) is deducted once, from the first grant that gives, not from every grant", async () => {
  const sent: string[] = [];
  const fail = new Set<string>();
  const funding = new GrantFunding({
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: B }, { id: 3n, owner: A }],
    credit: new LotCredit(new MemoryKv()),
    ops: {
      available: async (id) => ({ "1": 3n, "2": 50n, "3": 100n })[String(id)]!,
      net: async () => assert.fail("net isn't used with a flat fee"),
      flatFee: async () => 5n,
      topUp: async (g, amount) => {
        if (fail.has(String(g.id))) throw new Error("revoked");
        return sent.push(`#${g.id} ${amount}`), { txHash: `0xt${g.id}`, fee: sent.length === 1 ? 5n : 0n };
      },
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.deepEqual((await funding.plan()).map((p) => p.available), [0n, 45n, 100n]); // #1 can't cover the debt; #2 pays it; #3 whole
  assert.deepEqual(await funding.topUp(140n).then((r) => [r.amount, r.fee]), [140n, 5n]);
  assert.deepEqual(sent, ["#2 45", "#3 95"]);
  sent.length = 0;
  fail.add("2"); // the grant planned to pay the debt is rejected: the next one pays it (its amount leaves room for the fee)
  assert.equal((await funding.topUp(140n)).amount, 95n);
  assert.deepEqual(sent, ["#3 95"]);
});

class Unknown extends Error {
  txHash?: string;
  details?: unknown;
  constructor(txHash?: string, details?: unknown) {
    super("the relay sent the transaction but couldn't confirm it");
    this.name = "RelayOutcomeUnknown";
    if (txHash) this.txHash = txHash;
    if (details) this.details = details;
  }
}
const NONCE = `0x${"11".repeat(32)}`;
const NONCE2 = `0x${"22".repeat(32)}`;
const HASH = `0x${"ab".repeat(32)}`;

function unknownWorld(o: { top?: () => Promise<{ txHash: string }>; refund?: () => Promise<{ txHash: string }>; owedFee?: bigint; kv?: MemoryKv; knownTxs?: (since: number) => string[] } = {}) {
  const kv = o.kv ?? new MemoryKv();
  const credit = new LotCredit(kv);
  const log: string[] = [];
  const resolved: unknown[] = [];
  const answers = new Map<string, boolean | null>(); // "<kind-ish: to address>:<amount>" → what the chain says
  const checks: string[] = [];
  const asked: Parameters<NonNullable<ConstructorParameters<typeof GrantFunding>[0]["ops"]["confirm"]>>[0][] = [];
  const paidFees: bigint[] = [];
  const sent: string[] = [];
  const clock = { now: 1_800_000_000 };
  const funding = new GrantFunding({
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: B }],
    credit, kv, agent: ORCH, now: () => clock.now, wait: async () => {}, confirmWaitMs: 4000,
    log: (l) => void log.push(l),
    onResolved: (r) => void resolved.push(r),
    ...(o.knownTxs ? { knownTxs: o.knownTxs } : {}),
    ops: {
      available: async () => 100n,
      feePaid: (f) => void paidFees.push(f),
      topUp: async (g, amount) => {
        sent.push(`top #${g.id} ${amount}`);
        assert.ok(funding.openOps().some((op) => op.kind === "topup" && op.grant === `spend:${g.id}` && op.amount === amount), "the expected transfer is written down before the relay is called");
        return o.top ? o.top() : { txHash: "0xok" };
      },
      refund: async (g, amount, fee) => (sent.push(`refund #${g.id} ${amount}${fee ? ` + fee ${fee.amount}` : ""}`), o.refund ? o.refund() : { txHash: "0xok" }),
      ...(o.owedFee !== undefined ? { refundFee: async () => ({ fee: o.owedFee!, recipient: FEE_TO }) } : {}),
      confirm: async (t) => {
        asked.push(t);
        checks.push(`${t.from}→${t.to} ${t.amount}${t.txHash ? " by hash" : ""}`);
        return answers.get(`${t.to}:${t.amount}`) ?? null;
      },
    },
  });
  return { funding, credit, log, resolved, answers, checks, asked, paidFees, sent, clock, kv };
}

test("top-up with an unknown outcome: confirmed on-chain → a lot as usual; nothing is left open", async () => {
  const w = unknownWorld({ top: async () => { throw new Unknown(HASH); } });
  w.answers.set(`${ORCH}:60`, true);
  const r = await w.funding.topUp(60n);
  assert.deepEqual([r.amount, r.txHash], [60n, HASH]);
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 60n]]);
  assert.deepEqual(w.sent, ["top #1 60"]);
  assert.equal(w.funding.openOps().length, 0);
  assert.match(w.checks[0]!, / 60 by hash$/);
});

test("top-up with an unknown outcome: not treated as failed, the next grant isn't used; it stays open, later top-ups from that wallet wait, and the chain decides", async () => {
  let unknown = true;
  const w = unknownWorld({ top: async () => { if (unknown) throw new Unknown(); return { txHash: "0xok" }; } });
  await assert.rejects(w.funding.topUp(60n), /isn't confirmed yet/);
  assert.deepEqual(w.sent, ["top #1 60"]); // grant #2 untouched: the money from #1 may still arrive
  assert.equal(w.credit.get(), 0n);
  assert.deepEqual(w.funding.openOps().map((op) => [op.kind, op.grant, op.amount, op.from, op.to]), [["topup", "spend:1", 60n, A, ORCH]]);
  assert.ok(w.log.some((l) => l.startsWith("!!!")));

  // Still unknown: wallet A waits, wallet B's grant is used
  unknown = false;
  assert.equal((await w.funding.topUp(30n)).amount, 30n);
  assert.deepEqual(w.sent.slice(1), ["top #2 30"]);

  // The chain shows the transfer: the lot is written, the history hears about it
  w.answers.set(`${ORCH}:60`, true);
  assert.match((await w.funding.resolveOpen()).join("\n"), /confirmed on-chain/);
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.owner, l.amount]), [["spend:2", B.toLowerCase(), 30n], ["spend:1", A.toLowerCase(), 60n]]);
  assert.deepEqual(w.resolved, [{ kind: "topup", grant: "spend:1", amount: 60n, fee: 0n }]);
  assert.equal(w.funding.openOps().length, 0);
  assert.deepEqual(await w.funding.resolveOpen(), []);

  // One that never happened (the signature expired unused) is dropped without a lot, and the wallet is used again
  unknown = true;
  await assert.rejects(w.funding.topUp(10n), /isn't confirmed yet/);
  w.answers.set(`${ORCH}:10`, false);
  unknown = false;
  assert.equal((await w.funding.topUp(10n)).amount, 10n); // resolves the open one first, then tops up from #1 again
  assert.equal(w.credit.get(), 100n);
});

test("top-up: a server that stops mid-call leaves the expected transfer on record; the next process settles it", async () => {
  const w = unknownWorld({ top: () => new Promise(() => {}) }); // never answers
  void w.funding.topUp(60n);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(await w.funding.resolveOpen(), []); // its own call is still running: left alone
  // "Restart": a new funding on the same store
  const credit = new LotCredit(w.kv);
  const next = new GrantFunding({
    grants: async () => [], credit, kv: w.kv, agent: ORCH,
    ops: { available: async () => 0n, topUp: async () => assert.fail(), refund: async () => assert.fail(), confirm: async () => true },
  });
  assert.equal(next.openOps().length, 1);
  await next.resolveOpen();
  assert.deepEqual(credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 60n]]);
});

test("refund with an unknown outcome: what the chain confirms is counted, the rest stays open and blocks another refund until it's known", async () => {
  const w = unknownWorld({ refund: async () => { throw new Unknown(HASH); }, owedFee: 7n });
  w.credit.addLot("spend:1", A, 100n);
  w.answers.set(`${FEE_TO}:7`, true); // the fee transfer went through; the refund itself isn't visible yet
  const r = await w.funding.refund(100n);
  assert.deepEqual([r.amount, r.fee], [0n, 7n]);
  w.credit.sub(r.amount + r.fee); // what the caller does
  assert.deepEqual(w.funding.openOps().map((op) => [op.kind, op.amount, op.to]), [["refund", 93n, A.toLowerCase()]]);
  await assert.rejects(w.funding.refund(93n), /an earlier refund isn't confirmed yet/);
  assert.equal(w.sent.length, 1); // no second refund of the same lot
  w.answers.set(`${A.toLowerCase()}:93`, true);
  await w.funding.resolveOpen();
  assert.equal(w.credit.get(), 0n); // the money left: the lot is gone
  assert.deepEqual(w.resolved, [{ kind: "refund", grant: "spend:1", amount: 93n, fee: 0n, txHash: HASH }]);
});

test("transfer confirmer: the receipt's transfer → yes; otherwise undecided until the signature's window has passed, then the blocks of the window decide", async () => {
  const { transferConfirmer } = await import("../src/funding-viem.ts");
  const { encodeAbiParameters, encodeEventTopics, erc20Abi, TransactionReceiptNotFoundError } = await import("viem");
  const TOKEN = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address;
  const CONTROLLER = "0x87e38D6913BbC0597726bc9761687249EB857d7f" as Address;
  const transferLog = (from: Address, to: Address, value: bigint, tx = HASH) => ({
    address: TOKEN, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: from.toLowerCase() as Address, to: to.toLowerCase() as Address } }), data: encodeAbiParameters([{ type: "uint256" }], [value]),
    transactionHash: tx, blockNumber: 5000n, logIndex: 0, transactionIndex: 0, blockHash: HASH, removed: false,
    args: { from, to, value },
  });
  const state = { now: 10_000, receipt: null as null | { status: string; logs: unknown[] }, logs: [] as ReturnType<typeof transferLog>[], ranges: [] as [bigint, bigint][] };
  // Blocks every 2 s; block n has timestamp 2n
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      if (!state.receipt) throw new TransactionReceiptNotFoundError({ hash: hash as `0x${string}` });
      return state.receipt;
    },
    getBlock: async (a?: { blockNumber?: bigint }) => {
      const number = a?.blockNumber ?? BigInt(Math.floor(state.now / 2));
      return { number, timestamp: number * 2n };
    },
    getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => (state.ranges.push([a.fromBlock, a.toBlock]), state.logs.filter((l) => l.blockNumber >= a.fromBlock && l.blockNumber <= a.toBlock)),
  };
  const confirm = transferConfirmer(client as never, TOKEN, CONTROLLER, { now: () => state.now });
  const t = { txHash: HASH, from: A, to: ORCH, amount: 60n, since: 9_990, until: 10_170 };
  assert.equal(await confirm(t), null); // no receipt, the window is open
  state.receipt = { status: "reverted", logs: [] };
  assert.equal(await confirm(t), null); // a reverted transaction alone doesn't prove the signature can't land elsewhere
  state.receipt = { status: "success", logs: [transferLog(A, ORCH, 59n)] };
  assert.equal(await confirm(t), null); // another amount
  state.receipt = { status: "success", logs: [transferLog(A, ORCH, 60n)] };
  assert.equal(await confirm(t), true);

  // No usable hash: after the window (+ margin) the logs between the two addresses decide
  state.receipt = null;
  const noHash = { from: A, to: ORCH, amount: 60n, since: 9_990, until: 10_170 };
  state.now = 10_200;
  assert.equal(await confirm(noHash), null);
  state.now = 10_400;
  assert.equal(await confirm(noHash), false);
  assert.ok(state.ranges.length > 0 && state.ranges.every(([lo, hi]) => hi - lo < 200n));
  assert.ok(state.ranges[0]![0] * 2n <= 9_985n && state.ranges.at(-1)![1] * 2n >= 10_290n); // the whole window is covered
  state.logs = [transferLog(A, ORCH, 60n, `0x${"cd".repeat(32)}`)];
  assert.equal(await confirm(noHash), true);
  assert.equal(await confirm({ ...noHash, exclude: [`0x${"cd".repeat(32)}`] }), false); // a transfer already counted isn't this one
  assert.equal(await confirm({ ...noHash, amount: 61n }), false);
});

// ── Deciding by the signed nonce; never by an older transfer of the same amount ───────────

test("transfer confirmer: with the signed nonce, used = happened and unused after its validity = never; an older transfer of the same amount changes nothing (top-up, refund, fee)", async () => {
  const { transferConfirmer } = await import("../src/funding-viem.ts");
  const TOKEN = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address;
  const CONTROLLER = "0x87e38D6913BbC0597726bc9761687249EB857d7f" as Address;
  const state = { now: 10_000, used: new Set<string>(), reads: [] as string[], logReads: 0 };
  const client = {
    getBlock: async (a?: { blockNumber?: bigint }) => {
      const number = a?.blockNumber ?? BigInt(Math.floor(state.now / 2));
      return { number, timestamp: number * 2n };
    },
    readContract: async (a: { address: Address; functionName: string; args: [Address, string] }) => {
      state.reads.push(`${a.address === CONTROLLER ? "controller" : a.address === TOKEN ? "usdc" : "?"}.${a.functionName}(${a.args[0]})`);
      return state.used.has(a.args[1]);
    },
    // An older transfer of exactly this amount between the same two addresses is always there (a 1 USDC top-up a minute ago,
    // an earlier refund, a fee paid before): it must never be taken for the open operation.
    getLogs: async () => (state.logReads++, [{ blockNumber: 4_970n, transactionHash: `0x${"ee".repeat(32)}`, args: { value: 1_000_000n } }]),
  };
  const confirm = transferConfirmer(client as never, TOKEN, CONTROLLER, { now: () => state.now });
  const cases = [
    { name: "top-up", t: { from: A, to: ORCH, auth: { via: "spend" as const, signer: ORCH, nonce: NONCE, validUntil: 10_120 } }, read: `controller.nonceUsed(${ORCH})` },
    { name: "refund", t: { from: ORCH, to: A, auth: { via: "usdc" as const, signer: ORCH, nonce: NONCE2, validUntil: 10_600 } }, read: `usdc.authorizationState(${ORCH})` },
    { name: "fee", t: { from: ORCH, to: FEE_TO, auth: { via: "usdc" as const, signer: ORCH, nonce: `0x${"33".repeat(32)}`, validUntil: 10_600 } }, read: `usdc.authorizationState(${ORCH})` },
  ];
  for (const c of cases) {
    const t = { ...c.t, amount: 1_000_000n, since: 10_000, until: c.t.auth.validUntil };
    state.now = 10_010;
    state.used.clear();
    state.reads.length = 0;
    assert.equal(await confirm(t), null, `${c.name}: unused, still valid`);
    assert.deepEqual(state.reads, [c.read]);
    state.now = c.t.auth.validUntil + 60;
    assert.equal(await confirm(t), null, `${c.name}: inside the margin`);
    state.now = c.t.auth.validUntil + 200;
    assert.equal(await confirm(t), false, `${c.name}: unused and expired, whatever older transfers exist`);
    state.used.add(c.t.auth.nonce);
    state.now = 10_010;
    assert.equal(await confirm(t), true, `${c.name}: nonce used`);
  }
  assert.equal(state.logReads, 0); // the amount search isn't used when the nonce is known

  // Nothing known about what was signed (the process stopped before the relay answered): the amount search, but a transfer
  // from before the operation was opened isn't it
  state.now = 10_400;
  assert.equal(await confirm({ from: A, to: ORCH, amount: 1_000_000n, since: 10_000, until: 10_170 }), false); // block 4970 = 9940 s: 60 s too early
  assert.ok(state.logReads > 0);
  assert.equal(await confirm({ from: A, to: ORCH, amount: 1_000_000n, since: 9_942, until: 10_170 }), true); // within the 5 s skew of the opening time
});

test("unknown outcome: the signed nonces and the fee are kept with the operation; a top-up confirmed through this path records its real fee", async () => {
  const details = (amount: bigint) => ({ kind: "topup", grantId: 1n, agent: ORCH, amount, fee: 4n, nonce: NONCE, validUntil: 1_800_000_120n });
  const w = unknownWorld({ top: async () => { throw new Unknown(HASH, details(60n)); } });
  w.answers.set(`${ORCH}:60`, true);
  const r = await w.funding.topUp(60n);
  assert.deepEqual([r.amount, r.fee], [60n, 4n]); // the history row gets the fee
  assert.deepEqual(w.paidFees, [4n]); // and the fee source counts it toward the client's cap
  assert.deepEqual(w.asked[0]!.auth, { via: "spend", signer: ORCH, nonce: NONCE, validUntil: 1_800_000_120 });

  // Settled later instead: same fee, in the history row of the late top-up
  const w2 = unknownWorld({ top: async () => { throw new Unknown(undefined, details(60n)); } });
  await assert.rejects(w2.funding.topUp(60n), /isn't confirmed yet/);
  assert.deepEqual(w2.funding.openOps().map((op) => [op.auth?.nonce, op.fee, op.until]), [[NONCE, 4n, 1_800_000_120]]);
  w2.answers.set(`${ORCH}:60`, true);
  await w2.funding.resolveOpen();
  assert.deepEqual(w2.resolved, [{ kind: "topup", grant: "spend:1", amount: 60n, fee: 4n }]);
  assert.deepEqual(w2.paidFees, [4n]);

  // A refund: each transfer gets its own nonce; the hash goes to the transfer the relay named
  const w3 = unknownWorld({
    owedFee: 7n,
    refund: async () => { throw new Unknown(HASH, { kind: "refund", grantId: 1n, agent: ORCH, to: A, amount: 93n, nonce: NONCE, fee: { amount: 7n, recipient: FEE_TO, nonce: NONCE2 }, validUntil: 1_800_000_600n, leg: "fee" }); },
  });
  w3.credit.addLot("spend:1", A, 100n);
  await assert.rejects(w3.funding.refund(100n), /isn't confirmed yet/);
  assert.deepEqual(w3.funding.openOps().map((op) => [op.kind, op.auth?.via, op.auth?.nonce, op.txHash]), [["fee", "usdc", NONCE2, HASH], ["refund", "usdc", NONCE, undefined]]);
});

test("without a nonce the amount search is told which transactions are already counted: this account's history and the same call's earlier parts", async () => {
  let n = 0;
  const w = unknownWorld({
    knownTxs: (since) => (assert.equal(since, 1_800_000_000), ["0xhistory"]),
    top: async () => { if (++n === 1) return { txHash: "0xfirst" }; throw new Unknown(); },
  });
  // 100 from grant #1 (confirmed), then grant #2's part comes back unknown
  await w.funding.topUp(150n);
  assert.deepEqual(w.asked.at(-1)!.exclude, ["0xfirst", "0xhistory"]);
  assert.equal(w.asked.at(-1)!.auth, undefined);
});

test("only the relay client's own 'outcome unknown' opens an operation: a timed-out read before signing is a plain failure", async () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const w = unknownWorld({ top: async () => { if (w.sent.length === 1) throw timeout; return { txHash: "0xok" }; } });
  const r = await w.funding.topUp(60n);
  assert.deepEqual(w.sent, ["top #1 60", "top #2 60"]); // moved on to the next grant
  assert.equal(r.amount, 60n);
  assert.equal(w.funding.openOps().length, 0);
  assert.equal(w.checks.length, 0);
});

// A store whose next removal of an open operation fails: the server stopping right after the credit was written.
class CrashingKv extends MemoryKv {
  crashOnce = false;
  override delete(ns: string, key: string) {
    if (ns === "open-ops" && this.crashOnce) {
      this.crashOnce = false;
      throw new Error("stopped");
    }
    super.delete(ns, key);
  }
}

test("a stop between counting an operation and removing it never counts it twice (top-up lot, refund deduction)", async () => {
  // Top-up answered normally, the lot is written, then the server stops before the operation is removed
  const kv = new CrashingKv();
  const w = unknownWorld({ kv });
  kv.crashOnce = true;
  await assert.rejects(w.funding.topUp(60n), /stopped/);
  assert.equal(w.credit.get(), 60n);
  assert.equal(w.funding.openOps().length, 1);
  const again = unknownWorld({ kv }); // restart: the transfer is found on-chain
  again.answers.set(`${ORCH}:60`, true);
  assert.match((await again.funding.resolveOpen()).join("\n"), /the credit already had it/);
  assert.equal(again.credit.get(), 60n); // one lot, not two
  assert.equal(again.funding.openOps().length, 0);
  assert.deepEqual(again.resolved, [{ kind: "topup", grant: "spend:1", amount: 60n, fee: 0n }]); // its history row, which the stop had swallowed

  // A refund settled later: the deduction is written, then the stop
  const kv2 = new CrashingKv();
  const r = unknownWorld({ kv: kv2, refund: async () => { throw new Unknown(); } });
  r.credit.addLot("spend:1", A, 100n);
  await assert.rejects(r.funding.refund(40n), /isn't confirmed yet/);
  r.answers.set(`${A.toLowerCase()}:40`, true);
  kv2.crashOnce = true;
  await assert.rejects(r.funding.resolveOpen(), /stopped/);
  assert.equal(r.credit.get(), 60n);
  const r2 = unknownWorld({ kv: kv2 });
  r2.answers.set(`${A.toLowerCase()}:40`, true);
  await r2.funding.resolveOpen();
  assert.equal(r2.credit.get(), 60n); // deducted once
  assert.equal(r2.funding.openOps().length, 0);
  await r2.funding.resolveOpen(); // the mark goes once the operation is gone; ordinary lots are untouched
  assert.deepEqual(r2.credit.lots(), [{ grant: "spend:1", owner: A.toLowerCase(), amount: 60n }]);
  assert.doesNotMatch(kv2.get("credit-lots", "lots")!, /applied/);
});

test("extra balance: sent to the grant's owner through the relay's refund, the fee first; the credit is never touched; a fee as large as the amount takes it all", async () => {
  const w = unknownWorld({ owedFee: 7n });
  w.credit.addLot("spend:1", A, 100n);
  assert.deepEqual(await w.funding.withdrawExtra({ id: 2n, owner: B }, 50n), { amount: 43n, fee: 7n, txHash: "0xok", pending: false });
  assert.deepEqual(w.sent, ["refund #2 43 + fee 7"]);
  assert.deepEqual(w.paidFees, [7n]);
  assert.equal(w.credit.get(), 100n);
  assert.deepEqual(w.funding.openOps(), []);
  assert.deepEqual(await w.funding.withdrawExtra({ id: 2n, owner: B }, 5n), { amount: 0n, fee: 5n, txHash: "0xok", pending: false });
  assert.equal(w.sent[1], "refund #2 0 + fee 5"); // fee only: nothing reaches the wallet
  assert.equal(w.credit.get(), 100n);
});

test("extra balance with an unknown outcome: stays open, blocks refunds and another withdrawal, and confirming it later leaves the credit alone", async () => {
  const w = unknownWorld({ refund: async () => { throw new Unknown(HASH); } });
  w.credit.addLot("spend:1", A, 100n);
  assert.deepEqual(await w.funding.withdrawExtra({ id: 2n, owner: B }, 50n), { amount: 0n, fee: 0n, txHash: HASH, pending: true });
  assert.deepEqual(w.funding.openOps().map((op) => [op.kind, op.amount, op.to, op.extra]), [["refund", 50n, B, true]]);
  assert.deepEqual(await w.funding.withdrawExtra({ id: 2n, owner: B }, 50n), { amount: 0n, fee: 0n, pending: true });
  await assert.rejects(w.funding.refund(100n), /an earlier refund isn't confirmed yet/);
  assert.equal(w.sent.length, 1);
  w.answers.set(`${B}:50`, true);
  await w.funding.resolveOpen();
  assert.equal(w.credit.get(), 100n); // the lots never held this money
  assert.deepEqual(w.resolved, [{ kind: "refund", grant: "spend:2", amount: 50n, fee: 0n, txHash: HASH, extra: true }]);
  assert.deepEqual(w.funding.openOps(), []);
});

test("extra balance: a transfer that can no longer happen is a plain failure, nothing stays open", async () => {
  const w = unknownWorld({ refund: async () => { throw new Unknown(); } });
  w.answers.set(`${B}:50`, false);
  await assert.rejects(w.funding.withdrawExtra({ id: 2n, owner: B }, 50n), /couldn't confirm/);
  assert.deepEqual(w.funding.openOps(), []);
});

test("grant index: every grant a wallet gave the agent, usable ones first (a revoked grant still names where a refund may go)", () => {
  const db = openMcpDatabase(":memory:");
  db.grants.upsert([
    { id: 1, owner: A, agent: ORCH, parent: 0, expiry: 2_000_000_000, revoked: true },
    { id: 2, owner: A, agent: ORCH, parent: 0, expiry: 2_000_000_000, revoked: false },
    { id: 3, owner: A, agent: ORCH, parent: 0, expiry: 1, revoked: false },
    { id: 4, owner: B, agent: ORCH, parent: 0, expiry: 2_000_000_000, revoked: false },
    { id: 5, owner: A, agent: X, parent: 0, expiry: 2_000_000_000, revoked: false },
  ], 5);
  const ix = new GrantIndexer({ reader: { count: async () => 5n, grants: async () => [] }, store: db.grants });
  assert.deepEqual(ix.grantsOf(ORCH, A, 1_800_000_000).map((g) => g.id), [2n, 3n, 1n]);
  assert.deepEqual(ix.grantsOf(ORCH, X, 1_800_000_000), []);
  db.close();
});

test("a refund for a fee the user agreed to: never above it, a rise of up to a quarter is let go, more sends nothing", async () => {
  const world = (fee: bigint, surcharge: bigint, ask?: { above: bigint; fee: bigint; surcharge: bigint }) => {
    const credit = new LotCredit(new MemoryKv());
    credit.addLot("spend:1", A, 1_000_000n);
    credit.addLot("spend:2", B, 1_000_000n);
    const sent: string[] = [], usage: bigint[] = [];
    let q = { fee, surcharge };
    const funding = new GrantFunding({
      credit, grants: async () => [],
      ops: {
        available: async () => 0n,
        topUp: async () => ({ txHash: "0xt" }),
        refund: async (g, amount, f) => {
          if (ask && q.fee < ask.above) {
            q = ask;
            throw Object.assign(new Error("402"), { owed: ask.fee });
          }
          sent.push(`#${g.id} ${amount} fee ${f?.amount ?? 0n}`);
          return { txHash: `0xr${g.id}` };
        },
        refundFee: async (max = 10_000n) => {
          if (q.surcharge > max) throw new Error("exceeds the client's cap");
          return { ...q, recipient: FEE_TO, min: 5_000n };
        },
        feePaid: (f: bigint) => void usage.push(f),
      },
    });
    return { funding, sent, usage };
  };
  const w = world(42_000n, 40_000n);
  assert.deepEqual(await w.funding.refundQuote(), { fee: 42_000n, surcharge: 40_000n, min: 5_000n });
  await assert.rejects(w.funding.refund(2_000_000n), /exceeds the client's cap/); // not agreed to: the relay client's own cap holds
  assert.deepEqual(w.sent, []);
  const r = await w.funding.refund(2_000_000n, 42_000n);
  assert.deepEqual([r.fee, r.amount], [42_000n, 1_958_000n]);
  assert.deepEqual(w.sent, ["#1 958000 fee 42000", "#2 1000000 fee 0"]);
  assert.deepEqual(w.usage, [2_000n]); // the rest isn't a usage fee

  const rose = world(50_000n, 48_000n);
  assert.equal((await rose.funding.refund(2_000_000n, 40_000n)).fee, 40_000n);
  assert.deepEqual(rose.usage, [2_000n]);
  const more = world(50_001n, 48_000n);
  await assert.rejects(more.funding.refund(2_000_000n, 40_000n), /went up meanwhile/);
  assert.deepEqual(more.sent, []);
  // The relay asks for more than was read (a payment settled meanwhile): rebuilt once, still never above what was agreed to
  const settled = world(40_000n, 38_000n, { above: 41_000n, fee: 45_000n, surcharge: 38_000n });
  assert.equal((await settled.funding.refund(2_000_000n, 40_000n)).fee, 40_000n);
  const tooMuch = world(40_000n, 38_000n, { above: 41_000n, fee: 60_000n, surcharge: 58_000n });
  await assert.rejects(tooMuch.funding.refund(2_000_000n, 40_000n), /refund failed/);
  assert.deepEqual(tooMuch.sent, []);
});
