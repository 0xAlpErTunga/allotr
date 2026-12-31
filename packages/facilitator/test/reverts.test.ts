// Settlements that reverted: kept with their cost, one log line each, one alert when there are many within an hour.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { ERR, alertText } from "@allotrxyz/shared";
import { createRevertWatch } from "../src/reverts.ts";
import { settle, SendQueue } from "../src/settle.ts";
import { SqliteSettlementStore } from "../src/sqlite-store.ts";
import type { RevertedSettlement } from "../src/ports.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "./helpers.ts";

const P1 = "0x1111111111111111111111111111111111111111" as Address;
const P2 = "0x2222222222222222222222222222222222222222" as Address;
let n = 0;
const revert = (payer: Address = P1, owner: string | undefined = "account:a"): RevertedSettlement =>
  ({ txHash: `0x${(++n).toString(16).padStart(64, "0")}` as Hex, payer, ...(owner && { owner }), gasCostWei: 10n ** 12n });

function setup() {
  const store = new SqliteSettlementStore(":memory:");
  const lines: string[] = [];
  const clock = { t: 1_800_000_000 };
  const watch = createRevertWatch({ store, log: (l) => lines.push(l), now: () => clock.t });
  const alerts = () => lines.filter((l) => alertText(l) !== null);
  return { store, lines, clock, watch, alerts };
}

test("a settlement that reverts is kept with its payer, caller, transaction and cost, and asked again it counts once", async () => {
  const s = setup();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const told: RevertedSettlement[] = [];
  const deps = { chain, writer, store: s.store, networks, now, onReverted: (r: RevertedSettlement) => (told.push(r), s.watch.record(r)) };
  writer.receiptMode = "reverted";
  const f = fixture();
  const res = await settle(await f.request(), deps, new SendQueue(), "account:a");
  assert.equal(res.errorReason, ERR.txFailed);
  const row = { txHash: res.transaction, payer: f.payer.address, owner: "account:a", gasCostWei: writer.gasCostWei };
  assert.deepEqual(told, [row]);
  s.watch.record(told[0]!);
  assert.deepEqual(s.store.revertsSince(0), [row]);
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0]!, new RegExp(`${res.transaction}.*0\\.0000005 ETH.*${f.payer.address}.*account:a`));
  assert.equal(s.alerts().length, 0);
});

test("20 within an hour: one alert with the count, the total cost and who; not again within the hour", () => {
  const s = setup();
  for (let i = 0; i < 19; i++) s.watch.record(revert(i < 12 ? P1 : P2, i < 15 ? "account:a" : ""));
  assert.equal(s.alerts().length, 0);
  s.watch.record(revert(P2, "account:b"));
  assert.equal(s.alerts().length, 1);
  const text = alertText(s.alerts()[0]!)!;
  assert.match(text, /^20 settlements reverted in the last hour, 0\.00002 ETH/);
  assert.match(text, new RegExp(`Payers: ${P1} \\(12\\), ${P2} \\(8\\)\\. Handed in by: account:a \\(15\\), unknown \\(4\\), account:b \\(1\\)`));
  assert.ok(text.length < 500); // what the admins' email keeps of a line

  for (let i = 0; i < 30; i++) s.watch.record(revert());
  assert.equal(s.alerts().length, 1);
  s.clock.t += 3_600;
  s.watch.record(revert()); // an hour later the old ones no longer count
  assert.equal(s.alerts().length, 1);
  for (let i = 0; i < 19; i++) s.watch.record(revert());
  assert.equal(s.alerts().length, 2);
});

test("20 spread over more than an hour is no alert", () => {
  const s = setup();
  for (let i = 0; i < 40; i++) {
    s.clock.t += 200; // 18 an hour
    s.watch.record(revert());
  }
  assert.equal(s.alerts().length, 0);
});

