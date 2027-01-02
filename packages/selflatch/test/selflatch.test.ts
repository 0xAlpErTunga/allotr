// Everything put together (selflatch.ts) with a real database and a real latch file; the chain is fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Blind, Latched, type Told } from "../src/index.ts";
import { openStore } from "../src/sqlite.ts";
import { AREAS, changeLatch, latchReader } from "../src/latch.ts";
import { addr, agent, hash, pay, plain, SHOP, T0, THIEF, USDC, world } from "./world.ts";

test("what its signer signed stops nothing: an authorization, and a transaction of the wallet's own", async () => {
  const w = world(), s = w.make(), signer = s.signer(agent);
  await w.pass(s, 30);
  await signer.signTypedData(pay(hash(7)));
  w.leave(hash(1), SHOP, 5_000_000n, hash(7));
  w.leave(keccak256(await signer.signTransaction(plain)), SHOP);
  await w.pass(s, 6);
  assert.equal(s.stopped(), undefined);
  assert.deepEqual(w.told, []);
  assert.equal(s.status().chain.error, undefined);
});

test("one transfer it didn't sign shuts everything, whatever its size; then the money is got out, and only for that it still signs", async () => {
  const got: Hex[] = [], w = world({ over: { recover: async () => void got.push(await s.signer(agent, { whileShut: true }).signTypedData(pay(hash(8)))) } }), s = w.make(), signer = s.signer(agent);
  await w.pass(s, 30);
  w.leave(hash(1), THIEF, 1n, hash(66));
  await w.pass(s, 2);
  const stop = s.stopped();
  assert.match(stop!.why, /0\.000001 USDC left 0x\w+ \(agent 1\) for 0x0+bad: an authorization this service never signed was used/i);
  assert.throws(() => s.assertOpen(), Latched);
  await assert.rejects(async () => signer.signTypedData(pay(hash(9))), Latched);
  await assert.rejects(async () => signer.signTransaction(plain), Latched);
  assert.equal(w.store.ledger.knows(agent.address, hash(9)), false); // and it isn't in the list either
  assert.equal(got.length, 1);
  assert.deepEqual(w.kinds(), ["latched", "recovered"]);
  assert.ok(latchReader(w.file, AREAS).stopped("all")); // another service on the machine sees it
  // The thief goes on: nothing new to tell, and what was got out is ours
  w.leave(hash(2), THIEF, 2n, hash(67));
  w.leave(hash(3), SHOP, 5_000_000n, hash(8));
  await w.pass(s, 4);
  assert.deepEqual([w.told.length, s.stopped()!.why], [2, stop!.why]);
});

test("it opens only by hand, also over a restart; the old theft doesn't count again, a new one does", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  const again = w.make();
  assert.ok(again.stopped());
  await w.pass(again, 10);
  assert.ok(again.stopped());
  await assert.rejects(again.open("dana", "keys replaced"), /somebody has the key of 0x\w+, and wallets\(\) still gives it/);
  assert.ok(again.stopped());
  await again.open("dana", "no theft", { sameKeys: true });
  await w.pass(again, 10);
  assert.equal(again.stopped(), undefined);
  w.leave(hash(2), THIEF);
  await w.pass(again, 2);
  assert.ok(again.stopped());
  assert.deepEqual(w.kinds(), ["latched", "opened", "latched"]);
});

