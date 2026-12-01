// /settle: double submission, half-finished transaction and ordering scenarios.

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

test("a valid check is sent once and the record becomes 'success'", async () => {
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

test("if the same check comes again no new transaction is sent and the first result is returned (idempotent)", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();
  const first = await settle(req, deps, queue);
  const second = await settle(req, deps, queue);

  assert.equal(writer.sent.length, 1);
  assert.deepEqual(second, first);
});

test("if the same check comes twice AT THE SAME TIME only one transaction is sent", async () => {
  const { deps, writer, queue } = setup();
  writer.sendDelayMs = 20; // let the second request arrive while sending
  const req = await fixture().request();
  const [a, b] = await Promise.all([settle(req, deps, queue), settle(req, deps, queue)]);

  assert.equal(writer.sent.length, 1);
  const reasons = [a, b].map((r) => (r.success ? "success" : r.errorReason));
  assert.ok(reasons.includes("success"));
  assert.ok(reasons.every((r) => r === "success" || r === ERR.settlementInProgress));
});

test("nothing is sent and no record is opened for an invalid check", async () => {
  const { deps, writer, store, chain, queue } = setup();
  chain.balance = 0n;
  const res = await settle(await fixture().request(), deps, queue);

  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.insufficientFunds);
  assert.equal(res.transaction, "");
  assert.equal(writer.sent.length, 0);
  assert.equal(store.records.size, 0);
});

test("if the receipt doesn't arrive in time, 'settlement_pending' + hash is returned, then it completes without resending", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();

  writer.receiptMode = "timeout";
  const pending = await settle(req, deps, queue);
  assert.equal(pending.success, false);
  assert.equal(pending.errorReason, ERR.settlementPending);
  assert.notEqual(pending.transaction, "");

  writer.receiptMode = "auto"; // the transaction got into a block in the meantime
  const done = await settle(req, deps, queue);
  assert.equal(done.success, true);
  assert.equal(done.transaction, pending.transaction);
  assert.equal(writer.sent.length, 1);
});

test("if the transaction reverts on-chain the record becomes 'failed' and the check can be retried", async () => {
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

test("without the expected Transfer event in the receipt it doesn't count as success", async () => {
  const { deps, writer, queue } = setup();
  writer.receiptMode = "no-transfer";
  const res = await settle(await fixture().request(), deps, queue);
  assert.equal(res.errorReason, ERR.transferEventMismatch);
});

test("if sending fails the record becomes 'failed'", async () => {
  const { deps, writer, store, queue } = setup();
  writer.sendError = new Error("RPC connection dropped");
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  const { from, nonce } = req.paymentPayload.payload.authorization;

  assert.equal(res.errorReason, ERR.unexpectedSettle);
  assert.match(res.errorMessage ?? "", /dropped/);
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");
});

test("a balance revert while sending is reported as insufficient_funds (race between concurrent checks)", async () => {
  const { deps, writer } = setup();
  writer.sendError = new Error('The contract function "transferWithAuthorization" reverted with the following reason:\nERC20: transfer amount exceeds balance');
  const res = await settle(await fixture().request(), deps);
  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.insufficientFunds);
});

test("SendQueue runs jobs in order without overlap, and an error doesn't break the chain", async () => {
  const queue = new SendQueue();
  const log: string[] = [];
  const job = (name: string, ms: number, fail = false) => () =>
    new Promise<string>((resolve, reject) => {
      log.push(`${name}:start`);
      setTimeout(() => {
        log.push(`${name}:end`);
        fail ? reject(new Error(name)) : resolve(name);
      }, ms);
    });

  const results = await Promise.allSettled([queue.run(job("a", 15)), queue.run(job("b", 5, true)), queue.run(job("c", 1))]);
  assert.deepEqual(log, ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
});
