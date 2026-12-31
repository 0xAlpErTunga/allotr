// What the settlement records promise about the disk: which writes may be lost in a power cut, and which may not.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SqliteSettlementStore } from "../src/sqlite-store.ts";
import { gatewaySettlementKey } from "../src/gateway.ts";
import { settlementKey } from "../src/ports.ts";

test("only a claim and 'waiting for the receipt' may be lost in a power cut; the hash, every result and a Circle Gateway claim are on the disk at once", async () => {
  const levels: string[] = [];
  const real = DatabaseSync.prototype.exec;
  const spy = mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    const m = /^PRAGMA synchronous = (\w+)$/.exec(sql);
    if (m) levels.push(m[1]!);
    return real.call(this, sql);
  });
  try {
    const store = new SqliteSettlementStore(":memory:");
    const payer = "0x00000000000000000000000000000000000000Aa", nonce = `0x${"1".repeat(64)}` as const, hash = `0x${"2".repeat(64)}` as const;
    const record = { network: "eip155:84532", payer, payTo: payer, asset: payer, amount: "1", status: "submitting" } as const;
    const light = async (write: () => Promise<unknown>) => (levels.splice(0), await write(), assert.ok([0, 2].includes(levels.length)), assert.equal(levels.at(-1) ?? "FULL", "FULL"), levels.length === 2);
    const key = settlementKey(payer, nonce), gateway = gatewaySettlementKey(payer, nonce);

    assert.equal(await light(() => store.claim({ ...record, key })), true);
    assert.equal(await light(() => store.claim({ ...record, key: gateway })), false);
    assert.equal(await light(() => store.transition(key, "submitting", { txHash: hash })), false);
    assert.equal(await light(() => store.transition(key, "submitting", { status: "pending", errorMessage: "send outcome unknown" }, undefined, "0x3")), false);
    assert.equal((await store.get(key))?.status, "submitting"); // another transaction's: unchanged
    assert.equal(await light(() => store.transition(key, "submitting", { status: "pending", txHash: hash })), true);
    assert.equal(await light(() => store.transition(key, "pending", { status: "success" })), false);
    assert.deepEqual([(await store.get(key))?.status, (await store.get(key))?.txHash], ["success", hash]);
    assert.equal(await store.claim({ ...record, key }), false); // paid once
    assert.equal(await light(() => store.transition(gateway, "submitting", { status: "pending", errorMessage: "unknown" })), false);
    assert.equal(await light(() => store.transition(gateway, "pending", { status: "failed" })), false);
    assert.equal(await store.claim({ ...record, key: gateway }), true);
  } finally {
    spy.mock.restore();
  }
});