test("getting the money out goes on until it works, also after a restart; after ten times a person is called", async () => {
  let works = false, tried = 0;
  const w = world({ over: { recover: async () => { tried++; if (!works) throw new Error("relay down"); } } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 4);
  const again = w.make();
  await w.pass(again, 2);
  assert.ok(tried >= 3);
  works = true;
  await w.pass(again, 2);
  const after = tried;
  await w.pass(again, 4);
  assert.equal(tried, after);
  assert.deepEqual(w.kinds(), ["latched", "recover-failed", "recovered"]);

  works = false;
  await again.open("dana", "", { sameKeys: true });
  w.leave(hash(2), THIEF);
  await w.pass(again, 40);
  assert.deepEqual(w.told.slice(-2).map((t) => t.kind === "recover-failed" && [t.tries, t.last]), [[1, false], [10, true]]);
  const ten = tried - after;
  assert.ok(ten >= 12 && ten <= 14, `${ten}`); // every two minutes ten times, then every ten
  works = true;
  await w.pass(again, 10);
  assert.equal(w.kinds().at(-1), "recovered");
});

test("opened while the money was still being got out: nothing is moved behind that person's back", async () => {
  let tried = 0;
  const w = world({ over: { recover: async () => { tried++; throw new Error("x"); } } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  await s.open("dana", "", { sameKeys: true });
  const before = tried;
  await w.pass(s, 6);
  assert.equal(tried, before);
});

test("right after a start nothing is proof yet: it is told and stops nothing", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 2);
  w.leave(hash(1), THIEF);
  await w.pass(s, 4);
  assert.equal(s.stopped(), undefined);
  assert.deepEqual(w.told.map((t) => t.kind === "doubt" && t.why), ["quiet"]);
});

test("a second node that doesn't know the transaction: nothing stops; without a second node the first is believed at once", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.chain.secondKnows = false;
  w.leave(hash(1), THIEF);
  await w.pass(s, 10);
  assert.equal(s.stopped(), undefined);
  assert.deepEqual(w.told.map((t) => t.kind === "doubt" && t.why), ["unknown"]);
  const one = world({ second: false }), alone = one.make();
  await one.pass(alone, 30);
  one.leave(hash(1), THIEF);
  await one.pass(alone, 2);
  assert.ok(alone.stopped());
});

test("a latch that can't be written: this process signs nothing all the same, and it is written as soon as it can be", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  mkdirSync(`${w.file}.${process.pid}.tmp`); // where it would be written first
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  assert.ok(!existsSync(w.file));
  assert.throws(() => s.assertOpen(), Latched);
  assert.ok(w.logs.some((l) => l.startsWith("!!! URGENT the latch couldn't be written")));
  rmdirSync(`${w.file}.${process.pid}.tmp`);
  await w.pass(s, 2);
  assert.match(readFileSync(w.file, "utf8"), /never signed|without a signature/);
});

test("by hand: a stop keeps its first reason, a theft after it still gets the money out, and your own proofs count once", async () => {
  let got = 0;
  const w = world({ over: { recover: async () => void got++ } }), s = w.make();
  await w.pass(s, 30);
  s.stop("dana", "looking into something");
  await s.proof({ seen: "permission 7", what: "permission 7 was passed on, which only our key can do" });
  await s.proof({ seen: "permission 7", what: "again" });
  assert.deepEqual([s.stopped()!.by, got], ["dana", 1]);
  assert.deepEqual(w.kinds(), ["stopped", "latched", "recovered"]);
});

test("a node that is down for long is told once, and again when it answers; a tell that fails breaks nothing", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 4);
  w.chain.down = true;
  await w.pass(s, 60);
  assert.match(s.status().chain.error!, /fetch failed/);
  w.chain.down = false;
  await w.pass(s, 2);
  assert.deepEqual(w.kinds(), ["blind", "sees-again"]);
  const loud = world({ over: { tell: () => { throw new Error("mail down"); } } }), t = loud.make();
  await loud.pass(t, 30);
  loud.leave(hash(1), THIEF);
  await loud.pass(t, 2);
  assert.ok(t.stopped());
  assert.ok(loud.logs.some((l) => /couldn't be told/.test(l)));
});

