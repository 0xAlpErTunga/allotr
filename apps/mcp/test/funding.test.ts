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
