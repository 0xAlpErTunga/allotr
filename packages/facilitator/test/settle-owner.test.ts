// One facilitator, several callers: a settlement's result goes to the caller that handed the check in.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address } from "viem";
import { ERR, type FacilitatorRequest } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore, SendQueue, settle, settlementKey, SqliteSettlementStore, type SettlementRecord, type SettlementStore } from "../src/index.ts";
import { ASSET, FakeChain, FakeWriter, NETWORK, fixture, networks, now } from "./helpers.ts";

const stores: Record<string, () => SettlementStore> = { memory: () => new MemorySettlementStore(), sqlite: () => new SqliteSettlementStore(":memory:") };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(store: SettlementStore, opts: { staleAfterSeconds?: number; now?: () => number } = {}) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const f = createFacilitator({ chain, writer, store, networks, now, ...opts });
  const by = (owner?: string) => (req: FacilitatorRequest) => f.settle(req, owner === undefined ? undefined : { owner });
  return { chain, writer, store, a: by("a"), b: by("b"), nobody: by() };
}
const keyOf = (req: FacilitatorRequest) => settlementKey(req.paymentPayload.payload.authorization.from, req.paymentPayload.payload.authorization.nonce);
const recordOf = (req: FacilitatorRequest, more: Partial<SettlementRecord> = {}): SettlementRecord => ({
  key: keyOf(req), network: NETWORK, payer: req.paymentPayload.payload.authorization.from as Address, payTo: req.paymentRequirements.payTo as Address, asset: ASSET, amount: "10000", status: "submitting", ...more,
});