test("a database error is logged and never reaches the settlement", () => {
  const s = setup();
  s.store.close();
  s.watch.record(revert());
  assert.match(s.lines[0]!, /couldn't be recorded/);
});

test("a settlements file from before opens and keeps its rows; the version before it still works on the new file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reverts-"));
  const file = join(dir, "settlements.db");
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE settlements (key TEXT PRIMARY KEY, network TEXT NOT NULL, payer TEXT NOT NULL, pay_to TEXT NOT NULL, asset TEXT NOT NULL,
      amount TEXT NOT NULL, status TEXT NOT NULL, tx_hash TEXT, error_reason TEXT, error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    old.prepare("INSERT INTO settlements (key, network, payer, pay_to, asset, amount, status) VALUES ('k', 'n', ?, ?, ?, '1', 'success')").run(P1, P2, P1);
    old.close();
    for (let i = 0; i < 2; i++) {
      const store = new SqliteSettlementStore(file);
      assert.equal((await store.get("k"))?.status, "success");
      store.addRevert(revert(), 100);
      assert.equal(store.revertsSince(99).length, i + 1);
      store.close();
    }
    // Statements of the earlier version
    const again = new DatabaseSync(file);
    again.prepare("INSERT INTO settlements (key, network, payer, pay_to, asset, amount, status) VALUES ('k2', 'n', ?, ?, ?, '1', 'submitting')").run(P1, P2, P1);
    again.prepare("UPDATE settlements SET status = ?, updated_at = datetime('now') WHERE key = ?").run("failed", "k2");
    again.close();
    const store = new SqliteSettlementStore(file);
    assert.equal((await store.get("k2"))?.status, "failed");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a payer's record: payments of ours that went through and those that failed, whatever the spelling of the address", async () => {
  const { store, watch } = setup();
  const payer = "0xAbCdEf0000000000000000000000000000000001" as Address;
  const add = async (who: string, nonce: string, status: "success" | "failed" | "pending", txHash: string) => {
    const key = `${who.toLowerCase()}:${nonce}`;
    await store.claim({ key, network: "n", payer: who as Address, payTo: P2, asset: P2, amount: "1", status: "submitting" });
    await store.update(key, { status, txHash });
  };
  await add(payer, "0x01", "success", "0xaa");
  await add(payer, "0x02", "success", "0xab");
  await add(payer, "0x03", "success", "5f3c7c1e-0000-4000-8000-000000000000"); // Circle Gateway
  await add(payer, "0x04", "failed", "0xac");
  await add(payer, "0x05", "pending", "0xad");
  await add(P1, "0x01", "success", "0xae");
  watch.record(revert(payer));
  const { lastReverted, ...counts } = store.payments(payer);
  assert.deepEqual(counts, { paid: 2, reverted: 1 });
  assert.ok(lastReverted! > 0 && lastReverted! % 1000 === 0); // in milliseconds
  assert.deepEqual(store.payments(payer.toLowerCase()), { paid: 2, reverted: 1, lastReverted });
  assert.deepEqual(store.payments(P2), { paid: 0, reverted: 0 });
  // One that wasn't the payer's doing still cost us its gas, but isn't the last one it is refused for (learned before it is written down)
  const other = { ...revert(payer), txHash: "0xCC" as Hex };
  store.addOutside(other.txHash);
  store.addRevert(other, 4_000_000_000);
  assert.deepEqual(store.payments(payer), { paid: 2, reverted: 2, outside: 1, lastReverted });
});

test("what each shop earned and lost is read back for the loss budget", async () => {
  const { store } = setup();
  const paid = async (owner: string, nonce: string, txHash: string) => {
    await store.claim({ key: `${P1}:${nonce}`, network: "n", payer: P1, payTo: P2, asset: P2, amount: "1", status: "submitting", owner });
    await store.update(`${P1}:${nonce}`, { status: "success", txHash });
  };
  await paid("account:a", "0x01", "0xaa");
  await paid("account:a", "0x02", "0xab");
  await paid("account:b", "0x03", "5f3c7c1e-0000-4000-8000-000000000000"); // Circle Gateway: no gas, no fee of this kind
  const t = Math.floor(Date.now() / 1000);
  store.addRevert(revert(P2), t - 1_000);
  store.addRevert(revert(P2), t - 10);
  store.addRevert(revert(P1, "account:c"), t - 5_000);
  assert.deepEqual(store.shopsSince(t - 2_000, t - 100), [{ owner: "account:a", paid: 2, lostWei: 2n * 10n ** 12n, latelyWei: 10n ** 12n }]);
  assert.deepEqual(store.shopsSince(t + 100, t + 100), []);
  store.addRevert(revert(P1), t - 10); // this buyer has paid more often than not
  assert.deepEqual(store.shopsSince(t - 2_000, t - 100), [{ owner: "account:a", paid: 2, lostWei: 3n * 10n ** 12n, latelyWei: 10n ** 12n }]);
});

test("each reverted transaction is passed on once", () => {
  const store = new SqliteSettlementStore(":memory:");
  const told: RevertedSettlement[] = [];
  const watch = createRevertWatch({ store, log: () => {}, onNew: (r) => told.push(r) });
  const r = revert();
  watch.record(r);
  watch.record(r);
  assert.deepEqual(told, [r]);
});
