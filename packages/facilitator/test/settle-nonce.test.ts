// A check waits its turn in the send queue: its own nonce is read again right before sending. Used or cancelled meanwhile = nothing
// is sent, unless the transaction that used it is our own from an earlier attempt.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, Hex } from "viem";
import { ERR, type FacilitatorRequest } from "@allotrxyz/shared";
import { settle, SendQueue, type SettleDeps } from "../src/settle.ts";
import { MemorySettlementStore } from "../src/memory-store.ts";
import { settlementKey } from "../src/ports.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "./helpers.ts";

const HASH: Hex = `0x${"1".padStart(64, "0")}`;
const STRANGER = "0x00000000000000000000000000000000000000AA" as Address;

function setup() {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const store = new MemorySettlementStore();
  const queue = new SendQueue();
  const deps: SettleDeps = { chain, writer, store, networks, now, receiptTimeoutMs: 20, recoverPollMs: 1 };
  return { chain, writer, store, deps, queue };
}
type Setup = ReturnType<typeof setup>;
const authOf = (req: FacilitatorRequest) => req.paymentPayload.payload.authorization;
const nonceKey = (req: FacilitatorRequest) => `${authOf(req).from.toLowerCase()}:${authOf(req).nonce}`;
const recordOf = (s: Setup, req: FacilitatorRequest) => s.store.get(settlementKey(authOf(req).from, authOf(req).nonce));

/** Settles while something else is being sent; `meanwhile` runs once the check is waiting in the queue. */
async function whileWaiting(s: Setup, req: FacilitatorRequest, meanwhile: () => unknown, owner?: string) {
  let next!: () => void;
  const busy = s.queue.run(() => new Promise<void>((r) => (next = r)));
  const answer = settle(req, s.deps, s.queue, owner);
  while ((await recordOf(s, req))?.status !== "submitting") await new Promise((r) => setTimeout(r, 1));
  await meanwhile();
  next();
  await busy;
  return answer;
}

/** An earlier attempt at this check that ended as "failed". */
async function failedBefore(s: Setup, req: FacilitatorRequest) {
  s.writer.sendError = new Error("execution reverted");
  assert.equal((await settle(req, s.deps, s.queue)).success, false);
  assert.equal((await recordOf(s, req))?.status, "failed");
  s.writer.sendError = null;
}

/** The chain mines a transaction that carries this check (sent by the wallet in `s.writer.sender`). */
function mined(s: Setup, req: FacilitatorRequest) {
  const a = authOf(req);
  s.writer.sent.push({ asset: req.paymentRequirements.asset as Address, auth: { from: a.from as Address, to: a.to as Address, value: BigInt(a.value), validAfter: 0n, validBefore: 0n, nonce: a.nonce as Hex }, signature: "0x" });
  s.chain.usedNonces.add(nonceKey(req));
  s.chain.usedIn.set(nonceKey(req), `0x${s.writer.sent.length.toString(16).padStart(64, "0")}`);
}

test("a check whose nonce is used while it waits isn't sent: the nonce-used code, the record failed, nothing stays reserved", async () => {
  const s = setup();
  const req = await fixture().request();
  const res = await whileWaiting(s, req, () => s.chain.usedNonces.add(nonceKey(req)), "account:a");
  assert.deepEqual([res.success, res.errorReason, res.transaction], [false, ERR.nonceUsed, ""]);
  assert.equal(s.writer.sent.length, 0);
  assert.equal(s.queue.inFlight.size, 0);
  const rec = await recordOf(s, req);
  assert.deepEqual([rec?.status, rec?.errorReason, rec?.txHash], ["failed", ERR.nonceUsed, undefined]);
  assert.equal((await settle(req, s.deps, s.queue)).errorReason, ERR.nonceUsed); // asked again: the same answer
});

test("used, and the balance gone too: the nonce is the reason given", async () => {
  const s = setup();
  const req = await fixture().request();
  const res = await whileWaiting(s, req, () => (s.chain.usedNonces.add(nonceKey(req)), (s.chain.balance = 0n)));
  assert.equal(res.errorReason, ERR.nonceUsed);
});

test("many checks waiting when their nonces are used: only the one already on its way is sent", async () => {
  const s = setup();
  const f = fixture();
  const reqs = await Promise.all(Array.from({ length: 50 }, () => f.request()));
  const send = s.writer.sendTransfer.bind(s.writer);
  s.writer.receiptMode = "reverted";
  s.writer.sendTransfer = async (...args) => {
    for (const r of reqs) s.chain.usedNonces.add(nonceKey(r)); // used while the first one is being sent
    return send(...args);
  };
  const out = await Promise.all(reqs.map((r) => settle(r, s.deps, s.queue)));
  assert.equal(s.writer.sent.length, 1);
  assert.equal(out.filter((r) => r.errorReason === ERR.nonceUsed).length, 49);
  assert.equal(out.filter((r) => r.errorReason === ERR.txFailed).length, 1);
  assert.equal(s.queue.inFlight.size, 0);
});

test("our own transaction from an earlier attempt is mined while the check waits: success with that transaction, once", async () => {
  const s = setup();
  const req = await fixture().request();
  await failedBefore(s, req);
  const res = await whileWaiting(s, req, () => mined(s, req), "account:a");
  assert.deepEqual([res.success, res.transaction], [true, HASH]);
  assert.equal(s.writer.sent.length, 1); // nothing new
  assert.equal((await recordOf(s, req))?.status, "success");
  assert.equal((await settle(req, s.deps, s.queue, "account:a")).errorReason, ERR.duplicateSettlement);
});

