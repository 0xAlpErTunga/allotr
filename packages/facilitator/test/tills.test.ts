// The tills: who goes when, what an outcome means, and that a buyer who makes payments fail holds up nobody else.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, numberToHex, type Address, type Hex } from "viem";
import { ERR, type FacilitatorRequest } from "@allotrxyz/shared";
import { createFacilitator } from "../src/index.ts";
import { settle, SendQueue, type SettleDeps } from "../src/settle.ts";
import { MemorySettlementStore } from "../src/memory-store.ts";
import { settlementKey } from "../src/ports.ts";
import { LossBudget } from "../src/loss-budget.ts";
import { PaymentFault, TillBusy, TillNotSent, TillRefused, TillReverted, Tills, TillUnknown, TillVoid, type TillChain, type TillJob, type TillOptions, type TillTx } from "../src/tills.ts";
import { FakeChain, FakeWriter, fixture, networks, now, randomNonce, ASSET } from "./helpers.ts";

const address = (n: number) => getAddress(numberToHex(n, { size: 20 }));
const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

/** Sent transactions wait until the test says what became of them (or `auto` answers at once). */
class FakeTills implements TillChain {
  addresses: Address[];
  on = true;
  plain = false;
  auto: ((tx: TillTx) => "paid" | "reverted" | "void" | Error) | null = () => "paid";
  refuse: ((tx: TillTx) => Error | null) | null = null;
  sent: TillTx[] = [];
  numbers = new Map<TillTx, number>(); // signed ones, by the hash they got
  open: { tx: TillTx; end: (o: "paid" | "reverted" | "void") => void }[] = [];
  payerNonce = 0;
  payerHasCode = false;
  includes = true; // does the builder include transactions with conditions?
  probes = 0;
  rechecks = 0;
  refills = 0;
  constructor(count: number) {
    this.addresses = Array.from({ length: count }, (_, i) => address(0x1000 + i));
  }
  ready = () => this.on;
  recheck = () => void this.rechecks++;
  refill = () => void this.refills++;
  look = async () => ({ head: 100n, baseFee: 5_000_000n, payerNonce: this.payerNonce, payerHasCode: this.payerHasCode });
  probe = async () => (this.probes++, this.includes);
  nonce = async (till: number) => 1000 * till;
  async send(tx: TillTx, onSigned: (h: Hex) => void | Promise<void>) {
    this.numbers.set(tx, this.numbers.size + 1);
    await onSigned(numberToHex(this.numbers.get(tx)!, { size: 32 }));
    const no = this.refuse?.(tx);
    if (no) throw no;
    this.sent.push(tx);
  }
  async outcome(tx: TillTx) {
    if (this.auto) {
      const o = this.auto(tx);
      if (o instanceof Error) throw o;
      return o;
    }
    return new Promise<"paid" | "reverted" | "void">((end) => this.open.push({ tx, end }));
  }
}

function setup(count: number, o: Partial<TillOptions> = {}, plain = false) {
  const chain = new FakeTills(count);
  chain.plain = plain;
  const lines: string[] = [];
  const tills = new Tills({ chain, overflowAfterMs: 20, maxWaitMs: 200, log: (l) => lines.push(l), ...o });
  tills.setFunded(chain.addresses.map(() => true));
  const job = (payer: number, more: Partial<TillJob> = {}): TillJob => ({
    payer: address(payer), asset: ASSET, signature: "0x", check: async () => {},
    auth: { from: address(payer), to: address(9), value: 1n, validAfter: 0n, validBefore: 10n ** 12n, nonce: randomNonce() }, ...more,
  });
  return { chain, tills, job, lines };
}

test("every wallet carries one payment at a time and counts its own nonce", async () => {
  const { chain, tills, job } = setup(3);
  chain.auto = null;
  const all = [1, 2, 3, 4].map((p) => tills.pay(job(p)));
  await tick();
  assert.deepEqual(chain.sent.map((t) => [t.till, t.nonce]), [[0, 0], [1, 1000], [2, 2000]]);
  chain.open[1]!.end("paid");
  await tick();
  assert.deepEqual(chain.sent.slice(3).map((t) => [t.till, t.nonce]), [[1, 1001]]); // the freed wallet takes the one that waited
  for (const i of [0, 2, 3]) chain.open[i]!.end("paid");
  assert.ok((await Promise.all(all)).every((r) => r.kind === "mined"));
  assert.deepEqual(tills.status(), { total: 3, inService: 3, free: 3, waiting: 0, protected: true });
});

test("a payment that is never included leaves the nonce to the next one", async () => {
  const { chain, tills, job } = setup(1);
  chain.auto = () => "void";
  let good = true;
  const bad = tills.pay(job(1, { check: async () => { if (!good) throw new PaymentFault("gone"); good = false; } }));
  await assert.rejects(bad, TillVoid);
  chain.auto = () => "paid";
  await tills.pay(job(2));
  assert.deepEqual(chain.sent.map((t) => t.nonce), [0, 0]);
});

test("a buyer's places grow with what went through: 10, then 20, then 40; the rest waits and isn't refused", async () => {
  const { chain, tills, job } = setup(200, { maxWaitMs: 5_000 });
  chain.auto = null;
  const all = Array.from({ length: 100 }, () => tills.pay(job(1)));
  const waves: number[] = [];
  while (chain.sent.length < 100 || chain.open.length) {
    await tick();
    waves.push(chain.open.length);
    chain.open.splice(0).forEach((x) => x.end("paid"));
  }
  assert.deepEqual(waves.filter(Boolean), [10, 20, 40, 30]);
  assert.ok((await Promise.all(all)).every((r) => r.kind === "mined"));
});

test("after a payment it made fail a buyer goes one by one for a while, and never the ordinary way", async () => {
  let t = 0;
  const { chain, tills, job } = setup(50, { now: () => t });
  chain.auto = () => "reverted";
  await tills.pay(job(1));
  chain.auto = null;
  const all = Array.from({ length: 5 }, () => tills.pay(job(1)));
  await tick();
  assert.equal(chain.open.length, 1);
  chain.on = false;
  await assert.rejects(tills.pay(job(1)), TillBusy);
  assert.deepEqual(await tills.pay(job(2)), { kind: "ordinary" });
  chain.on = true;
  t = 601_000;
  chain.open[0]!.end("paid");
  await tick();
  assert.equal(chain.open.length, 5); // the time is over
  chain.open.forEach((x) => x.end("paid"));
  await Promise.all(all);
});

test("a read that fails after a payment wasn't included isn't the buyer's fault", async () => {
  const { chain, tills, job } = setup(4);
  chain.auto = () => "void";
  let n = 0;
  await assert.rejects(tills.pay(job(1, { check: async () => { if (n++) throw new Error("rpc down"); } })), TillVoid);
  chain.auto = null;
  void tills.pay(job(1)); void tills.pay(job(1));
  await tick();
  assert.equal(chain.open.length, 2);
});

test("with wallets to spare one shop isn't limited; while they are scarce it gets an eighth, and other shops go first", async () => {
  const { chain, tills, job } = setup(16);
  chain.auto = null;
  // One shop, many new buyers: it takes the first half freely, then it's over its eighth.
  for (let p = 1; p <= 30; p++) void tills.pay(job(p, { owner: "a" })).catch(() => {});
  await tick();
  const first = chain.open.length;
  assert.ok(first >= 8 && first <= 9, `${first}`);
  for (const p of [100, 101, 102]) void tills.pay(job(p, { owner: "b" })).catch(() => {});
  await tick();
  assert.equal(chain.open.length, first + 2); // the other shop gets its own eighth at once
  assert.ok(tills.status().free > 0);
  await tick(250); // the ones that wait give up
});