for (const [kind, make] of Object.entries(stores)) {
  test(`${kind}: while a check waits for its receipt another caller hears duplicate_settlement with the hash; the success is the first caller's, whoever sees the receipt first`, async () => {
    for (const first of [0, 1]) {
      const s = setup(make());
      const waits: (() => void)[] = [];
      const real = s.writer.waitForReceipt.bind(s.writer);
      s.writer.waitForReceipt = async (asset, hash) => (await new Promise<void>((r) => waits.push(r)), real(asset, hash));
      const req = await fixture().request();
      const mine = s.a(req);
      while (!waits.length) await sleep(1);
      const other = s.b(structuredClone(req));
      const again = s.a(structuredClone(req)); // the same caller's second request may win the success, as before
      await sleep(20);
      const order = [waits[first]!, ...waits.filter((_, i) => i !== first)]; // the receipt reaches this request first
      for (const go of order) (go(), await sleep(2));
      const [ra, rb, ra2] = [await mine, await other, await again];
      assert.equal(rb.success, false);
      assert.equal(rb.errorReason, ERR.duplicateSettlement);
      assert.equal(rb.transaction, `0x${"1".padStart(64, "0")}`);
      assert.equal([ra, ra2].filter((r) => r.success).length, 1);
      assert.equal(s.writer.sent.length, 1);
    }
  });

  test(`${kind}: a check left pending is finished by its own caller only`, async () => {
    const s = setup(make());
    const req = await fixture().request();
    s.writer.receiptMode = "timeout";
    assert.equal((await s.a(req)).errorReason, ERR.settlementPending);
    s.writer.receiptMode = "auto";
    for (const other of [s.b, s.nobody]) assert.equal((await other(req)).errorReason, ERR.duplicateSettlement);
    assert.equal((await s.store.get(keyOf(req)))?.status, "pending");
    assert.equal((await s.a(req)).success, true);
    assert.equal((await s.a(req)).errorReason, ERR.duplicateSettlement);
  });

  test(`${kind}: a check left behind while sending is recovered by its own caller only`, async () => {
    const s = setup(make(), { staleAfterSeconds: 0 });
    const req = await fixture().request();
    await s.store.claim(recordOf(req, { owner: "a" }));
    const auth = req.paymentPayload.payload.authorization;
    s.writer.sent.push({ asset: ASSET, auth: { from: auth.from, to: auth.to, value: 10_000n, validAfter: 0n, validBefore: 0n, nonce: auth.nonce } as never, signature: "0x" });
    s.chain.usedNonces.add(`${auth.from.toLowerCase()}:${auth.nonce}`);
    s.chain.usedIn.set(`${auth.from.toLowerCase()}:${auth.nonce}`, `0x${"1".padStart(64, "0")}`);
    assert.equal((await s.b(req)).errorReason, ERR.duplicateSettlement);
    assert.equal((await s.store.get(keyOf(req)))?.status, "submitting");
    assert.equal((await s.a(req)).success, true);
  });

  test(`${kind}: a failed check belongs to nobody; who claims it next owns it, and nothing late from the caller before changes it`, async () => {
    const s = setup(make());
    const req = await fixture().request();
    s.writer.sendError = new Error("insufficient funds for gas * price + value");
    assert.equal((await s.a(req)).success, false);
    const failed = await s.store.get(keyOf(req));
    assert.deepEqual([failed?.status, failed?.owner], ["failed", undefined]);
    s.writer.sendError = null;
    s.writer.receiptMode = "timeout";
    assert.equal((await s.b(req)).errorReason, ERR.settlementPending);
    assert.equal(await s.store.transition(keyOf(req), "pending", { status: "failed" }, "a"), false);
    assert.equal(await s.store.transition(keyOf(req), "pending", { status: "success" }, "a"), false);
    s.writer.receiptMode = "auto";
    assert.equal((await s.a(req)).errorReason, ERR.duplicateSettlement);
    assert.equal((await s.b(req)).success, true);
  });

  test(`${kind}: a record without an owner (written before owners were, or by an embedded facilitator) is finished by whoever asks`, async () => {
    const s = setup(make());
    const req = await fixture().request();
    s.writer.receiptMode = "timeout";
    assert.equal((await s.nobody(req)).errorReason, ERR.settlementPending);
    assert.equal((await s.store.get(keyOf(req)))?.owner, undefined);
    s.writer.receiptMode = "auto";
    assert.equal((await s.b(req)).success, true);
  });

  test(`${kind}: a request still waiting for a transaction that failed doesn't touch the record of the one sent after it`, async () => {
    const queue = new SendQueue();
    const chain = new FakeChain();
    const writer = new FakeWriter(); // the nonce stays unused: the first transaction moves nothing
    const store = make();
    const waits: { hash: string; go: () => void }[] = [];
    const real = writer.waitForReceipt.bind(writer);
    writer.waitForReceipt = async (asset, hash) => {
      await new Promise<void>((go) => waits.push({ hash, go }));
      return BigInt(hash) === 1n ? { status: "reverted", transfers: [] } : real(asset, hash);
    };
    const waiting = async (n: number) => { while (waits.length < n) await sleep(1); };
    const req = await fixture().request();
    const ask = () => settle(structuredClone(req), { chain, writer, store, networks, now }, queue, "a");
    const first = ask();
    await waiting(1);
    const slow = ask();
    await waiting(2);
    waits[0]!.go();
    assert.equal((await first).errorReason, ERR.txFailed);
    const third = ask(); // the failed check is claimed again and sent in a second transaction
    await waiting(3);
    waits[1]!.go();
    assert.equal((await slow).errorReason, ERR.txFailed);
    const rec = await store.get(keyOf(req));
    assert.deepEqual([rec?.status, BigInt(rec!.txHash!)], ["pending", 2n]);
    assert.equal([...queue.inFlight.values()].flat().length, 1); // still promised
    waits[2]!.go();
    assert.equal((await third).success, true);
    assert.equal((await store.get(keyOf(req)))?.status, "success");
    assert.equal(queue.inFlight.size, 0);
  });

  test(`${kind}: a transition tied to a transaction happens only while that transaction is the record's`, async () => {
    const store = make();
    const req = await fixture().request();
    await store.claim(recordOf(req, { owner: "a" }));
    await store.transition(keyOf(req), "submitting", { status: "pending", txHash: "0x2" }, "a");
    for (const status of ["failed", "success"] as const) assert.equal(await store.transition(keyOf(req), "pending", { status }, "a", "0x1"), false);
    assert.equal(await store.transition(keyOf(req), "pending", { status: "success" }, "a", "0x2"), true);
  });

  test(`${kind}: a wrong signature still learns nothing, not even from its own caller's record`, async () => {
    const s = setup(make());
    const req = await fixture().request();
    s.writer.receiptMode = "timeout";
    await s.a(req);
    const forged = structuredClone(req);
    forged.paymentPayload.payload.signature = (await fixture().request()).paymentPayload.payload.signature;
    for (const who of [s.a, s.b]) assert.deepEqual([(await who(forged)).errorReason, (await who(forged)).transaction], [ERR.duplicateSettlement, ""]);
  });
}

