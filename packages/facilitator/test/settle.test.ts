// /settle: double submission, half-finished transaction and ordering scenarios.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { ERR } from "@allotrxyz/shared";
import { settle, SendQueue, type SettleDeps } from "../src/settle.ts";
import { TillBusy } from "../src/tills.ts";
import { verify } from "../src/verify.ts";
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

test("if the same check comes again no new transaction is sent and only the first request gets success (no double delivery)", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();
  const first = await settle(req, deps, queue);
  const second = await settle(req, deps, queue);

  assert.equal(writer.sent.length, 1);
  assert.equal(first.success, true);
  assert.equal(second.success, false);
  assert.equal(second.errorReason, ERR.duplicateSettlement);
  assert.equal(second.transaction, first.transaction); // the hash is still reported
});

test("a duplicate with different terms or a forged signature learns nothing and gets no success", async () => {
  const { deps, queue } = setup();
  const f = fixture();
  const req = await f.request();
  assert.equal((await settle(req, deps, queue)).success, true);

  // same payer + nonce, but a signature that isn't the payer's (another key signs the same check)
  const other = fixture();
  const auth = req.paymentPayload.payload.authorization;
  const forged = await other.request({ auth: { ...auth, to: f.payTo }, requirements: { payTo: f.payTo } });
  forged.paymentPayload.payload.authorization.from = auth.from;
  const res = await settle(forged, deps, queue);
  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.duplicateSettlement);
  assert.equal(res.transaction, "");
  assert.match(res.errorMessage ?? "", /signature/);
});

test("after settlement_pending, retries of the same check: exactly one gets the final success", async () => {
  const { deps, writer, queue } = setup();
  const req = await fixture().request();
  writer.receiptMode = "timeout";
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.settlementPending);

  writer.receiptMode = "auto";
  const results = await Promise.all([settle(req, deps, queue), settle(req, deps, queue), settle(req, deps, queue)]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.ok(results.filter((r) => !r.success).every((r) => r.errorReason === ERR.duplicateSettlement));
  assert.equal(writer.sent.length, 1);
});

test("the SQLite store's transition is a compare-and-set", async () => {
  const { SqliteSettlementStore } = await import("../src/sqlite-store.ts");
  const store = new SqliteSettlementStore(":memory:");
  const rec = { key: "k", network: "n", payer: "0x0000000000000000000000000000000000000001", payTo: "0x0000000000000000000000000000000000000002", asset: "0x0000000000000000000000000000000000000003", amount: "1", status: "pending" } as const;
  assert.equal(await store.claim({ ...rec }), true);
  assert.equal(await store.transition("k", "pending", { status: "success" }), true);
  assert.equal(await store.transition("k", "pending", { status: "success" }), false);
  assert.equal((await store.get("k"))?.status, "success");
  store.close();
});

test("the SQLite store: re-claiming a failed check takes the new terms (payTo, amount), never a live one", async () => {
  const { SqliteSettlementStore } = await import("../src/sqlite-store.ts");
  const store = new SqliteSettlementStore(":memory:");
  const rec = { key: "k", network: "n", payer: "0x0000000000000000000000000000000000000001", payTo: "0x0000000000000000000000000000000000000002", asset: "0x0000000000000000000000000000000000000003", amount: "1", status: "submitting" } as const;
  assert.equal(await store.claim({ ...rec }), true);
  await store.update("k", { status: "failed", errorReason: "x" });
  const again = { ...rec, payTo: "0x0000000000000000000000000000000000000004", amount: "7" } as const;
  assert.equal(await store.claim(again), true);
  const got = await store.get("k");
  assert.equal(got?.payTo, again.payTo);
  assert.equal(got?.amount, "7");
  assert.equal(got?.status, "submitting");
  assert.equal(await store.claim({ ...rec }), false); // not failed any more: the terms stay
  assert.equal((await store.get("k"))?.amount, "7");
  store.close();
});