test("what can't be written down isn't signed, and neither is anything when the list can't be written", async () => {
  const w = world(), s = w.make(), signer = s.signer(agent);
  await assert.rejects(async () => signer.sign!({ hash: hash(1) }), /can't be written down/);
  await assert.rejects(async () => signer.signAuthorization!({ contractAddress: addr(1), chainId: 1, nonce: 0 }), /can't be written down/);
  await assert.rejects(async () => signer.signTransaction({ ...plain, blobs: ["0x"] } as never), /blobs/);
  const full = { ...w.store.ledger, signed: () => { throw new Error("disk full"); } };
  const broken = world({ over: { ledger: full } }).make().signer(agent);
  await assert.rejects(async () => broken.signTypedData(pay(hash(1))), /disk full/);
});

test("what an x402 seller could ask for and the list can't hold isn't signed: Permit2, a permit of the token", async () => {
  const w = world(), s = w.make(), signer = s.signer(agent);
  const permit2 = { domain: { name: "Permit2", chainId: 8453, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" }, primaryType: "PermitWitnessTransferFrom", types: { PermitWitnessTransferFrom: [{ name: "nonce", type: "uint256" }] }, message: { nonce: 1n } } as const;
  const permit = { domain: pay(hash(1)).domain, primaryType: "Permit", types: { Permit: [{ name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }] }, message: { spender: THIEF, value: 1n, nonce: 0n } } as const;
  await assert.rejects(async () => signer.signTypedData(permit2), /Permit2 signature can't be written down/);
  await assert.rejects(async () => signer.signTypedData(permit), /a Permit of the token can't be written down/);
  await signer.signTypedData({ ...permit, domain: { ...permit.domain, verifyingContract: addr(0x77) } }); // another contract's
});

test("a payment that is good for long stays in the list for as long", async () => {
  const w = world({ over: { maxValid: 50 * 86_400 } }), s = w.make(), signer = s.signer(agent), good = pay(hash(7));
  await assert.rejects(world().make().signer(agent).signTypedData({ ...good, message: { ...good.message, validBefore: BigInt(T0 + 2 * 86_400) } }), /good for 48 hours, and 24 are the most/);
  await signer.signTypedData({ ...good, message: { ...good.message, validBefore: BigInt(T0 + 40 * 86_400) } });
  w.clock.t += 30 * 86_400;
  w.store.ledger.prune(w.clock.t);
  assert.deepEqual(w.store.ledger.knows(agent.address, hash(7)), { to: SHOP, value: 5_000_000n });
  w.clock.t += 30 * 86_400;
  w.store.ledger.prune(w.clock.t);
  assert.equal(w.store.ledger.knows(agent.address, hash(7)), false);
});

test("a number of ours that was never cashed doesn't cover a thief who has the key", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  await s.signer(agent).signTypedData(pay(hash(7)));
  w.leave(hash(1), THIEF, 900_000_000n, hash(7));
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /signed for something else/);
});

test("a latch that can't be written is found out at the start, and one that was removed by hand is shut again", async () => {
  assert.throws(() => world({ over: { file: "/nowhere/at/all/latch.json" } }).make(), /the latch can't be written/);
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  rmSync(w.file);
  await new Promise((r) => setTimeout(r, 1_050)); // the file is looked at once a second
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /nobody has opened it with open\(\)/);
  rmSync(w.file);
  assert.ok(w.make().stopped()); // over a restart too
});

test("a script opens it beside the service: the service goes on, and moves nothing after the next stop by hand", async () => {
  let tried = 0;
  const w = world({ over: { recover: async () => { tried++; throw new Error("x"); } } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  await w.make().open("dana", "", { sameKeys: true });
  latchReader(w.file, AREAS);
  await new Promise((r) => setTimeout(r, 1_050)); // the file is looked at once a second
  await w.pass(s, 2);
  assert.equal(s.stopped(), undefined);
  const before = tried;
  s.stop("dana", "by hand");
  await w.pass(s, 14);
  assert.equal(tried, before);
  w.leave(hash(2), THIEF);
  await w.pass(s, 2);
  assert.deepEqual([tried > before, w.kinds().filter((k) => k === "latched").length], [true, 2]);
});

test("money that comes in later is got out too, without a word; a recovery that hangs holds nothing up", async (t) => {
  let runs = 0, hang = false;
  const w = world({ over: { recover: () => (runs++, hang ? new Promise<void>(() => {}) : Promise.resolve()) } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 32);
  assert.ok(runs >= 3, `${runs}`);
  assert.deepEqual(w.kinds(), ["latched", "recovered"]);
  hang = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  w.clock.t += 600;
  const round = s.round(), before = runs;
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(300_000);
  await round;
  await w.pass(s, 30);
  assert.ok(runs <= before + 1);
  assert.equal(s.status().chain.error, undefined);
  assert.deepEqual(w.kinds().slice(2), ["recover-failed", "still-shut"]);
});

test("no second node, or the same one twice, is said at the start; an empty list of wallets is an error once there were some", async () => {
  const one = world({ second: false });
  one.make();
  assert.ok(one.logs.some((l) => l.includes("no second node")));
  const url = { transport: { url: "https://node.example" } }, node = { chain: { id: 1, blockTime: 2_000 }, ...url };
  const same = world({ over: { client: node as never, second: node as never } });
  same.make();
  assert.ok(same.logs.some((l) => l.includes("the same node twice")));
  let list: { address: string }[] = [];
  const w = world({ over: { wallets: () => list } }), s = w.make();
  await w.pass(s, 2);
  assert.equal(s.status().chain.error, undefined); // none yet
  list = [{ address: agent.address }];
  await w.pass(s, 30);
  list = [];
  w.leave(hash(1), THIEF);
  await w.pass(s, 4);
  assert.match(s.status().chain.error!, /gave none/);
  list = [{ address: agent.address }];
  await w.pass(s, 2);
  assert.ok(s.stopped()); // what happened meanwhile wasn't passed over
});

test("limits that make no sense stop the start", () => {
  assert.throws(() => world({ over: { limits: { quiet: 0 } } }).make(), /quiet must be a number above 0/);
  assert.throws(() => world({ over: { limits: { full: 50 } } }).make(), /less than limits.requests/);
  assert.throws(() => world({ over: { blockSeconds: Number.NaN } }).make(), /blockSeconds/);
});

test("the store keeps the list and the memory over a restart, and forgets what is old", () => {
  const dir = mkdtempSync(join(tmpdir(), "selflatch-")), clock = { t: T0 }, open = () => openStore(join(dir, "s.db"), { now: () => clock.t });
  const a = open();
  a.ledger.signed(addr(0xA), hash(0xB));
  a.ledger.sent(addr(0xA), hash(0xC));
  a.state.set("x", "k", "1"); a.state.set("x", "k", "2"); a.state.set("y", "k", "3");
  a.close();
  const b = open();
  assert.ok(b.ledger.knows(addr(0xA).toUpperCase().replace("0X", "0x"), hash(0xB)) && b.ledger.knowsTx(addr(0xA), hash(0xC)));
  assert.ok(!b.ledger.knows(addr(0xA), hash(0xC)) && !b.ledger.knowsTx(addr(0xA), hash(0xB))); // a nonce is no transaction
  assert.deepEqual([b.state.get("x", "k"), b.state.keys("y"), b.state.get("z", "k")], ["2", ["k"], undefined]);
  b.state.delete("x", "k");
  assert.equal(b.state.get("x", "k"), undefined);
  clock.t += 15 * 86_400;
  b.ledger.prune();
  assert.ok(!b.ledger.knows(addr(0xA), hash(0xB)));
  b.close();
});

test("a clock that is set back doesn't hide a stop", () => {
  const file = join(mkdtempSync(join(tmpdir(), "latch-")), "latch.json");
  let t = 10_000_000;
  const latch = latchReader(file, AREAS, { now: () => t });
  assert.equal(latch.stopped("all"), undefined);
  t -= 3_600_000;
  changeLatch(file, AREAS, () => ({ stops: { all: { at: 1, by: "x", why: "y" } } }));
  assert.equal(latch.stopped("all")?.by, "x");
});

// ── How the wallets stand ─────────────────────────────────────────────────

test("a wallet signed over to a contract stops everything, also right after a start; where that is meant, nothing", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 2);
  w.chain.code = `0xef0100${"ab".repeat(20)}`;
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /signed over to the contract 0x(ab){20} \(EIP-7702\)/);
  await s.open("dana", "", { sameKeys: true });
  await w.pass(s, 10); // the same one doesn't count again
  assert.equal(s.stopped(), undefined);
  w.chain.code = "0x"; // given back, and signed over once more, to another
  await w.pass(s, 2);
  w.chain.code = `0xef0100${"cd".repeat(20)}`;
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /0x(cd){20}/);

  const free = world({ over: { contracts: true } }), f = free.make();
  await free.pass(f, 2);
  free.chain.code = `0xef0100${"ab".repeat(20)}`;
  await free.pass(f, 4);
  assert.equal(f.stopped(), undefined);

  const before = world(), b = before.make(); // it was so when the watch first saw it: told, and nobody can say since when
  before.chain.code = `0xef0100${"ab".repeat(20)}`;
  await before.pass(b, 30);
  assert.equal(b.stopped(), undefined);
  assert.deepEqual(before.told.map((t) => t.kind === "doubt" && t.why), ["odd"]);
});

test("a transaction signed with the key that isn't in the list stops everything, though no token moved", async () => {
  const w = world(), s = w.make(), signer = s.signer(agent);
  await w.pass(s, 30);
  await signer.signTransaction(plain);
  await signer.signTransaction({ ...plain, maxFeePerGas: 2n }); // the same number, sent again with more gas
  w.chain.number = 2; // the list knows number 1 only, and the wallet stood at 0
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /1 transaction was signed with the key of 0x\w+ \(agent 1\) that this service never signed \(its number went from 0 to 2\)/);

  const fine = world(), f = fine.make(), g = f.signer(agent);
  await fine.pass(f, 30);
  await g.signTransaction({ ...plain, nonce: 0 });
  await g.signTransaction(plain);
  fine.chain.number = 2;
  await fine.pass(f, 30);
  assert.equal(f.stopped(), undefined);
  assert.deepEqual(fine.told, []);

  const elsewhere = world({ over: { sends: true } }), e = elsewhere.make();
  await elsewhere.pass(e, 30);
  elsewhere.chain.number = 9;
  await elsewhere.pass(e, 30);
  assert.equal(e.stopped(), undefined);
});

test("what was signed while the watch was just starting is told only; the number counts from there on", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 4);
  w.chain.number = 1;
  await w.pass(s, 4);
  assert.equal(s.stopped(), undefined);
  assert.deepEqual(w.told.map((t) => t.kind === "doubt" && t.why), ["quiet"]);
  await w.pass(s, 30);
  w.chain.number = 2;
  await w.pass(s, 2);
  assert.ok(s.stopped());
});