test("while wallets are scarce a new buyer has one place, a known one keeps its own", async () => {
  const { chain, tills, job } = setup(8);
  for (let i = 0; i < 10; i++) await tills.pay(job(1));
  chain.auto = null;
  for (let p = 10; p < 15; p++) void tills.pay(job(p));
  await tick();
  assert.equal(chain.open.length, 5);
  for (let i = 0; i < 2; i++) void tills.pay(job(20)).catch(() => {}); // new: one of them waits
  await tick();
  assert.equal(chain.open.length, 6);
  void tills.pay(job(1)); void tills.pay(job(1));
  await tick();
  assert.equal(chain.open.length, 8);
  await tick(250);
});

test("no wallet free: the ordinary way after a moment, but only while today's loss limit has room; then 'busy'", async () => {
  let room = true;
  const { chain, tills, job, lines } = setup(1, { mayLose: () => room });
  chain.auto = null;
  const first = tills.pay(job(1));
  assert.deepEqual(await tills.pay(job(2)), { kind: "ordinary" });
  room = false;
  await assert.rejects(tills.pay(job(3)), TillBusy);
  await assert.rejects(tills.pay(job(4)), TillBusy);
  assert.equal(lines.filter((l) => l.includes("!!!")).length, 1); // said once an hour
  chain.open[0]!.end("paid");
  await first;
  assert.equal(tills.status().waiting, 0);
});

test("whoever waits because of its own limit doesn't get the ordinary way instead", async () => {
  const { chain, tills, job } = setup(40);
  chain.auto = null;
  const all = Array.from({ length: 11 }, () => tills.pay(job(1)).catch((e) => e));
  assert.ok((await all[10]) instanceof TillBusy);
  assert.equal(chain.open.length, 10);
});

test("a good payment that isn't included is tried again with a higher tip, then goes the ordinary way", async () => {
  const { chain, tills, job } = setup(2);
  chain.auto = () => "void";
  chain.includes = false; // nor is a transaction of our own
  assert.deepEqual(await tills.pay(job(1)), { kind: "ordinary" });
  assert.equal(tills.status().protected, false);
  assert.deepEqual(chain.sent.map((t) => t.fees.maxPriorityFeePerGas), [1_000_000n, 2_000_000n, 4_000_000n]);
  assert.equal(new Set(chain.sent.map((t) => t.nonce)).size, 1);
  assert.equal(chain.rechecks, 1);
});

test("a buyer whose own account keeps moving while its payment waits is held to one by one, not sent the ordinary way", async () => {
  const { chain, tills, job } = setup(4);
  chain.auto = () => (chain.payerNonce++, "void");
  await assert.rejects(tills.pay(job(1)), TillBusy);
  chain.on = false;
  await assert.rejects(tills.pay(job(1)), TillBusy);
});

test("refusals: a stale nonce is read again, an underpriced one costs more, an empty wallet is taken out, anything else trips the breaker", async () => {
  let t = 0;
  const { chain, tills, job } = setup(2, { now: () => t });
  let once = true;
  chain.refuse = () => (once ? ((once = false), new TillRefused("nonce", "nonce too low")) : null);
  assert.equal((await tills.pay(job(1))).kind, "mined");
  once = true;
  chain.refuse = () => (once ? ((once = false), new TillRefused("underpriced", "replacement transaction underpriced")) : null);
  await tills.pay(job(1));
  assert.equal(chain.sent.at(-1)!.fees.maxPriorityFeePerGas, 2_000_000n);
  once = true;
  chain.refuse = () => (once ? ((once = false), new TillRefused("gas", "insufficient funds")) : null);
  assert.equal((await tills.pay(job(1))).kind, "ordinary");
  assert.deepEqual([tills.status().inService, chain.refills], [1, 1]);
  chain.refuse = () => new TillRefused("other", "method not found");
  for (let i = 0; i < 5; i++) assert.equal((await tills.pay(job(1))).kind, "ordinary");
  assert.equal(tills.status().protected, false);
  chain.refuse = null;
  t = 31_000;
  assert.equal((await tills.pay(job(1))).kind, "mined");
});

test("a node that reads late: the last block moves further out until the sending node takes it", async () => {
  const { chain, tills, job } = setup(2);
  chain.refuse = (tx) => (tx.lastBlock < 111n ? new TillRefused("expired", "already expired") : null); // the real head is 110, ours says 100
  assert.equal((await tills.pay(job(1))).kind, "mined");
  assert.equal(chain.sent[0]!.lastBlock, 112n);
  const look = chain.look;
  chain.look = async () => ({ ...(await look()), head: 120n });
  await tills.pay(job(1));
  chain.look = look; // an older answer again
  await tills.pay(job(1));
  assert.deepEqual(chain.sent.slice(1).map((t) => t.lastBlock), [124n, 124n]);
  chain.refuse = () => new TillRefused("expired", "already expired");
  for (let p = 1; p <= 6; p++) await assert.rejects(tills.pay(job(p)), TillBusy);
  assert.equal(tills.status().protected, true); // no reason to send without conditions
});

test("an outcome that can't be read is unknown, never 'nothing sent'; the wallet reads its nonce again", async () => {
  const { chain, tills, job } = setup(1);
  chain.auto = () => new Error("rpc down");
  await assert.rejects(tills.pay(job(1)), TillUnknown);
  let reads = 0;
  chain.nonce = async () => (reads++, 7);
  chain.auto = () => "paid";
  await tills.pay(job(1));
  assert.deepEqual([reads, chain.sent.at(-1)!.nonce], [1, 7]);
});

test("the connection drops while sending: the outcome decides", async () => {
  const { chain, tills, job } = setup(1);
  chain.refuse = () => new Error("socket hang up");
  assert.equal((await tills.pay(job(1))).kind, "mined");
});

test("payments that are never included while our own transaction is: the buyer's doing; protection stays on for everybody else", async () => {
  const { chain, tills, job } = setup(4);
  chain.auto = () => "void";
  for (let p = 1; p <= 8; p++) await assert.rejects(tills.pay(job(p)), TillBusy);
  assert.equal(chain.probes, 1); // one answer holds for a while
  assert.equal(tills.status().protected, true);
  chain.auto = () => "paid";
  assert.equal((await tills.pay(job(50))).kind, "mined");
});

test("a payer whose account has code by now: nothing is sent, and it goes one by one", async () => {
  const { chain, tills, job } = setup(4);
  chain.payerHasCode = true;
  await assert.rejects(tills.pay(job(1)), TillNotSent);
  assert.equal(chain.sent.length, 0);
  chain.on = false;
  await assert.rejects(tills.pay(job(1)), TillBusy); // struck: not the ordinary way either
});

test("whoever got past the conditions stops once the day's limit is used up; others go on", async () => {
  const { chain, tills, job } = setup(4, { mayLose: () => false });
  chain.auto = () => "reverted";
  await tills.pay(job(1));
  await assert.rejects(tills.pay(job(1)), TillBusy);
  assert.equal(chain.sent.length, 1);
  chain.auto = () => "paid";
  assert.equal((await tills.pay(job(2))).kind, "mined");
});

test("nothing was sent when the chain couldn't be read first; the wallet is free again", async () => {
  const { chain, tills, job } = setup(1);
  const look = chain.look;
  chain.look = async () => { throw new Error("rpc down"); };
  await assert.rejects(tills.pay(job(1)), TillNotSent);
  chain.look = look;
  assert.equal((await tills.pay(job(1))).kind, "mined");
});