test("if the same check comes twice AT THE SAME TIME only one transaction is sent", async () => {
  const { deps, writer, queue } = setup();
  writer.sendDelayMs = 20; // let the second request arrive while sending
  const req = await fixture().request();
  const [a, b] = await Promise.all([settle(req, deps, queue), settle(req, deps, queue)]);

  assert.equal(writer.sent.length, 1);
  const reasons = [a, b].map((r) => (r.success ? "success" : r.errorReason));
  assert.ok(reasons.includes("success"));
  assert.ok(reasons.every((r) => r === "success" || r === ERR.settlementInProgress || r === ERR.duplicateSettlement));
  assert.equal(reasons.filter((r) => r === "success").length, 1);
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

test("if sending fails before the broadcast the record becomes 'failed'", async () => {
  const { deps, writer, store, queue } = setup();
  writer.sendError = new Error("execution reverted: FiatTokenV2: invalid signature");
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  const { from, nonce } = req.paymentPayload.payload.authorization;

  assert.equal(res.errorReason, ERR.unexpectedSettle);
  assert.match(res.errorMessage ?? "", /reverted/);
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");
  assert.equal(queue.inFlight.size, 0);
});

test("no ETH for the gas in our own wallet: the facilitator's code, not the payer's insufficient_funds; the same check settles once there is gas", async () => {
  for (const text of ["insufficient funds for gas * price + value: balance 0, tx cost 21000", "The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account."]) {
    const { deps, writer, queue } = setup();
    writer.sendError = new Error("send failed", { cause: new Error(text) });
    const req = await fixture().request();
    const res = await settle(req, deps, queue);
    assert.equal(res.errorReason, "invalid_exact_evm_facilitator_insufficient_balance");
    assert.match(res.errorMessage ?? "", /payment itself is valid/);
    assert.equal(queue.inFlight.size, 0);
    writer.sendError = null;
    assert.equal((await settle(req, deps, queue)).success, true);
  }
  // The payer's own token balance is still the payer's problem
  const { deps, writer, queue } = setup();
  writer.sendError = new Error("execution reverted: ERC20: transfer amount exceeds balance");
  assert.equal((await settle(await fixture().request(), deps, queue)).errorReason, ERR.insufficientFunds);
});

test("a send error with an unknown outcome: the transaction was mined anyway, so it's found on-chain and reported as success", async () => {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const store = new MemorySettlementStore();
  const queue = new SendQueue();
  const deps: SettleDeps = { chain, writer, store, networks, now, receiptTimeoutMs: 50, recoverPollMs: 5 };
  writer.sendError = new Error("The request took too long to respond.");
  writer.sendErrorAfterBroadcast = true;
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  const { from, nonce } = req.paymentPayload.payload.authorization;

  assert.equal(res.success, true);
  assert.equal(res.transaction, `0x${"1".padStart(64, "0")}`);
  const rec = await store.get(settlementKey(from, nonce));
  assert.equal(rec?.status, "success");
  assert.equal(rec?.txHash, res.transaction);
  assert.equal(queue.inFlight.size, 0);
  // A repeat is a duplicate, like after any success
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.duplicateSettlement);
  assert.equal(writer.sent.length, 1);
});

test("a send error with an unknown outcome is never 'failed': pending with its hash, not sent again, the money stays promised, and it completes once the chain shows the transfer", async () => {
  const { deps, writer, chain, store, queue } = setup();
  Object.assign(deps, { receiptTimeoutMs: 20, recoverPollMs: 5 });
  chain.balance = 15_000n;
  writer.sendError = new Error("RPC connection dropped");
  const f = fixture();
  const req = await f.request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  const first = await settle(req, deps, queue);
  assert.equal(first.success, false);
  assert.equal(first.errorReason, ERR.settlementPending);
  assert.equal(first.transaction, `0x${"1".padStart(64, "0")}`); // signed, and saved before it was sent
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "pending");
  assert.equal(queue.inFlight.size, 1);

  writer.sendError = null;
  // Another check from the same payer doesn't fit next to the promised one
  assert.equal((await settle(await f.request(), deps, queue)).errorReason, ERR.insufficientFunds);
  // The same check again: nothing is sent a second time while the outcome is unknown
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.settlementPending);
  assert.equal(writer.sent.length, 0);

  // A used nonce alone isn't proof of payment (cancelAuthorization uses it too): still pending, never success
  chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
  const noLog = await settle(req, deps, queue);
  assert.equal(noLog.success, false);
  assert.equal(noLog.errorReason, ERR.settlementPending);

  // The token's AuthorizationUsed log points at the transaction: its receipt is checked and exactly one request gets success
  const sentAuth = { from, to: f.payTo, value: 10_000n, validAfter: 0n, validBefore: 0n, nonce };
  writer.sent.push({ asset: req.paymentRequirements.asset as `0x${string}`, auth: sentAuth, signature: "0x" });
  chain.usedIn.set(`${from.toLowerCase()}:${nonce}`, `0x${"1".padStart(64, "0")}`);
  const results = await Promise.all([settle(req, deps, queue), settle(req, deps, queue)]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(results.find((r) => r.success)!.transaction, `0x${"1".padStart(64, "0")}`);
  assert.equal(queue.inFlight.size, 0);
});

