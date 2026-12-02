// Seller settlement list: filters, totals of everything matching, and cursor paging without gaps or repeats.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { BillingStore } from "../src/billing/store.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const fee = (v: bigint) => ({ gasUsed: 1n, gasPrice: 1n, l1Fee: 0n, ethUsd: 1n, priceSource: "test", fee: v });

test("settlements: filter by time, payTo and fee status; totals cover all matches; paging by cursor", () => {
  let now = 1_000_000;
  const store = new BillingStore(":memory:", { now: () => now });
  const [a, b] = [addr(), addr()];
  // 120 settlements, one per minute: even ones to a, odd ones to b; several share a second (same created_at)
  for (let i = 1; i <= 120; i++) {
    now = 1_000_000 + Math.floor(i / 2) * 60;
    store.insertCharge({ txHash: tx(i), account: "acc", keyId: "k", payer: addr(), payTo: i % 2 ? b : a, amount: "1000" });
    if (i <= 100) store.setChargeFee(tx(i), fee(10n)); // the last 20 still computing
  }
  store.insertCharge({ txHash: tx(999), account: "other", keyId: "k", payer: addr(), payTo: a, amount: "5" }); // another account
  // The first 40 fees were collected
  const col = store.createCollection("acc", 1n, store.collectableCharges("acc").slice(0, 40).map((c) => c.txHash))!;
  store.markCollectionSent(col.id, tx(5000));
  store.markCollectionSuccess(col.id);

  const all = store.chargeSummary("acc");
  assert.deepEqual(all, { count: 120, amount: 120_000n, fee: 1000n, unpaidFee: 600n, feePending: 20 });
  assert.equal(store.chargeSummary("acc", { status: "paid" }).count, 40);
  assert.equal(store.chargeSummary("acc", { status: "unpaid" }).count, 80);
  assert.equal(store.chargeSummary("acc", { payTo: a.toLowerCase() }).count, 60); // case-insensitive
  assert.equal(store.chargeSummary("acc", { from: 1_000_000 + 50 * 60 }).count, 21); // i = 100..120
  assert.deepEqual(store.chargePayTos("acc").sort(), [a, b].sort());

  // Pages of 25: every row once, newest first, even across rows with the same timestamp
  const seen: string[] = [];
  let before: string | undefined;
  for (let pages = 0; pages < 10; pages++) {
    const p = store.queryCharges("acc", {}, { before, limit: 25 });
    seen.push(...p.charges.map((c) => c.txHash));
    for (let i = 1; i < p.charges.length; i++) assert.ok(p.charges[i - 1]!.createdAt >= p.charges[i]!.createdAt);
    if (!p.next) break;
    before = p.next;
  }
  assert.equal(seen.length, 120);
  assert.equal(new Set(seen).size, 120);
  // paid flag follows the collection
  const paid = store.queryCharges("acc", { status: "paid" }, { limit: 100 }).charges;
  assert.equal(paid.length, 40);
  assert.ok(paid.every((c) => c.paid));
  assert.throws(() => store.queryCharges("acc", {}, { before: "nonsense" }), /invalid cursor/);
});