test("a check somebody else used isn't held against the buyer, until it keeps happening", async () => {
  const { chain, tills, job } = setup(40);
  const usedOutside = async () => {
    let n = 0;
    chain.auto = () => "void";
    await assert.rejects(tills.pay(job(1, { blame: async () => false, check: async () => { if (n++) throw new PaymentFault("used"); } })), TillVoid);
    await tick();
  };
  const places = async () => {
    chain.auto = null;
    const all = Array.from({ length: 5 }, () => tills.pay(job(1)));
    await tick();
    const n = chain.open.length;
    while (chain.open.length) { chain.open.splice(0).forEach((x) => x.end("paid")); await tick(); }
    await Promise.all(all);
    return n;
  };
  for (let i = 0; i < 4; i++) await usedOutside();
  assert.equal(await places(), 5);
  for (let i = 0; i < 5; i++) await usedOutside();
  assert.equal(await places(), 1);
});

test("the loss limit counts what is on its way, and is asked again right before sending", () => {
  const { tills } = setup(1, { mayLose: (pending) => pending < 3 });
  const back = [tills.ordinary(), tills.ordinary(), tills.ordinary()];
  assert.throws(() => tills.ordinary(), TillBusy);
  back[0]!(); back[0]!(); // giving it back twice counts once
  tills.ordinary();
  assert.throws(() => tills.ordinary(), TillBusy);
});

test("one buyer can't fill the waiting list, and a full list makes room for a shop with less in it", async () => {
  const { chain, tills, job } = setup(2, { maxWaitMs: 400, mayLose: () => false });
  chain.auto = null;
  const settled: unknown[] = [];
  const go = (payer: number, owner: string) => tills.pay(job(payer, { owner })).then((x) => settled.push(x), (e) => settled.push(e));
  const all = [go(1, "x"), go(2, "x")];
  await tick();
  for (let i = 0; i < 300; i++) all.push(go(3, "x"));
  assert.equal(tills.status().waiting, 200);
  for (let i = 0; i < 1_900; i++) all.push(go(1000 + i, `o${i % 5}`));
  await tick();
  const before = settled.length;
  assert.equal(tills.status().waiting, 2_000);
  all.push(go(9_000, "small"));
  await tick();
  assert.equal(tills.status().waiting, 2_000);
  assert.equal(settled.length, before + 1); // one of the fullest shop's was dropped, not the newcomer
  chain.open.splice(0).forEach((x) => x.end("paid"));
  const loop = setInterval(() => chain.open.splice(0).forEach((x) => x.end("paid")), 2);
  await Promise.all(all);
  clearInterval(loop);
});

test("plain: a crowd of new buyers spread over many shops doesn't put a shop with few sales behind", async () => {
  const { chain, tills, job } = setup(4, { maxWaitMs: 5_000 }, true);
  chain.auto = null;
  const order: string[] = [];
  const go = (payer: number, owner: string) => tills.pay(job(payer, { owner })).then(() => order.push(owner), () => order.push(`${owner} refused`));
  const all: Promise<unknown>[] = [];
  for (let i = 0; i < 60; i++) all.push(go(100 + i, `crowd${i % 30}`)); // two of the four wallets are for new buyers
  await tick();
  // Everyone of the crowd had a turn; from here on a shop that had none in the last minutes is next, whoever waits longer.
  while (order.length < 30) { chain.open.splice(0).forEach((x) => x.end("paid")); await tick(); }
  all.push(go(9_000, "small"));
  const at = order.length;
  const loop = setInterval(() => chain.open.splice(0).forEach((x) => x.end("paid")), 2);
  await Promise.all(all);
  clearInterval(loop);
  assert.ok(order.indexOf("small") - at <= 4, `served after ${order.indexOf("small") - at} others`);
});

// ── Together with settle ──────────────────────────────────────────────────

function service(count: number, o: Partial<TillOptions> = {}, plain = false) {
  const s = setup(count, o, plain);
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const store = new MemorySettlementStore();
  // What a till sends shows up on the same chain, so receipts and logs are found.
  const paid = (tx: TillTx): "paid" => {
    writer.sent[s.chain.numbers.get(tx)! - 1] = { asset: tx.asset, auth: tx.auth, signature: tx.signature };
    chain.usedNonces.add(`${tx.auth.from.toLowerCase()}:${tx.auth.nonce}`);
    return "paid";
  };
  s.chain.auto = paid;
  const queue = new SendQueue();
  const deps: SettleDeps = { chain, writer, store, networks, now, receiptTimeoutMs: 20, recoverPollMs: 1, tills: s.tills };
  const recordOf = (r: FacilitatorRequest) => store.get(settlementKey(r.paymentPayload.payload.authorization.from, r.paymentPayload.payload.authorization.nonce));
  return { ...s, till: s.chain, chain, writer, store, queue, deps, paid, recordOf, ordinary: () => writer.sent.length - s.chain.sent.length };
}

test("settle: an ordinary payment goes through a till, once", async () => {
  const s = service(2);
  const req = await fixture().request();
  const r = await settle(req, s.deps, s.queue, "a");
  assert.deepEqual([r.success, s.till.sent.length, s.ordinary()], [true, 1, 0]);
  assert.equal((await settle(req, s.deps, s.queue, "a")).errorReason, ERR.duplicateSettlement);
  assert.equal(s.queue.inFlight.size, 0);
});

test("settle: a check cancelled after it was sent costs nothing; the answer says why and nothing stays reserved", async () => {
  for (const [spoil, reason] of [["cancel", ERR.nonceUsed], ["empty", ERR.insufficientFunds]] as const) {
    const s = service(2);
    const req = await fixture().request();
    s.till.auto = (tx) => {
      if (spoil === "cancel") s.chain.usedNonces.add(`${tx.auth.from.toLowerCase()}:${tx.auth.nonce}`);
      else s.chain.balance = 0n;
      return "void";
    };
    const r = await settle(req, s.deps, s.queue, "a");
    assert.deepEqual([r.success, r.errorReason, r.transaction], [false, reason, ""]);
    assert.equal((await s.recordOf(req))?.status, "failed");
    assert.equal(s.writer.sent.length, 0);
    assert.equal(s.queue.inFlight.size, 0);
  }
});

test("settle, plain: a new buyer that buys more at once than its money covers isn't refused for it afterwards", async () => {
  const s = service(8, { maxHoldMs: 900, sureAfterMs: 200, maxWaitMs: 3_000 }, true);
  for (let i = 0; i < 3; i++) s.tills.settled(address(1 + i), false, undefined, "a"); // payments fail at this shop
  s.chain.balance = 15_000n; // one of 10,000 and a half
  s.till.auto = (tx) => ((s.chain.balance -= tx.auth.value), s.paid(tx));
  const f = fixture();
  const out = await Promise.all((await Promise.all([f.request(), f.request(), f.request()])).map((r) => settle(r, s.deps, s.queue, "a")));
  assert.deepEqual(out.map((r) => r.errorReason).sort(), [ERR.insufficientFunds, ERR.insufficientFunds, undefined]);
  assert.equal(s.tills.refuses(f.payer.address, "a"), null);
});

test("settle: checks of one payer sent at the same time never add up to more than its balance", async () => {
  const s = service(20);
  s.chain.balance = 50_000n; // five of 10,000
  s.till.auto = null;
  const f = fixture();
  const reqs = await Promise.all(Array.from({ length: 10 }, () => f.request()));
  const all = Promise.all(reqs.map((r) => settle(r, s.deps, s.queue)));
  await tick(60);
  assert.equal(s.till.open.length, 5);
  for (const { tx, end } of s.till.open) end(s.paid(tx));
  const out = await all;
  assert.equal(out.filter((r) => r.success).length, 5);
  assert.equal(out.filter((r) => r.errorReason === ERR.insufficientFunds).length, 5);
  assert.equal(s.queue.inFlight.size, 0);
});