test("while a send's outcome is unknown, a transaction somebody else sent with the check is never our success, and one transfer never counts for two checks", async () => {
  const { deps, writer, chain, store, queue } = setup();
  Object.assign(deps, { receiptTimeoutMs: 20, recoverPollMs: 5 });
  writer.sendError = new Error("RPC connection dropped"); // signed, never sent
  const f = fixture();
  const reqs = [await f.request(), await f.request()];
  for (const r of reqs) assert.equal((await settle(r, deps, queue)).errorReason, ERR.settlementPending);
  // One transaction from elsewhere uses both checks and moves the money once
  const theirs: Hex = `0x${"f".padStart(64, "0")}`;
  let readable = false;
  writer.waitForReceipt = async (_asset, hash) => hash !== theirs || !readable ? null
    : { status: "success", sender: "0x00000000000000000000000000000000000000AA", transfers: [{ from: f.payer.address, to: f.payTo, value: 10_000n }] };
  for (const r of reqs) {
    const { from, nonce } = r.paymentPayload.payload.authorization;
    chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
    chain.usedIn.set(`${from.toLowerCase()}:${nonce}`, theirs);
  }
  // As long as that transaction can't be read, nothing is decided
  for (const r of reqs) assert.equal((await settle(r, deps, queue)).errorReason, ERR.settlementPending);
  readable = true;
  for (const r of reqs) {
    const res = await settle(r, deps, queue);
    assert.deepEqual([res.success, res.errorReason], [false, ERR.nonceUsed]);
    const { from, nonce } = r.paymentPayload.payload.authorization;
    assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");
    assert.equal((await settle(r, deps, queue)).success, false);
  }
  assert.equal(queue.inFlight.size, 0);
});

test("a send with an unknown outcome whose check expires unused becomes 'failed'", async () => {
  const { deps, writer, store, queue } = setup();
  let t = now();
  Object.assign(deps, { now: () => t, receiptTimeoutMs: 0 });
  writer.sendError = new Error("socket hang up");
  const req = await fixture().request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.settlementPending);
  t += 60 + 30; // past validBefore, inside the margin for a lagging node
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.settlementPending);
  t += 60;
  const res = await settle(req, deps, queue);
  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.validBefore);
  assert.equal((await store.get(settlementKey(from, nonce)))?.status, "failed");
  assert.equal(queue.inFlight.size, 0);
});

test("a record left 'submitting' (the process stopped mid-send) is looked up on-chain once it's old enough", async () => {
  const { deps, writer, chain, store, queue } = setup();
  const f = fixture();
  const req = await f.request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  const key = settlementKey(from, nonce);
  await store.claim({ key, network: req.paymentRequirements.network, payer: f.payer.address, payTo: f.payTo, asset: req.paymentRequirements.asset as `0x${string}`, amount: "10000", status: "submitting" });
  // The transaction did go out before the process stopped
  writer.sent.push({ asset: req.paymentRequirements.asset as `0x${string}`, auth: { from: f.payer.address, to: f.payTo, value: 10_000n, validAfter: 0n, validBefore: 0n, nonce }, signature: "0x" });
  chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
  chain.usedIn.set(`${from.toLowerCase()}:${nonce}`, `0x${"1".padStart(64, "0")}`);

  // Fresh: another request may be sending it right now
  assert.equal((await settle(req, deps, queue)).errorReason, ERR.settlementInProgress);
  assert.equal((await store.get(key))?.status, "submitting");

  const res = await settle(req, { ...deps, staleAfterSeconds: 0 }, queue);
  assert.equal(res.success, true);
  assert.equal(res.transaction, `0x${"1".padStart(64, "0")}`);
  assert.equal((await store.get(key))?.status, "success");
  assert.equal(writer.sent.length, 1); // nothing new was sent
});