test("a theft the first node leaves out is found by the balance and the second node", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.chain.hides = true;
  w.leave(hash(1), THIEF, 7n, hash(66));
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /0\.000007 USDC left/);
});

test("a balance that fell without a word from either node is told and stops nothing; nodes that don't agree are asked again", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.chain.token -= 3_000_000n;
  await w.pass(s, 10);
  assert.equal(s.stopped(), undefined);
  assert.match(w.told.map((t) => t.kind === "doubt" && `${t.why} ${t.finding.what}`).join("|"), /^odd 3 USDC are missing from 0x\w+ \(agent 1\): its balance fell between blocks \d+ and \d+, and neither node says where to$/);

  // A second node that doesn't search at all, as some public ones
  const mute = world(), m = mute.make();
  await mute.pass(m, 30);
  mute.chain.secondSearches = false;
  mute.chain.token -= 3_000_000n;
  await mute.pass(m, 2);
  assert.match(m.status().chain.error!, /doesn't know books:/);
  await mute.pass(m, 20);
  assert.equal(m.status().chain.error, undefined);
  assert.match(mute.told.map((x) => x.kind === "doubt" && `${x.why} ${x.finding.what}`).join("|"), /^unknown 3 USDC are missing .* one node doesn't say where to, and the other can't be asked$/);

  const two = world(), t = two.make();
  await two.pass(t, 30);
  two.chain.secondToken = two.chain.token - 1n;
  await two.pass(t, 4);
  assert.match(t.status().chain.error!, /how the wallets stand: two nodes don't agree on the balance/);
  two.chain.secondToken = undefined;
  await two.pass(t, 4);
  assert.equal(t.status().chain.error, undefined);
  assert.deepEqual(two.told, []);
});

test("a database from before 0.2 is taken over: what was signed then covers itself, not what comes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selflatch-")), old = new DatabaseSync(join(dir, "selflatch.db"));
  old.exec("CREATE TABLE selflatch_signed (wallet TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, paid TEXT, PRIMARY KEY (wallet, what)) WITHOUT ROWID");
  old.prepare("INSERT INTO selflatch_signed VALUES (?, ?, ?, 0, NULL)").run(agent.address.toLowerCase(), `tx:${hash(5)}`, T0);
  old.close();
  const w = world({ dir });
  assert.equal(w.store.ledger.knowsTx(agent.address, hash(5)), true);
  assert.equal(w.store.ledger.numbers(agent.address, 0, 10), 1);
  w.store.ledger.sent(agent.address, hash(6), 3);
  w.store.ledger.sent(agent.address, hash(7), 3);
  assert.deepEqual([w.store.ledger.numbers(agent.address, 0, 3), w.store.ledger.numbers(agent.address, 3, 4)], [1, 2]);
});