test("settle: 'busy' is an answer to ask again, and asking again settles", async () => {
  const s = service(1, { mayLose: () => false });
  s.till.auto = null;
  const held = settle(await fixture().request(), s.deps, s.queue);
  await tick(20);
  const req = await fixture().request();
  const r = await settle(req, s.deps, s.queue);
  assert.deepEqual([r.success, r.errorReason, r.transaction], [false, ERR.settlementInProgress, ""]);
  s.till.open[0]!.end(s.paid(s.till.open[0]!.tx));
  assert.equal((await held).success, true);
  s.till.auto = s.paid;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
});

test("settle: an unknown outcome keeps the record and the money, and the same check finds its transaction later", async () => {
  const s = service(1);
  const req = await fixture().request();
  s.till.auto = () => new Error("rpc down");
  const first = await settle(req, s.deps, s.queue);
  assert.deepEqual([first.errorReason, first.transaction], [ERR.settlementPending, numberToHex(1, { size: 32 })]);
  assert.equal((await s.recordOf(req))?.status, "pending");
  assert.equal(s.queue.inFlight.size, 1);
  const tx = s.till.sent[0]!;
  s.paid(tx);
  s.chain.usedIn.set(`${tx.auth.from.toLowerCase()}:${tx.auth.nonce}`, numberToHex(1, { size: 32 }));
  s.writer.sender = s.till.addresses[0]!;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
  assert.equal(s.queue.inFlight.size, 0);
});

test("settle: an unknown outcome is never judged by its text, and a receipt that can be read decides", async () => {
  const s = service(1);
  const req = await fixture().request();
  s.till.auto = () => new Error("insufficient balance, please top up your plan");
  s.writer.waitForReceipt = async () => { throw new Error("not yet"); };
  assert.equal((await settle(req, s.deps, s.queue)).errorReason, ERR.settlementPending);
  assert.equal((await s.recordOf(req))?.status, "pending");
});

test("settle: a read that fails before sending leaves nothing pending or reserved; the same check settles right after", async () => {
  const s = service(1);
  const req = await fixture().request();
  const look = s.till.look;
  s.till.look = async () => { throw new Error("rpc down"); };
  assert.equal((await settle(req, s.deps, s.queue)).success, false);
  assert.equal((await s.recordOf(req))?.status, "failed");
  assert.equal(s.queue.inFlight.size, 0);
  s.till.look = look;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
});

test("settle: the loss limit is used up while payments wait for the ordinary way: the rest isn't sent", async () => {
  let room = 5;
  const s = service(1, { mayLose: () => room > 0 });
  s.till.on = false;
  const send = s.writer.sendTransfer.bind(s.writer);
  s.writer.sendTransfer = (async (...a: Parameters<typeof send>) => (room--, send(...a))) as typeof send;
  const reqs = await Promise.all(Array.from({ length: 12 }, () => fixture().request()));
  const out = await Promise.all(reqs.map((x) => settle(x, s.deps, s.queue)));
  assert.equal(out.filter((x) => x.success).length, 5);
  assert.equal(out.filter((x) => x.errorReason === ERR.settlementInProgress).length, 7);
});

test("settle: a transaction that couldn't be recorded isn't sent from a till, and the same check settles later", async () => {
  const s = service(1);
  const req = await fixture().request();
  const transition = s.store.transition.bind(s.store);
  s.store.transition = async () => { throw new Error("disk full"); };
  const res = await settle(req, s.deps, s.queue);
  assert.deepEqual([res.errorReason, res.transaction, s.till.sent.length, s.queue.inFlight.size], [ERR.unexpectedSettle, "", 0, 0]);
  s.store.transition = transition;
  assert.equal((await settle(req, s.deps, s.queue)).success, true);
});

test("settle: a check about to expire isn't sent from a till", async () => {
  const s = service(1);
  const req = await fixture().request({ auth: { validBefore: String(1_800_000_000 + 7) } });
  s.deps.now = (() => { let n = 0; return () => 1_800_000_000 + (n++ ? 4 : 0); })();
  const r = await settle(req, s.deps, s.queue);
  assert.deepEqual([r.success, r.errorReason, s.writer.sent.length], [false, ERR.validBefore, 0]);
});

test("buyers whose payments are all cancelled hold up nobody, and cost nothing", async (t) => {
  const s = service(20, { maxWaitMs: 5_000 });
  const bad = new Set<string>();
  s.till.auto = null;
  const cancelling = await Promise.all(Array.from({ length: 30 }, async () => { const f = fixture(); bad.add(f.payer.address.toLowerCase()); return f.request(); }));
  const failing = cancelling.map((r) => settle(r, s.deps, s.queue, "shop"));
  const loop = setInterval(() => {
    for (const { tx, end } of s.till.open.splice(0)) {
      if (!bad.has(tx.auth.from.toLowerCase())) end(s.paid(tx));
      else { s.chain.usedNonces.add(`${tx.auth.from.toLowerCase()}:${tx.auth.nonce}`); setTimeout(() => end("void"), 100); }
    }
  }, 5);
  t.after(() => clearInterval(loop));
  await tick(20);
  const t0 = Date.now();
  const good = await Promise.all((await Promise.all(Array.from({ length: 5 }, () => fixture().request()))).map((r) => settle(r, s.deps, s.queue, "other")));
  const took = Date.now() - t0;
  assert.ok(good.every((r) => r.success));
  assert.ok(took < 400, `${took} ms`);
  assert.ok((await Promise.all(failing)).every((r) => !r.success));
  assert.equal(s.writer.sent.filter(Boolean).length, 5);
});

test("a refusal is logged with what the node said, each kind at most once a minute", async () => {
  let t = 0;
  const { chain, tills, job, lines } = setup(2, { now: () => t });
  chain.refuse = () => new TillRefused("other", "method not found");
  await tills.pay(job(1));
  await tills.pay(job(2));
  assert.deepEqual(lines, ["[facilitator] a sender wallet's transaction was refused (other): method not found"]);
  t = 60_000;
  await tills.pay(job(3));
  assert.equal(lines.length, 2);
});

// ── Plain: a chain without conditions ──────────────────────────────────────

const PAID: TillOptions["history"] = () => ({ paid: 50, reverted: 0 });

test("plain: a new buyer has one payment on its way, and one more place for each that went through", async () => {
  const { chain, tills, job } = setup(16, { maxWaitMs: 5_000 }, true);
  chain.auto = null;
  const all = Array.from({ length: 7 }, () => tills.pay(job(1)));
  const sizes: number[] = [];
  for (let round = 0; round < 3; round++) {
    await tick();
    sizes.push(chain.open.length);
    for (const x of chain.open.splice(0)) x.end("paid");
  }
  await Promise.all(all);
  assert.deepEqual(sizes, [1, 2, 4]);
});

test("plain: earlier payments count after a restart, failed ones against them", async () => {
  const seen: string[] = [];
  const { chain, tills, job } = setup(16, { history: (p) => (seen.push(p), p === address(1).toLowerCase() ? { paid: 5, reverted: 2 } : { paid: 1, reverted: 1 }), maxWaitMs: 40 }, true);
  chain.auto = null;
  const all = [...Array.from({ length: 6 }, () => tills.pay(job(1))), tills.pay(job(2)), tills.pay(job(2))].map((p) => p.catch((e) => e));
  await tick();
  assert.deepEqual([1, 2].map((p) => chain.sent.filter((x) => x.auth.from === address(p)).length), [4, 1]);
  assert.deepEqual([...new Set(seen)].length, seen.length); // read once per buyer
  await tick(300);
  for (const x of chain.open) x.end("paid");
  assert.equal((await Promise.all(all)).filter((r) => r instanceof TillBusy).length, 3);
});

