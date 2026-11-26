// /settle: çift gönderim, yarım kalan işlem ve sıralama senaryoları.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ERR } from "@allotr/shared";
import { settle, SendQueue, type SettleDeps } from "../src/settle.ts";
import { MemorySettlementStore } from "../src/memory-store.ts";
import { settlementKey } from "../src/ports.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "./helpers.ts";

function setup() {
  const chain = new FakeChain();
  const writer = new FakeWriter();
  const store = new MemorySettlementStore();
  const deps: SettleDeps = { chain, writer, store, networks, now };
  return { chain, writer, store, deps, queue: new SendQueue() };
}

test("geçerli çek bir kez gönderilir, kayıt 'success' olur", async () => {
  const { deps, writer, store, queue } = setup();
  const f = fixture();
  const req = await f.request();
  const res = await settle(req, deps, queue);

  assert.equal(res.success, true);
  assert.equal(res.payer, f.payer.address);
  assert.equal(res.amount, "10000");
  assert.equal(writer.sent.length, 1);
  const { from, nonce } = req.paymentPayload.payload.authorization;
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "success");
});

test("aynı çek tekrar gelirse yeni işlem gönderilmez, ilk sonuç döner (idempotent)", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();
  const first = await settle(req, deps, queue);
  const second = await settle(req, deps, queue);

  assert.equal(writer.sent.length, 1);
  assert.deepEqual(second, first);
});

test("aynı çek AYNI ANDA iki kez gelirse sadece bir işlem gönderilir", async () => {
  const { deps, writer, queue } = setup();
  writer.sendDelayMs = 20; // gönderim sürerken ikinci istek gelsin
  const req = await fixture().request();
  const [a, b] = await Promise.all([settle(req, deps, queue), settle(req, deps, queue)]);

  assert.equal(writer.sent.length, 1);
  const reasons = [a, b].map((r) => (r.success ? "success" : r.errorReason));
  assert.ok(reasons.includes("success"));
  assert.ok(reasons.every((r) => r === "success" || r === ERR.settlementInProgress));
});

test("geçersiz çek için hiçbir şey gönderilmez ve kayıt açılmaz", async () => {
  const { deps, writer, store, chain, queue } = setup();
  chain.balance = 0n;
  const res = await settle(await fixture().request(), deps, queue);

  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.insufficientFunds);
  assert.equal(res.transaction, "");
  assert.equal(writer.sent.length, 0);
  assert.equal(store.records.size, 0);
});

test("makbuz zamanında gelmezse 'settlement_pending' + hash döner, sonra yeniden gönderilmeden tamamlanır", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();

  writer.receiptMode = "timeout";
  const pending = await settle(req, deps, queue);
  assert.equal(pending.success, false);
  assert.equal(pending.errorReason, ERR.settlementPending);
  assert.notEqual(pending.transaction, "");

  writer.receiptMode = "auto"; // işlem bu arada bloğa girdi
  const done = await settle(req, deps, queue);
  assert.equal(done.success, true);
  assert.equal(done.transaction, pending.transaction);
  assert.equal(writer.sent.length, 1);
});

test("işlem zincirde düşerse kayıt 'failed' olur ve çek tekrar denenebilir", async () => {
  const { deps, writer, store, queue } = setup();
  const req = await fixture().request();
  const { from, nonce } = req.paymentPayload.payload.authorization;

  writer.receiptMode = "reverted";
  const failed = await settle(req, deps, queue);
  assert.equal(failed.errorReason, ERR.txFailed);
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");

  writer.receiptMode = "auto";
  const retried = await settle(req, deps, queue);
  assert.equal(retried.success, true);
  assert.equal(writer.sent.length, 2);
});

test("makbuzda beklenen Transfer olayı yoksa başarı sayılmaz", async () => {
  const { deps, writer, queue } = setup();
  writer.receiptMode = "no-transfer";
  const res = await settle(await fixture().request(), deps, queue);
  assert.equal(res.errorReason, ERR.transferEventMismatch);
});

test("gönderim sırasında hata olursa kayıt 'failed' olur", async () => {
  const { deps, writer, store, queue } = setup();
  writer.sendError = new Error("RPC bağlantısı koptu");
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  const { from, nonce } = req.paymentPayload.payload.authorization;

  assert.equal(res.errorReason, ERR.unexpectedSettle);
  assert.match(res.errorMessage ?? "", /koptu/);
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");
});

test("gönderimde bakiye revert'i insufficient_funds olarak bildirilir (eşzamanlı çekler yarışı)", async () => {
  const { deps, writer } = setup();
  writer.sendError = new Error('The contract function "transferWithAuthorization" reverted with the following reason:\nERC20: transfer amount exceeds balance');
  const res = await settle(await fixture().request(), deps);
  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.insufficientFunds);
});

test("SendQueue işleri üst üste bindirmeden sırayla çalıştırır, hata zinciri kırmaz", async () => {
  const queue = new SendQueue();
  const log: string[] = [];
  const job = (name: string, ms: number, fail = false) => () =>
    new Promise<string>((resolve, reject) => {
      log.push(`${name}:başla`);
      setTimeout(() => {
        log.push(`${name}:bitir`);
        fail ? reject(new Error(name)) : resolve(name);
      }, ms);
    });

  const results = await Promise.allSettled([queue.run(job("a", 15)), queue.run(job("b", 5, true)), queue.run(job("c", 1))]);
  assert.deepEqual(log, ["a:başla", "a:bitir", "b:başla", "b:bitir", "c:başla", "c:bitir"]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
});