// ── Decoys, the fire drill, the trail ─────────────────────────────────────

test("a decoy: money that moves from it stops everything, and so does a request to sign with it", async () => {
  const bait = privateKeyToAccount(generatePrivateKey());
  for (const how of ["moves", "asked"]) {
    const w = world({ over: { decoys: () => [{ address: bait.address, name: "old float" }] } }), s = w.make();
    await w.pass(s, 4); // also right after a start
    if (how === "moves") w.leave(hash(1), THIEF, 3n, undefined, bait.address);
    else await assert.rejects(s.signer(bait).signTypedData(pay(hash(1))), Latched);
    await w.pass(s, 2);
    assert.match(s.stopped()!.why, how === "moves" ? /the decoy 0x\w+ \(old float\) was used/ : /asked this service to sign for the decoy/);
    await s.open("dana"); // no wallet of the service's own was robbed
  }
});

test("a canary that isn't heard means that a theft wouldn't be found; one that is stops nothing", async () => {
  const bird = addr(0xca), w = world({ over: { canary: { wallet: bird, every: 3_600 } } }), s = w.make();
  await w.pass(s, 50);
  w.leave(hash(1), bird, 1n, undefined, bird);
  await w.pass(s, 50);
  assert.deepEqual(w.told, []);
  await w.pass(s, 20);
  assert.deepEqual(w.told.map((t: Told) => t.kind === "blind" && t.what), ["canary"]);
  assert.match(w.told.map((t: Told) => t.kind === "blind" && t.error).join(), /hasn't been found for 6\d minutes/);
  w.leave(hash(2), bird, 1n, undefined, bird);
  await w.pass(s, 2);
  assert.deepEqual([w.kinds().at(-1), s.stopped()], ["sees-again", undefined]);
});

test("stolen money is followed from address to address, up to one that many use", async () => {
  const w = world(), s = w.make(), exchange = addr(0xe), mule = addr(0x11);
  await w.pass(s, 30);
  w.leave(hash(1), THIEF);
  await w.pass(s, 2);
  w.leave(hash(2), mule, 4_000_000n, undefined, THIEF);
  w.clock.t += 2;
  w.leave(hash(3), exchange, 3_000_000n, undefined, mule);
  await w.pass(s, 2);
  for (let i = 0; i < 40; i++) w.leave(hash(1_000 + i), addr(0x900 + i), 50_000n, undefined, exchange);
  await w.pass(s, 2);
  await w.pass(s, 20);
  const moved = w.told.flatMap((t) => (t.kind === "moved" ? [t.moved] : []));
  assert.equal(moved[1]?.hops.length, 40);
  assert.deepEqual(moved.map((m, i) => [i ? [] : m.hops.map((h) => `${Number(h.from)}>${Number(h.to)} ${h.value}`), m.busy.map(Number)]), [[[`${0xbad}>${0x11} 4000000`, `${0x11}>${0xe} 3000000`], []], [[], [0xe]]]);
  await s.open("dana", "", { sameKeys: true });
  w.leave(hash(4), mule, 1n, undefined, THIEF);
  await w.pass(s, 4);
  assert.equal(w.kinds().at(-1), "opened");
});

test("still shut is said after an hour and every day; blind for too long, nothing is signed if that was asked for", async () => {
  const w = world({ over: { maxBlind: 600 } }), s = w.make();
  await w.pass(s, 30);
  w.chain.down = true;
  await w.pass(s, 8);
  await s.signer(agent).signTypedData(pay(hash(1)));
  await w.pass(s, 4);
  await assert.rejects(s.signer(agent).signTypedData(pay(hash(2))), Blind);
  await s.signer(agent, { whileShut: true }).signTypedData(pay(hash(3)));
  const again = w.make(); // a restart doesn't make it see
  assert.throws(() => again.assertOpen(), Blind);
  w.chain.down = false;
  await w.pass(s, 2);
  s.assertOpen();
  s.stop("dana", "by hand");
  await w.pass(s, 50);
  assert.equal(w.kinds().filter((k) => k === "still-shut").length, 0);
  await w.pass(s, 24 * 60 + 60);
  assert.equal(w.kinds().filter((k) => k === "still-shut").length, 2);
});

test("once a day a payment of its own is taken for a stranger's, and has to be found", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  await s.signer(agent).signTypedData(pay(hash(7)));
  w.leave(hash(1), SHOP, 5_000_000n, hash(7));
  await w.pass(s, 30);
  assert.equal(w.store.state.get("guard", "tested") !== undefined, true);
  assert.deepEqual(w.told, []);
  await w.pass(s, 20 * 60);
  await s.signer(agent).signTypedData(pay(hash(8)));
  w.leave(hash(2), SHOP, 5_000_000n, hash(8));
  await w.pass(s, 2);
  w.chain.logs = w.chain.logs.filter((l) => l.topics[1] !== `0x${agent.address.slice(2).toLowerCase().padStart(64, "0")}`); // the node forgets
  await w.pass(s, 6 * 60);
  assert.deepEqual(w.told.map((t: Told) => t.kind === "blind" && t.what), ["test"]);
  assert.equal(s.stopped(), undefined);
});