test("plain: a buyer whose payment failed is refused for a while, others go on; no second wallet is held", async () => {
  let t = 0;
  const { chain, tills, job } = setup(4, { now: () => t }, true);
  chain.auto = (tx) => (tx.auth.from === address(1) ? "reverted" : "paid");
  assert.equal((await tills.pay(job(1))).kind, "mined");
  await tick();
  await assert.rejects(tills.pay(job(1)), TillBusy);
  assert.equal(chain.sent.length, 1);
  for (let i = 0; i < 2; i++) assert.equal((await tills.pay(job(2))).kind, "mined");
  assert.deepEqual(chain.sent.map((x) => x.wary), [true, true, undefined]); // the chain side may send such a payment in another way
  t = 601_000;
  chain.auto = () => "paid";
  assert.equal((await tills.pay(job(1))).kind, "mined");
  assert.equal(tills.status().free, 4);
});

test("plain: a check somebody else had used isn't held against the buyer, unless it keeps happening", async () => {
  const { chain, tills, job } = setup(2, { history: PAID }, true);
  chain.auto = () => "reverted";
  const faults: unknown[] = [];
  for (let i = 0; i < 5; i++) {
    await tills.pay(job(1, { blame: async (f) => (faults.push(f), false) }));
    await tick();
  }
  assert.ok(faults.length === 5 && faults.every((f) => f instanceof TillReverted));
  await assert.rejects(tills.pay(job(1)), TillBusy);
});

test("plain: checks that keep being used outside of us shut a buyer out at the shop where it happens, longer every time, and nowhere else", async () => {
  let t = 1_800_000_000_000;
  const { chain, tills, job } = setup(2, { now: () => t, maxHoldMs: 0 }, true);
  const outside = async () => {
    chain.auto = () => "reverted";
    await tills.pay(job(1, { owner: "a", blame: async () => false }));
    await tick();
  };
  for (let i = 0; i < 4; i++) await outside();
  assert.equal(tills.refuses(address(1), "a"), null);
  await outside();
  assert.match(tills.refuses(address(1), "a")!, /try again in a while/);
  await assert.rejects(tills.pay(job(1, { owner: "a" })), TillBusy);
  assert.equal(tills.refuses(address(1), "b"), null);
  t += 601_000;
  await outside();
  t += 601_000;
  assert.ok(tills.refuses(address(1), "a"));
  // A failure of its own elsewhere counts as its first one: ten minutes, as for any new buyer
  await tills.pay(job(1, { owner: "b", blame: async () => true }));
  await tick();
  assert.ok(tills.refuses(address(1), "c"));
  t += 601_000;
  assert.equal(tills.refuses(address(1), "c"), null);
  chain.auto = () => "paid";
  t += 3_600_000;
  assert.equal((await tills.pay(job(1, { owner: "a" }))).kind, "mined");
  await outside();
  assert.equal(tills.refuses(address(1), "a"), null); // counted from the start again
});

test("plain: after a restart payments that failed through somebody else don't make a buyer's own first failure cost it more", async () => {
  const at = 1_800_000_000_000;
  let t = at + 5 * 3_600_000;
  const { chain, tills, job } = setup(2, { now: () => t, maxHoldMs: 0, history: (p) => (p === address(1).toLowerCase() ? { paid: 0, reverted: 3, outside: 3 } : { paid: 0, reverted: 3, lastReverted: at }) }, true);
  assert.equal(tills.refuses(address(1), "a"), null);
  assert.ok(tills.refuses(address(2), "a"));
  chain.auto = () => "reverted";
  await tills.pay(job(1, { owner: "a", blame: async () => true }));
  await tick();
  assert.ok(tills.refuses(address(1), "a"));
  t += 601_000;
  assert.equal(tills.refuses(address(1), "a"), null);
});

test("plain, settle: a check used by a transaction that paid the seller isn't held against the buyer; one that sent the money elsewhere is", async () => {
  for (const [paidSeller, refused] of [[true, false], [false, true]] as const) {
    const told: string[] = [];
    const s = service(2, { maxHoldMs: 0 }, true);
    Object.assign(s.deps, { receiptTimeoutMs: 20, recoverPollMs: 1, onOutside: (h: string) => void told.push(h) });
    const f = fixture();
    const req = await f.request();
    const { nonce } = req.paymentPayload.payload.authorization;
    const theirs: Hex = `0x${"f".padStart(64, "0")}`;
    s.till.auto = () => "reverted";
    s.chain.usedIn.set(`${f.payer.address.toLowerCase()}:${nonce}`, theirs);
    s.writer.waitForReceipt = async (_a, hash) => hash === theirs
      ? { status: "success", sender: address(0xaa), transfers: [{ from: f.payer.address, to: paidSeller ? f.payTo : f.payer.address, value: 10_000n }] }
      : { status: "reverted", sender: address(0xbb), transfers: [], gasCostWei: 1n };
    const r = await settle(req, s.deps, s.queue, "shop");
    assert.deepEqual([r.success, r.errorReason], [false, ERR.txFailed]);
    await tick(20);
    assert.equal(!!s.tills.refuses(f.payer.address, "shop"), refused);
    assert.deepEqual(told, paidSeller ? [r.transaction] : []);
  }
});

test("plain: the day's loss limit stops new buyers only, counting the ones on their way", async () => {
  let limit = 2;
  const { chain, tills, job, lines } = setup(8, { history: (p) => ({ paid: p === address(9).toLowerCase() ? 1 : 0, reverted: 0 }), mayLose: (pending) => pending < limit, maxWaitMs: 5_000 }, true);
  chain.auto = null;
  const two = [tills.pay(job(1)), tills.pay(job(2))];
  const third = tills.pay(job(3)).catch((e) => e);
  await tick();
  assert.equal(chain.sent.length, 2); // one more could go over the limit: it waits
  limit = 0;
  await assert.rejects(tills.pay(job(4)), /new payers are paused/);
  const known = tills.pay(job(9));
  await tick();
  assert.equal(chain.sent.length, 3);
  for (const x of chain.open) x.end("paid");
  await Promise.all([...two, known]);
  assert.match((await third).message, /new payers are paused/);
  assert.equal((await Promise.all([tills.pay(job(1)).then(async (r) => r), (await tick(), chain.open.at(-1)!.end("paid"))]))[0]!.kind, "mined"); // it has paid now
  assert.match(lines.join(), /buyers without an earlier payment are refused/);
});