test("a stale 'submitting' record that was never sent stays claimed while the check is valid, then fails once it expires unused", async () => {
  const { deps, writer, store, queue } = setup();
  let t = now();
  const stale: SettleDeps = { ...deps, now: () => t, staleAfterSeconds: 0 };
  const f = fixture();
  const req = await f.request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  const key = settlementKey(from, nonce);
  await store.claim({ key, network: req.paymentRequirements.network, payer: f.payer.address, payTo: f.payTo, asset: req.paymentRequirements.asset as `0x${string}`, amount: "10000", status: "submitting" });
  assert.equal((await settle(req, stale, queue)).errorReason, ERR.settlementInProgress);
  t += 200;
  assert.equal((await settle(req, stale, queue)).errorReason, ERR.validBefore);
  assert.equal((await store.get(key))?.status, "failed");
  assert.equal(writer.sent.length, 0);
});

test("a request that finishes sending after the record was already recovered can't produce a second success", async () => {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const store = new MemorySettlementStore();
  const queue = new SendQueue();
  const deps: SettleDeps = { chain, writer, store, networks, now, staleAfterSeconds: 0 };
  writer.sendDelayMs = 30;
  const req = await fixture().request();
  const slow = settle(req, deps, queue);
  await new Promise((r) => setTimeout(r, 60)); // sent and mined; the slow request is past the send by now
  const results = [await slow, await settle(req, deps, queue)];
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(writer.sent.length, 1);
});

test("a request that gives up late doesn't turn a payment another request found on the chain into a failed one", async () => {
  const { deps, writer, chain, store, queue } = setup();
  const req = await fixture().request();
  const { from, to, value, nonce } = req.paymentPayload.payload.authorization;
  const key = settlementKey(from, nonce);
  let giveUp!: (e: Error) => void;
  const tills = { addresses: [], ordinary: () => () => {}, pay: () => new Promise<never>((_, reject) => (giveUp = reject)) };
  const late = settle(req, { ...deps, tills }, queue);
  while (!giveUp) await new Promise((r) => setTimeout(r, 1));
  // Its transaction is on the chain all the same, and a copy of the check, handed in again, finds it
  writer.sent.push({ asset: req.paymentRequirements.asset as Hex, auth: { from: from as Hex, to: to as Hex, value: BigInt(value), validAfter: 0n, validBefore: 0n, nonce: nonce as Hex }, signature: "0x" });
  chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
  chain.usedIn.set(`${from.toLowerCase()}:${nonce}`, `0x${"1".padStart(64, "0")}`);
  assert.equal((await settle(req, { ...deps, staleAfterSeconds: 0 }, queue)).success, true);
  giveUp(new TillBusy("all sender wallets are busy; nothing was sent"));
  assert.equal((await late).errorReason, ERR.duplicateSettlement);
  assert.equal((await store.get(key))?.status, "success");
});

test("a check left pending is dropped from the payer's promised money at its validBefore, even if that payer never settles again", async (t) => {
  const { deps, writer, queue } = setup();
  writer.receiptMode = "timeout";
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal((await settle(await fixture().request(), deps, queue)).errorReason, ERR.settlementPending);
  assert.equal(queue.inFlight.size, 1);
  t.mock.timers.tick(59_000);
  assert.equal(queue.inFlight.size, 1);
  t.mock.timers.tick(3_000); // validBefore = now + 60 s
  assert.equal(queue.inFlight.size, 0);
});

test("a balance revert while sending is reported as insufficient_funds (race between concurrent checks)", async () => {
  const { deps, writer } = setup();
  writer.sendError = new Error('The contract function "transferWithAuthorization" reverted with the following reason:\nERC20: transfer amount exceeds balance');
  const res = await settle(await fixture().request(), deps);
  assert.equal(res.success, false);
  assert.equal(res.errorReason, ERR.insufficientFunds);
});