test("the log of our own transaction shows up a moment later than the used nonce: still a success", async () => {
  const s = setup();
  const req = await fixture().request();
  await failedBefore(s, req);
  const find = s.chain.findAuthorizationUsed.bind(s.chain);
  let looks = 0;
  s.chain.findAuthorizationUsed = async (...args) => (++looks === 1 ? null : find(...args));
  assert.equal((await whileWaiting(s, req, () => mined(s, req))).success, true);
});

test("used by a transaction somebody else sent: never our success, with or without an earlier attempt", async () => {
  for (const before of [false, true]) {
    const s = setup();
    s.writer.sender = STRANGER;
    const req = await fixture().request();
    if (before) await failedBefore(s, req);
    const res = await whileWaiting(s, req, () => mined(s, req));
    assert.deepEqual([res.success, res.errorReason], [false, ERR.nonceUsed]);
    assert.equal((await recordOf(s, req))?.status, "failed");
  }
});

test("the nonce used without a transfer after a failed attempt: refused and failed, not left open", async () => {
  const s = setup();
  const req = await fixture().request();
  await failedBefore(s, req);
  const res = await whileWaiting(s, req, () => s.chain.usedNonces.add(nonceKey(req)));
  assert.equal(res.errorReason, ERR.nonceUsed);
  assert.equal((await recordOf(s, req))?.status, "failed");
});

test("after an earlier attempt, a log search that fails isn't a refusal: in progress, and the next request finds the transaction", async () => {
  const s = setup();
  const req = await fixture().request();
  await failedBefore(s, req);
  const find = s.chain.findAuthorizationUsed.bind(s.chain);
  s.chain.findAuthorizationUsed = async () => Promise.reject(new Error("rpc down"));
  const res = await whileWaiting(s, req, () => mined(s, req));
  assert.equal(res.errorReason, ERR.settlementInProgress);
  assert.equal((await recordOf(s, req))?.status, "pending");
  s.chain.findAuthorizationUsed = find;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
  assert.equal(s.writer.sent.length, 1);
});

test("a copy of the check found the transaction first: this request is the duplicate, the record keeps its success", async () => {
  const s = setup();
  const req = await fixture().request();
  const res = await whileWaiting(s, req, async () => {
    mined(s, req);
    assert.equal((await settle(req, { ...s.deps, staleAfterSeconds: 0 }, s.queue)).success, true);
  });
  assert.deepEqual([res.success, res.errorReason, res.transaction], [false, ERR.duplicateSettlement, HASH]);
  assert.equal((await recordOf(s, req))?.status, "success");
});

test("a send whose outcome is unknown, then the same check again: found on-chain, sent once, one success", async () => {
  const s = setup();
  const req = await fixture().request();
  s.writer.sendError = new Error("The request took too long to respond.");
  s.writer.sendErrorAfterBroadcast = true;
  const find = s.chain.findAuthorizationUsed.bind(s.chain);
  s.chain.findAuthorizationUsed = async () => null; // not visible yet
  s.writer.receiptMode = "timeout";
  const first = await settle(req, s.deps, s.queue);
  assert.deepEqual([first.errorReason, first.transaction], [ERR.settlementPending, `0x${"1".padStart(64, "0")}`]);
  s.writer.receiptMode = "auto";
  s.chain.findAuthorizationUsed = find;
  s.writer.sendError = null;
  const out = await Promise.all([settle(req, s.deps, s.queue), settle(req, s.deps, s.queue)]);
  assert.deepEqual(out.map((r) => r.success || r.errorReason).sort(), [ERR.duplicateSettlement, true].sort());
  assert.equal(s.writer.sent.length, 1);
});

test("the nonce can't be read right before sending: nothing is sent, nothing stays reserved, and the same check settles later", async () => {
  const s = setup();
  const req = await fixture().request();
  const read = s.chain.authorizationState.bind(s.chain);
  const res = await whileWaiting(s, req, () => (s.chain.authorizationState = async () => Promise.reject(new Error("HTTP request failed."))));
  assert.deepEqual([res.success, res.errorReason, res.transaction], [false, ERR.unexpectedSettle, ""]);
  assert.equal(s.writer.sent.length, 0);
  assert.equal(s.queue.inFlight.size, 0);
  assert.equal((await recordOf(s, req))?.status, "failed");
  s.chain.authorizationState = read;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
});

test("an ordinary settlement reads its nonce together with the balance, not one after the other", async () => {
  const s = setup();
  const seen: string[] = [];
  const state = s.chain.authorizationState.bind(s.chain);
  s.chain.authorizationState = async (...a) => (seen.push("nonce"), await new Promise((r) => setTimeout(r, 5)), seen.push("nonce read"), state(...a));
  s.chain.balanceOf = async () => (seen.push("balance"), 1_000_000n);
  assert.equal((await settle(await fixture().request(), s.deps, s.queue)).success, true);
  assert.deepEqual(seen, ["nonce", "balance", "nonce read", "nonce", "balance", "nonce read"]); // verification, then right before sending
});
