import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryKv } from "../src/store.ts";
import { UsedSignatures } from "../src/used-signatures.ts";

test("used signatures: one use per message until its deadline; field order and bigints don't change the key; expired records are purged", () => {
  let now = 1000;
  const kv = new MemoryKv();
  const used = new UsedSignatures(kv, () => now);
  const k = UsedSignatures.key("AddPayTo", { account: "a", address: "0x1", deadline: 1600n });
  assert.equal(k, UsedSignatures.key("AddPayTo", { deadline: 1600n, address: "0x1", account: "a" }));
  assert.notEqual(k, UsedSignatures.key("RemovePayTo", { account: "a", address: "0x1", deadline: 1600n }));
  assert.equal(used.consume(k, 1600n), true);
  assert.equal(used.consume(k, 1600n), false);
  now = 1700; // past the deadline: the signature itself is expired anyway, the record is dropped
  assert.equal(used.consume(UsedSignatures.key("X", { deadline: 1800n }), 1800n), true);
  assert.equal(kv.get("used-sig", k), undefined);
});