test("plain, with a budget: failures at one shop hold back new buyers there only, and never the known ones", async () => {
  const budget = new LossBudget({ perDayWei: 40n, failureWei: 1n, earnWei: 1n, now: () => 0 }); // a shop: 3 of its own and 10 of the pot
  const { chain, tills, job, lines } = setup(8, { budget, maxHoldMs: 0, mayLose: () => false, history: (p) => ({ paid: p === address(9).toLowerCase() ? 1 : 0, reverted: 0 }) }, true);
  chain.auto = (tx) => (tx.auth.from >= address(0x100) ? "reverted" : "paid");
  let sent = 0;
  for (let i = 0; i < 20; i++) {
    const r = await tills.pay(job(0x100 + i, { owner: "a" })).catch((e) => e);
    if (r instanceof TillBusy) assert.match(r.message, /paused at this shop/);
    else (sent++, budget.spend("a", 1n)); // as the revert watch does
    await tick();
  }
  assert.ok(sent >= 5 && sent <= 13, String(sent));
  for (let i = 0; budget.room("a"); i++) budget.spend("a", 1n);
  assert.match(tills.refuses(address(1), "a")!, /paused at this shop/);
  assert.equal(tills.refuses(address(1), "b"), null);
  assert.equal(tills.refuses(address(1)), null); // no shop named: nothing to say yet
  assert.throws(() => tills.ordinary(address(1), "a"), TillBusy);
  tills.ordinary(address(1), "b")();
  assert.equal((await tills.pay(job(1, { owner: "b" }))).kind, "mined");
  assert.equal((await tills.pay(job(9, { owner: "a" }))).kind, "mined"); // paid before
  assert.equal(budget.room("a"), true); // and has earned the shop one more try
  assert.match(lines.join(), /the loss budget of a shop \(a\) is used up/);
});

test("plain, with a budget: what a failure would cost is set aside while a payment is on its way", async () => {
  const budget = new LossBudget({ perDayWei: 0n, failureWei: 1n, earnWei: 1n, earns: () => true }, [{ owner: "a", paid: 1, lostWei: 0n, latelyWei: 0n }]);
  const { chain, tills, job } = setup(8, { budget, maxHoldMs: 0 }, true);
  chain.auto = null;
  const first = tills.pay(job(1, { owner: "a" }));
  await tick();
  await assert.rejects(tills.pay(job(2, { owner: "a" })), /paused at this shop/);
  chain.open[0]!.end("paid");
  await first;
  await tick();
  const [second, third] = [tills.pay(job(3, { owner: "a" })), tills.pay(job(4, { owner: "a" }))]; // the place back, and one earned
  await tick();
  assert.equal(chain.open.length, 3);
  for (const x of chain.open) x.end("paid");
  await Promise.all([second, third]);
});

test("plain: where payments fail, a new buyer's is held for a random time and looked at meanwhile; not elsewhere, not known buyers", async () => {
  const { chain, tills, job } = setup(8, { maxHoldMs: 700, sureAfterMs: 0, history: (p) => ({ paid: p === address(9).toLowerCase() ? 1 : 0, reverted: 0 }) }, true);
  const took = async (payer: number, owner: string, more: Partial<TillJob> = {}) => {
    const from = performance.now();
    await tills.pay(job(payer, { owner, ...more }));
    return performance.now() - from;
  };
  assert.ok((await took(1, "a")) < 50);
  chain.auto = () => "reverted";
  for (const p of [2, 3]) await tills.pay(job(p, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  const waits = await Promise.all(Array.from({ length: 40 }, (_, i) => took(100 + i, "a")));
  assert.ok(Math.max(...waits) > 350 && Math.max(...waits) < 900, String(Math.max(...waits)));
  assert.ok(Math.min(...waits) < 200, String(Math.min(...waits)));
  assert.ok((await took(9, "a")) < 50);
  assert.ok((await took(200, "b")) < 50);
  assert.deepEqual(chain.sent.slice(-2).map((x) => x.wary), [true, true]); // the known buyer's too, at the shop where payments fail; and a new one's
  // Signed for a few seconds only, so as not to be held: refused.
  await assert.rejects(took(201, "a", { auth: { ...job(201).auth, validBefore: BigInt(Math.floor(Date.now() / 1000) + 8) } }), /expires too soon/);
  // The money is gone while it is held: nothing is sent, and that isn't held against anybody but this payment.
  const sent = chain.sent.length;
  let looks = 0;
  const gone = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => tills.pay(job(300 + i, { owner: "a", check: async () => { looks++; throw new PaymentFault("gone"); } }))));
  assert.ok(gone.every((g) => g.status === "rejected" && g.reason instanceof PaymentFault));
  assert.equal(chain.sent.length, sent);
  assert.equal(looks, 10);
});

test("plain: many payments of one new buyer are held until one and the same moment, not the first of many", async () => {
  const { chain, tills, job } = setup(8, { maxHoldMs: 300, maxWaitMs: 2_000 }, true);
  chain.auto = () => "reverted";
  await tills.pay(job(1, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  const from = performance.now();
  const firsts = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const all = Array.from({ length: 20 }, () => tills.pay(job(100 + i, { owner: "a" })));
    await Promise.race(all);
    const at = performance.now() - from;
    await Promise.all(all);
    return at;
  }));
  const mean = firsts.reduce((a, b) => a + b, 0) / firsts.length;
  assert.ok(mean > 90, String(mean)); // half of 300 for one moment; the first of 20 would come after 15
});

test("plain: held payments are looked at in the same moments, so that many of them don't mean many requests", async () => {
  const { chain, tills, job } = setup(8, { maxHoldMs: 1_500 }, true);
  chain.auto = () => "reverted";
  for (const p of [1, 2, 3]) await tills.pay(job(p, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  const looks: { payer: number; at: number }[] = [];
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    await tick(i * 5);
    await tills.pay(job(100 + i, { owner: "a", check: async () => void looks.push({ payer: i, at: performance.now() }) }));
  }));
  const last = new Map(looks.map((l) => [l.payer, l])); // the last one is right before sending, each at its own moment
  const held = looks.filter((l) => last.get(l.payer) !== l).map((l) => l.at).sort((a, b) => a - b);
  const moments = held.filter((at, i) => i === 0 || at - held[i - 1]! > 100).length;
  assert.ok(held.length > 40 && moments <= 7, `${held.length} looks in ${moments} moments`);
});