test("a settlements file from before: opened, its rows kept without an owner; and the earlier version's statements still work on it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-owner-"));
  const path = join(dir, "s.db");
  // What the earlier version created and ran
  const claim = `INSERT INTO settlements (key, network, payer, pay_to, asset, amount, status) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET network = excluded.network, payer = excluded.payer, pay_to = excluded.pay_to, asset = excluded.asset, amount = excluded.amount,
      status = excluded.status, tx_hash = NULL, error_reason = NULL, error_message = NULL, updated_at = datetime('now') WHERE settlements.status = 'failed'`;
  try {
    let db = new DatabaseSync(path);
    db.exec(`CREATE TABLE settlements (key TEXT PRIMARY KEY, network TEXT NOT NULL, payer TEXT NOT NULL, pay_to TEXT NOT NULL, asset TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL,
      tx_hash TEXT, error_reason TEXT, error_message TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db.prepare(claim).run("old", NETWORK, "0x1", "0x2", ASSET, "1", "pending");
    db.close();

    for (let i = 0; i < 2; i++) { // the second time the column is there already
      const store = new SqliteSettlementStore(path);
      assert.deepEqual([(await store.get("old"))?.status, (await store.get("old"))?.owner], ["pending", undefined]);
      if (!i) {
        const rec = { network: NETWORK, payer: "0x1", payTo: "0x2", asset: ASSET, amount: "1", status: "submitting", owner: "a" } as const;
        for (const key of ["new", "again"]) assert.equal(await store.claim({ key, ...rec }), true);
        assert.equal((await store.get("new"))?.owner, "a");
        await store.update("again", { status: "failed" });
      }
      store.close();
    }

    // Rolled back: the earlier version claims the failed one again; it must not inherit the owner from before
    db = new DatabaseSync(path);
    assert.equal(Number(db.prepare(claim).run("again", NETWORK, "0x1", "0x2", ASSET, "1", "submitting").changes), 1);
    assert.equal(Number(db.prepare(claim).run("third", NETWORK, "0x1", "0x2", ASSET, "1", "submitting").changes), 1);
    db.close();
    const store = new SqliteSettlementStore(path);
    for (const key of ["again", "third"]) assert.deepEqual([(await store.get(key))?.status, (await store.get(key))?.owner], ["submitting", undefined]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SOMEBODY = `0x${"3".repeat(40)}` as const;
test("sqlite: payments that failed without anything being sent are forgotten after a while, all others stay", async () => {
  const store = new SqliteSettlementStore(":memory:");
  const row = async (n: number, more: Partial<SettlementRecord>) => {
    const key = `0x${String(n).padStart(40, "0")}:0x${"1".repeat(64)}`;
    await store.claim({ key, network: "eip155:84532", payer: SOMEBODY, payTo: SOMEBODY, asset: SOMEBODY, amount: "1", status: "submitting" });
    if (Object.keys(more).length) await store.update(key, more);
    return key;
  };
  const hash = `0x${"2".repeat(64)}` as const;
  const [unsent, other] = [await row(1, { status: "failed", errorReason: "x" }), await row(5, { status: "failed" })];
  const kept = [await row(2, { status: "failed", txHash: hash }), await row(3, { status: "success", txHash: hash }), await row(4, {})];
  const now = Math.floor(Date.now() / 1000);
  assert.equal(store.pruneUnsent(now - 60), 0);
  assert.equal(store.pruneUnsent(now + 60, 1), 1);
  assert.equal(store.pruneUnsent(now + 60), 1);
  assert.deepEqual([await store.get(unsent), await store.get(other)], [undefined, undefined]);
  for (const k of kept) assert.ok(await store.get(k), k);
  store.close();
});