test("checks from one payer arriving together: only what the balance covers is sent; the rest is refused before any gas is spent", async () => {
  const { deps, writer, chain, queue } = setup();
  chain.balance = 15_000n; // covers one 0.01 check, not two
  writer.sendDelayMs = 20;
  const f = fixture();
  const [a, b] = await Promise.all([settle(await f.request(), deps, queue), settle(await f.request(), deps, queue)]);
  assert.equal(writer.sent.length, 1);
  assert.deepEqual([a, b].map((r) => (r.success ? "success" : r.errorReason)).sort(), ["insufficient_funds", "success"].sort());
  assert.equal(queue.inFlight.size, 0); // nothing stays reserved once both are done
  // Afterwards a new check is judged against the chain again (the fake balance didn't drop, so it goes through).
  assert.equal((await settle(await f.request(), deps, queue)).success, true);
});

test("a check still pending after the receipt timeout stays promised until its nonce is used; then the next check is judged on the new balance", async () => {
  const { deps, writer, chain, queue } = setup();
  chain.balance = 15_000n;
  writer.receiptMode = "timeout";
  const f = fixture();
  const first = await f.request();
  assert.equal((await settle(first, deps, queue)).errorReason, ERR.settlementPending);
  writer.receiptMode = "auto";
  // Not mined yet: its 0.01 is still promised, a second 0.01 doesn't fit in 0.015
  assert.equal((await settle(await f.request(), deps, queue)).errorReason, ERR.insufficientFunds);
  // Mined: the balance dropped and the nonce is used, so it no longer counts twice (before, this was refused by mistake)
  const a = first.paymentPayload.payload.authorization;
  chain.usedNonces.add(`${a.from.toLowerCase()}:${a.nonce}`);
  chain.balance = 12_000n;
  assert.equal((await settle(await f.request(), deps, queue)).success, true);
  assert.equal(queue.inFlight.size, 0);
});

test("a database error after sending: the answer has the hash, and asking again finds the payment, once", async () => {
  const { deps, writer, store, queue } = setup();
  const transition = store.transition.bind(store);
  store.transition = async (key, from, patch, ...rest) => {
    if (patch.status) throw new Error("database is locked"); // saving the hash still worked
    return transition(key, from, patch, ...rest);
  };
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  assert.deepEqual([res.success, res.errorReason, res.transaction], [false, ERR.settlementPending, `0x${"1".padStart(64, "0")}`]);
  store.transition = transition;
  const later = await Promise.all([1, 2].map(() => settle(req, { ...deps, staleAfterSeconds: 0 }, queue)));
  assert.equal(later.filter((x) => x.success).length, 1);
  assert.equal(writer.sent.length, 1);
  assert.equal(queue.inFlight.size, 0);
});

test("a transaction whose hash can't be saved isn't sent", async () => {
  const { deps, writer, store, queue } = setup();
  const transition = store.transition.bind(store);
  store.transition = async () => { throw new Error("disk full"); };
  const req = await fixture().request();
  const res = await settle(req, deps, queue);
  assert.deepEqual([res.errorReason, res.transaction, writer.sent.length, queue.inFlight.size], [ERR.unexpectedSettle, "", 0, 0]);
  store.transition = transition;
  assert.equal((await settle(req, deps, queue)).success, true);
});

test("the chain can't be read while verifying: a code of its own, nothing recorded, and the same check settles later", async () => {
  const { deps, writer, chain, store, queue } = setup();
  const req = await fixture().request();
  const { balanceOf, simulateTransfer } = chain;
  for (const broken of ["balanceOf", "simulateTransfer"] as const) {
    chain[broken] = async () => { throw new Error("HTTP request failed."); };
    assert.equal((await verify(req, deps)).invalidReason, ERR.unexpectedVerify);
    assert.equal((await settle(req, deps, queue)).errorReason, ERR.unexpectedSettle);
    Object.assign(chain, { balanceOf, simulateTransfer });
  }
  assert.equal(store.records.size, 0);
  assert.equal((await settle(req, deps, queue)).success, true);
  assert.equal(writer.sent.length, 1);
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