test("plain, with a budget: the last part of it is for buyers whose money didn't only just come", async () => {
  const budget = new LossBudget({ perDayWei: 400n, failureWei: 1n, earnWei: 1n });
  const asked: string[] = [];
  const had = new Map<string, boolean | null>([[address(101), false], [address(102), true], [address(103), null]]);
  const { chain, tills, job } = setup(8, { budget, maxHoldMs: 60, hadMoney: async (p) => (asked.push(p), had.get(p)!) }, true);
  chain.auto = () => "reverted";
  await tills.pay(job(1, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  await tills.pay(job(101, { owner: "a" })); // there is plenty: nobody is refused
  assert.deepEqual(asked, [address(101)]); // only where payments fail
  had.set(address(104), false);
  while (budget.left("a") >= 0.2) budget.spend("a", 1n);
  assert.ok(budget.room("a"));
  await assert.rejects(tills.pay(job(104, { owner: "a" })), /only just came/);
  assert.match(tills.refuses(address(104), "a")!, /only just came/);
  assert.equal(tills.refuses(address(104), "b"), null);
  assert.equal((await tills.pay(job(102, { owner: "a" }))).kind, "mined");
  assert.equal((await tills.pay(job(103, { owner: "a" }))).kind, "mined"); // can't be told: as if there were no such rule
  assert.equal((await tills.pay(job(101, { owner: "a" }))).kind, "mined"); // a payment of its went through
});

test("plain, with a budget: an account that had money stands for the buyers it sent some to, for few at a time, until one of them fails", async () => {
  const budget = new LossBudget({ perDayWei: 400n, failureWei: 1n, earnWei: 1n });
  const from = address(900);
  let later = 0;
  const { chain, tills, job } = setup(8, { budget, maxHoldMs: 60, hadMoney: async () => from, now: () => Date.now() + later }, true);
  const nearlyGone = () => { while (budget.left("a") >= 0.2) budget.spend("a", 1n); }; // each payment that goes through adds to it
  const refused = (p: number) => tills.refuses(address(p), "a") !== null;
  chain.auto = () => "reverted";
  await tills.pay(job(1, { owner: "b" }));
  await tills.pay(job(2, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  nearlyGone();
  // The first one is stood for, and once it has paid, two more at a time.
  assert.equal((await tills.pay(job(101, { owner: "a" }))).kind, "mined");
  const checks = [102, 103, 104].map((p) => tills.pay(job(p, { owner: "a" })).then((r) => r.kind, (e) => (e as Error).message));
  assert.ok((await Promise.all(checks)).filter((r) => r === "mined").length >= 2);
  // One that fails: nobody else for a while.
  chain.auto = () => "reverted";
  await tills.pay(job(105, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  nearlyGone();
  await assert.rejects(tills.pay(job(106, { owner: "a" })), /only just came/);
  assert.equal(refused(106), true);
  assert.equal(refused(101), false); // it paid itself
  later = 599_000;
  assert.equal(refused(106), true);
  later = 601_000;
  tills.settled(address(3), false, undefined, "a"); // payments still fail there
  assert.equal(refused(106), false);
});

test("plain, with a budget: what fails at many other shops doesn't turn away buyers with new money where nothing failed", async () => {
  const budget = new LossBudget({ perDayWei: 400n, failureWei: 1n, earnWei: 1n });
  const { chain, tills, job } = setup(8, { budget, maxHoldMs: 60, hadMoney: async () => false }, true);
  chain.auto = () => "reverted";
  for (let i = 0; i < 12; i++) await tills.pay(job(1 + i, { owner: `x${i}` }));
  await tick();
  for (let i = 0; budget.left("quiet") >= 0.2; i++) for (let k = 0; k < 50; k++) budget.spend(`x${i}`, 1n);
  chain.auto = () => "paid";
  for (let i = 0; i < 3; i++) assert.equal((await tills.pay(job(100 + i, { owner: "quiet" }))).kind, "mined");
});

test("plain: with little gas left, a shop that used much of it waits, known buyers' payments too; other shops go on", async () => {
  const { chain, tills, job, lines } = setup(8, { history: () => ({ paid: 50, reverted: 0 }) }, true);
  let left: number | null = null;
  Object.assign(chain, { paymentsLeft: () => left });
  for (let i = 0; i < 30; i++) await tills.pay(job(1, { owner: "a" }));
  left = 400; // a twentieth is 20, the least anybody gets
  await assert.rejects(tills.pay(job(1, { owner: "a" })), /gas is low/);
  assert.match(tills.refuses(address(1), "a")!, /gas is low/);
  assert.throws(() => tills.ordinary(address(1), "a"), /gas is low/);
  assert.equal((await tills.pay(job(1, { owner: "b" }))).kind, "mined");
  assert.equal(lines.filter((l) => l.includes("Add ETH")).length, 1);
  left = 100_000;
  assert.equal((await tills.pay(job(1, { owner: "a" }))).kind, "mined");
});

test("plain: a node that is behind and doesn't see a held payment's money for a moment costs its buyer nothing but the moment", async () => {
  const { chain, tills, job } = setup(4, { maxHoldMs: 1_200, sureAfterMs: 900 }, true);
  chain.auto = () => "reverted";
  for (const p of [1, 2, 3]) await tills.pay(job(p, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  const until = performance.now() + 700;
  const behind = async () => { if (performance.now() < until) throw new PaymentFault("transfer amount exceeds balance"); };
  const all = Array.from({ length: 12 }, (_, i) => i + 10);
  const got = await Promise.all(all.map((p) => tills.pay(job(p, { owner: "a", check: behind })).then((r) => r.kind, (e) => e)));
  assert.ok(got.every((r) => r === "mined" || r instanceof TillBusy), String(got));
  for (const p of all) assert.equal(tills.refuses(address(p), "a"), null);
  // Gone for good: refused for a while.
  await assert.rejects(tills.pay(job(30, { owner: "a", check: async () => { throw new PaymentFault("transfer amount exceeds balance"); } })), PaymentFault);
  await tick();
  assert.match(tills.refuses(address(30), "a")!, /last payment failed/);
});

test("plain: a buyer that cancels while its payment is held is refused for a while", async () => {
  const { chain, tills, job } = setup(4, { maxHoldMs: 2_000, sureAfterMs: 0 }, true);
  chain.auto = () => "reverted";
  for (const p of [1, 2, 3]) await tills.pay(job(p, { owner: "a" }));
  await tick();
  chain.auto = () => "paid";
  const all = Array.from({ length: 8 }, (_, i) => i + 10);
  await Promise.allSettled(all.map((p) => tills.pay(job(p, { owner: "a", check: async () => { throw new PaymentFault("cancelled"); } }))));
  await tick();
  for (const p of all) await assert.rejects(tills.pay(job(p, { owner: "a" })), TillBusy);
  await Promise.allSettled([20, 21, 22, 23].map((p) => tills.pay(job(p, { owner: "a", blame: async () => false, check: async () => { throw new PaymentFault("used by somebody else"); } }))));
  assert.equal(tills.refuses(address(20), "a"), null);
});

test("plain, with a budget: whoever waits for room gets it when it comes back, without anything else happening", async () => {
  let t = 1;
  const budget = new LossBudget({ perDayWei: 8n, failureWei: 1n, earnWei: 1n, now: () => t });
  while (budget.left("a") > 0.21) budget.spend("a", 1n); // one failure's room is left
  const { chain, tills, job } = setup(2, { budget, now: () => t, overflowAfterMs: 10, maxHoldMs: 0, maxWaitMs: 1e12 }, true);
  chain.auto = null;
  const first = tills.pay(job(1, { owner: "a" }));
  const second = tills.pay(job(2, { owner: "a" }));
  await tick(30);
  assert.equal(chain.sent.length, 1);
  chain.open[0]!.end("reverted");
  await first;
  budget.spend("a", 1n);
  await tick(300);
  assert.equal(chain.sent.length, 1);
  t += 86_400_000;
  await tick(600);
  assert.equal(chain.sent.length, 2);
  chain.open[1]!.end("paid");
  assert.equal((await second).kind, "mined");
});

test("plain: every further failure shuts a buyer out for longer, also after a restart", async () => {
  let t = 0;
  const { chain, tills, job } = setup(4, { now: () => t, maxHoldMs: 0 }, true);
  chain.auto = () => "reverted";
  for (const minutes of [10, 60, 360, 1440, 1440]) {
    await tills.pay(job(1));
    await tick();
    t += minutes * 60_000 - 1;
    await assert.rejects(tills.pay(job(1)), TillBusy);
    t += 1;
  }
  t = 1_000_000_000;
  const again = setup(4, { now: () => t, maxHoldMs: 0, history: () => ({ paid: 0, reverted: 2, lastReverted: t - 59 * 60_000 }) }, true);
  await assert.rejects(again.tills.pay(again.job(1)), TillBusy);
  t += 60_000;
  assert.equal((await again.tills.pay(again.job(1))).kind, "mined");
});

test("plain: strangers hold at most half of the wallets, and a buyer who paid before goes ahead of those waiting", async () => {
  const { chain, tills, job } = setup(4, { history: (p) => ({ paid: p === address(99).toLowerCase() ? 20 : 0, reverted: 0 }), maxWaitMs: 5_000 }, true);
  chain.auto = null;
  const strangers = Array.from({ length: 6 }, (_, i) => tills.pay(job(i + 1)));
  await tick();
  assert.equal(chain.sent.length, 2);
  const known = Array.from({ length: 3 }, () => tills.pay(job(99)));
  await tick();
  assert.equal(chain.sent.filter((x) => x.auth.from === address(99)).length, 2);
  chain.open.shift()!.end("paid");
  await tick();
  assert.equal(chain.sent.at(-1)!.auth.from, address(99));
  chain.auto = () => "paid";
  while (chain.open.length) chain.open.shift()!.end("paid");
  await Promise.all([...strangers, ...known]);
  assert.equal(tills.status().free, 4);
});

test("plain: with every wallet busy a payment waits; it doesn't go to the one queue", async () => {
  const { chain, tills, job } = setup(1, { history: PAID, maxWaitMs: 60 }, true);
  chain.auto = null;
  const first = tills.pay(job(1));
  await tick();
  await assert.rejects(tills.pay(job(2)), TillBusy);
  chain.open[0]!.end("paid");
  await first;
});

test("plain: the tip is what the node suggests, never below the least one", async () => {
  const { chain, tills, job } = setup(2, {}, true);
  const look = chain.look.bind(chain);
  chain.look = async () => ({ ...(await look()), tip: 7_000_000n });
  await tills.pay(job(1));
  chain.look = async () => ({ ...(await look()), tip: 1n });
  await tills.pay(job(1));
  assert.deepEqual(chain.sent.map((x) => x.fees.maxPriorityFeePerGas), [7_000_000n, 1_000_000n]);
});

test("plain, settle: a transaction wrongly taken for refused has paid: the seller hears 'paid', whether that shows before the next try or after it", async () => {
  for (const shows of ["before", "after"] as const) {
    const s = service(2, {}, true);
    const req = await fixture().request();
    const first = numberToHex(1, { size: 32 });
    let tx1: TillTx | undefined;
    const show = () => {
      s.paid(tx1!);
      s.chain.usedIn.set(`${tx1!.auth.from.toLowerCase()}:${tx1!.auth.nonce}`, first);
    };
    s.writer.sender = s.till.addresses[0]!;
    s.till.refuse = (tx) => {
      if (tx1) return null;
      tx1 = tx;
      if (shows === "before") show();
      return new TillRefused("nonce", "nonce too low");
    };
    s.till.auto = () => (show(), "reverted");
    const receipt = s.writer.waitForReceipt.bind(s.writer);
    s.writer.waitForReceipt = async (asset, hash) => (hash === first ? receipt(asset, hash) : { status: "reverted", transfers: [], sender: s.till.addresses[0]!, gasCostWei: 1n });
    const r = await settle(req, s.deps, s.queue, "a");
    assert.deepEqual([r.success, r.transaction, s.till.sent.length], [true, first, shows === "before" ? 0 : 1], shows);
    assert.equal((await s.recordOf(req))?.status, "success");
    assert.equal((await settle(req, s.deps, s.queue, "a")).errorReason, ERR.duplicateSettlement);
    assert.equal(s.queue.inFlight.size, 0);
  }
});

test("while a payment is being sent nobody hears how far it is, neither its own caller nor another one", async () => {
  const s = service(2, {}, true);
  s.till.auto = null;
  const req = await fixture().request();
  const first = settle(req, s.deps, s.queue, "a");
  await tick(20);
  assert.equal(s.till.sent.length, 1);
  assert.ok((await s.recordOf(req))!.txHash);
  const again = await settle(req, s.deps, s.queue, "a");
  assert.deepEqual([again.errorReason, again.transaction], [ERR.settlementInProgress, ""]);
  const other = await settle(req, s.deps, s.queue, "b");
  assert.deepEqual([other.errorReason, other.transaction], [ERR.duplicateSettlement, ""]);
  s.till.open[0]!.end(s.paid(s.till.open[0]!.tx));
  assert.equal((await first).success, true);
  assert.notEqual((await settle(req, s.deps, s.queue, "b")).transaction, "");
});

test("plain, settle: without a sender wallet in service the same rules hold on the ordinary way, and /verify says so before the seller works", async () => {
  let room = true;
  const known = fixture();
  const s = service(2, { mayLose: () => room, history: (p) => ({ paid: p === known.payer.address.toLowerCase() ? 3 : 0, reverted: 0 }) }, true);
  s.tills.setFunded([false, false]);
  const { verify } = createFacilitator(s.deps);
  const bad = fixture();
  assert.equal((await verify(await bad.request())).isValid, true);
  s.writer.receiptMode = "reverted";
  s.chain.usedIn.set = () => s.chain.usedIn; // no transfer to be found: the buyer had cancelled
  assert.equal((await settle(await bad.request(), s.deps, s.queue)).errorReason, ERR.txFailed);
  s.writer.receiptMode = "auto";
  await tick(10);
  const again = await settle(await bad.request(), s.deps, s.queue);
  assert.deepEqual([again.errorReason, s.writer.sent.length], [ERR.settlementInProgress, 1]);
  const v = await verify(await bad.request());
  assert.deepEqual([v.isValid, v.isValid ? "" : v.invalidReason], [false, ERR.settlementInProgress]);
  room = false; // the day's limit: new buyers only
  assert.equal((await settle(await fixture().request(), s.deps, s.queue)).errorReason, ERR.settlementInProgress);
  assert.equal((await verify(await known.request())).isValid, true);
  assert.equal((await settle(await known.request(), s.deps, s.queue)).success, true);
  assert.equal(s.queue.inFlight.size, 0);
});

test("plain: a ledger that can't be read counts as no room left, also from a timer", async () => {
  let broken = false;
  const { chain, tills, job } = setup(2, { mayLose: () => { if (broken) throw new Error("database is locked"); return true; } }, true);
  chain.auto = null;
  const [a, b] = [tills.pay(job(1)), tills.pay(job(2)).catch((e) => e)]; // the second one waits: new buyers get half of the wallets
  await tick();
  broken = true;
  assert.ok((await b) instanceof TillBusy);
  chain.open[0]!.end("paid");
  await a;
});

test("plain, settle: asked again after a failed transaction, an earlier one that paid is still found, and reported once", async () => {
  for (const paid of [true, false]) {
    const s = service(2, {}, true);
    const req = await fixture().request();
    const first = numberToHex(1, { size: 32 }), second = numberToHex(2, { size: 32 });
    let tx1: TillTx | undefined;
    s.writer.sender = s.till.addresses[0]!;
    s.till.refuse = (tx) => (tx1 ? null : ((tx1 = tx), new TillRefused("nonce", "nonce too low")));
    s.till.auto = () => new Error("no receipt yet");
    const receipt = s.writer.waitForReceipt.bind(s.writer);
    let seen = false; // can the receipts be read by now?
    s.writer.waitForReceipt = async (asset, hash) => (!seen ? null : hash === first ? receipt(asset, hash) : { status: "reverted", transfers: [], sender: s.till.addresses[0]!, gasCostWei: 1n });
    const r = await settle(req, s.deps, s.queue, "a");
    assert.deepEqual([r.errorReason, r.transaction], [ERR.settlementPending, second]);
    seen = true;
    s.paid(tx1!);
    if (paid) s.chain.usedIn.set(`${tx1!.auth.from.toLowerCase()}:${tx1!.auth.nonce}`, first);
    const again = await Promise.all([1, 2, 3].map(() => settle(req, s.deps, s.queue, "a")));
    assert.equal(again.filter((x) => x.success).length, paid ? 1 : 0);
    if (paid) assert.equal(again.find((x) => x.success)?.transaction, first);
    assert.equal((await s.recordOf(req))?.status, paid ? "success" : "failed");
  }
});
