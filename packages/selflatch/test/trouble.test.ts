// What four reviewers found before 0.2 went out: nodes that are wrong, floods, full disks, and thieves who know how this works.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, keccak256, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hush } from "../src/hush.ts";
import { Latched, type State } from "../src/index.ts";
import { openStore } from "../src/sqlite.ts";
import { addr, agent, hash, pay, plain, SHOP, THIEF, world } from "./world.ts";

test("a node that stands still is said to be blind, and a theft counts once it goes on", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  w.chain.newest = await w.client.getBlockNumber();
  w.leave(hash(1), THIEF, 900n, hash(66));
  await w.pass(s, 60);
  assert.deepEqual([s.stopped(), w.kinds()], [undefined, ["blind"]]);
  assert.match(s.status().chain.error!, /stands still/);
  w.chain.newest = undefined;
  await w.pass(s, 2);
  assert.ok(s.stopped());
});

test("one wrong word about how far the chain is: nothing is read twice, skipped or taken for a theft", async () => {
  for (const wrong of [0n, 9_500n, 25_000n]) {
    const w = world(), s = w.make(), signer = s.signer(agent);
    await w.pass(s, 30);
    await signer.signTypedData(pay(hash(7)));
    w.leave(hash(1), SHOP, 5_000_000n, hash(7));
    await w.pass(s, 15 * 24 * 60); // long enough for the list to have forgotten old things
    w.chain.newest = wrong;
    await s.round();
    assert.ok(s.status().chain.error, String(wrong));
    w.chain.newest = undefined;
    await w.pass(s, 4);
    assert.deepEqual([s.stopped(), s.status().chain.error, w.told], [undefined, undefined, []], String(wrong));
    w.leave(hash(2), THIEF, 900n, hash(66));
    await w.pass(s, 2);
    assert.ok(s.stopped(), String(wrong));
  }
});

test("a flood of empty transfers that names the wallet: honest payments go on, nobody is blind, and a thief behind it is found", async () => {
  const w = world({ over: { maxBlind: 1_800 } }), s = w.make(), signer = s.signer(agent);
  await w.pass(s, 30);
  w.chain.most = 50;
  await signer.signTypedData(pay(hash(7)));
  for (let i = 0; i < 200; i++) w.leave(hash(1_000 + i), SHOP, 0n);
  w.leave(hash(1), SHOP, 5_000_000n, hash(7)); // in the same block
  await w.pass(s, 120);
  assert.deepEqual([s.stopped(), s.status().chain.error, w.kinds()], [undefined, undefined, ["noise"]]);
  s.assertOpen();
  // A plain transfer with the stolen key in the middle of the next flood: the search can't see it, the wallet's number does
  for (let i = 0; i < 200; i++) w.leave(hash(2_000 + i), SHOP, 0n);
  w.leave(hash(2), THIEF, 900n);
  w.chain.number = 1;
  w.chain.native = 5n;
  await w.pass(s, 4);
  assert.match(s.stopped()!.why, /never signed \(its number went from 0 to 1\)/);
});

test("where the number says nothing, money that is missing behind a flood is told, and not every two minutes", async () => {
  const w = world({ over: { sends: true } }), s = w.make();
  await w.pass(s, 30);
  w.chain.most = 50;
  for (let n = 0; n < 5; n++) {
    for (let i = 0; i < 200; i++) w.leave(hash(1_000 + 200 * n + i), SHOP, 0n);
    w.leave(hash(1 + n), THIEF, 900n);
    await w.pass(s, 2);
  }
  const doubts = w.told.filter((t) => t.kind === "doubt");
  assert.equal(doubts.length, 1);
  assert.match(doubts[0]!.kind === "doubt" ? doubts[0]!.finding.what : "", /0\.0009 USDC are missing .* somebody filled the chain there/);
  assert.equal(s.status().chain.error, undefined);
});

test("a stolen key's authorization, handed in through a transaction of the wallet's own, is a theft all the same", async () => {
  const w = world(), s = w.make(), signer = s.signer(agent);
  await w.pass(s, 30);
  const tx = keccak256(await signer.signTransaction(plain));
  w.chain.number = 1;
  w.leave(tx, THIEF, 900n, hash(66));
  await w.pass(s, 2);
  assert.match(s.stopped()!.why, /an authorization this service never signed/);
});

test("a full disk: the chain is looked at all the same, and a theft stops this process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selflatch-")), store = openStore(join(dir, "s.db"));
  let full = false;
  const state: State = { ...store.state, set: (...a) => { if (full) throw new Error("database or disk is full"); store.state.set(...a); } };
  const w = world({ over: { state } }), s = w.make();
  await w.pass(s, 30);
  full = true;
  w.clock.t += 6 * 3_600; // several parts to read, and how far it got can't be written down after any of them
  w.leave(hash(1), THIEF, 900n, hash(66));
  await w.pass(s, 2);
  assert.ok(s.stopped());
  assert.ok(w.kinds().includes("latched"));
});

test("a wallet robbed while everything is shut is told too; one found while it is being opened keeps it shut", async () => {
  const two = privateKeyToAccount(generatePrivateKey()), wallets = [{ address: agent.address, name: "A" }, { address: two.address, name: "B" }];
  let give: readonly { address: string; name: string }[] = wallets, during: (() => Promise<void>) | undefined;
  const w = world({ over: { books: false, wallets: async () => { await during?.(); return give; } } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF, 1n, hash(66));
  await w.pass(s, 2);
  give = [wallets[1]!]; // A was replaced
  let once = true;
  during = async () => {
    if (!once) return;
    once = false;
    w.leave(hash(2), THIEF, 2n, undefined, two.address);
    w.clock.t += 120;
    await s.round();
  };
  await assert.rejects(s.open("dana"), new RegExp(`the key of ${two.address}`));
  assert.deepEqual(w.kinds(), ["latched", "robbed"]);
  assert.ok(s.stopped());
});

test("wallets that were given up: what leaves them is told a few times an hour and stops nothing", async () => {
  const gone = privateKeyToAccount(generatePrivateKey()), w = world({ over: { books: false, old: () => [{ address: gone.address }] } }), s = w.make();
  await w.pass(s, 30);
  for (let i = 0; i < 40; i++) {
    w.leave(hash(1 + i), THIEF, 1n, undefined, gone.address);
    await w.pass(s, 2);
  }
  assert.equal(s.stopped(), undefined);
  const doubts = w.told.filter((t) => t.kind === "doubt");
  assert.ok(doubts.length <= 10 && doubts.some((d) => (d.missed ?? 0) > 20), String(doubts.length));
});

test("a wallet that something else used until it was given to us: that is no theft, what comes after is", async () => {
  const moved = privateKeyToAccount(generatePrivateKey()), all = [{ address: agent.address as string }], w = world({ over: { books: false, wallets: () => all } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), SHOP, 5n, undefined, moved.address);
  await w.pass(s, 2);
  all.push({ address: moved.address });
  await w.pass(s, 4);
  assert.deepEqual([s.stopped(), w.kinds()], [undefined, ["doubt"]]);
  w.leave(hash(2), THIEF, 5n, undefined, moved.address);
  await w.pass(s, 2);
  assert.ok(s.stopped());
});

test("a node that says 0, or nothing, when a wallet's number is asked for first: no theft is made of it later", async () => {
  for (const wrong of ["0x0", "0x", null]) {
    const w = world(), s = w.make(), second = w.second.request;
    w.chain.number = 57;
    w.second.request = async (r) => (r.method === "eth_getTransactionCount" ? (wrong as never) : second(r));
    await w.pass(s, 40);
    w.second.request = second;
    await w.pass(s, 60);
    assert.deepEqual([s.stopped(), w.told], [undefined, []], String(wrong));
    w.chain.number = 58;
    w.chain.native = 1n;
    await w.pass(s, 2);
    assert.ok(s.stopped());
  }
});

test("two watches for two chains in one database: each would undo the other's, so the second one says no", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 4);
  const other = world({ clock: w.clock, over: { ledger: w.store.ledger, state: w.store.state, client: { ...w.client, chain: { id: 10, blockTime: 2_000 } } as never } }), s2 = other.make();
  await other.pass(s2, 2);
  assert.match(s2.status().chain.error!, /belongs to the watch of 8453:0x833589/);
  await w.pass(s, 2);
  assert.equal(s.status().chain.error, undefined);
});

test("stop while a signature waits for something else: it isn't made", async () => {
  let wait: (() => void) | undefined;
  const w = world({ over: { decoys: () => new Promise((done) => (wait = () => done([]))) } }), s = w.make();
  const signing = s.signer(agent).signTypedData(pay(hash(7)));
  await Promise.resolve();
  s.stop("dana", "now");
  wait!();
  await assert.rejects(signing, Latched);
});

test("what the token is asked for: others' signatures handed in pass, and what can't be read doesn't, also with `calls`", async () => {
  const w = world({ over: { brakes: { calls: true, most: 1n } } }), signer = w.make().signer(agent);
  const abi = parseAbi(["function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", "function mint(address,uint256)"]);
  await signer.signTransaction({ ...plain, data: encodeFunctionData({ abi, functionName: "transferWithAuthorization", args: [SHOP, THIEF, 9n, 0n, 1n, hash(1), 27, hash(2), hash(3)] }) });
  await signer.signTransaction({ ...plain, to: THIEF, data: "0x12345678" });
  await assert.rejects(signer.signTransaction({ ...plain, data: encodeFunctionData({ abi, functionName: "mint", args: [THIEF, 9n] }) }), /can't be read/);
});

test("stolen money: small change scattered by the thief neither hides where the rest goes nor makes it look like an exchange", async () => {
  const w = world(), s = w.make(), mule = addr(0x11), exchange = addr(0xe);
  await w.pass(s, 10);
  for (let i = 0; i < 20; i++) w.leave(hash(500 + i), addr(0x700 + i), 50_000_000n, undefined, exchange); // it has always paid many
  await w.pass(s, 20);
  w.leave(hash(1), THIEF, 900_000_000n);
  await w.pass(s, 2);
  for (let i = 0; i < 60; i++) w.leave(hash(1_000 + i), addr(0x900 + i), 1n, undefined, THIEF);
  w.leave(hash(2), agent.address, 1_000_000n, undefined, THIEF); // back to where it came from
  w.leave(hash(3), mule, 899_000_000n, undefined, THIEF);
  await w.pass(s, 4);
  w.leave(hash(4), exchange, 899_000_000n, undefined, mule);
  w.leave(hash(5), addr(0x77), 100_000_000n, undefined, exchange); // somebody else's
  await w.pass(s, 10);
  const moved = w.told.flatMap((t) => (t.kind === "moved" ? [t.moved] : []));
  assert.deepEqual(moved.flatMap((m) => m.hops.map((h) => `${Number(h.from)}>${Number(h.to)}`)), [`${0xbad}>${0x11}`, `${0x11}>${0xe}`]);
  assert.deepEqual(moved.flatMap((m) => m.busy.map(Number)), [0xe]);
});

test("a few times in a while, the rest is counted", () => {
  const m = new Map<string, string>(), state = { get: (s: string, k: string) => m.get(s + k), set: (s: string, k: string, v: string) => void m.set(s + k, v) } as State;
  assert.deepEqual([1, 2, 3, 4, 5].map((t) => hush(state, t, "x", 2, 100)), [{ missed: 0 }, { missed: 0 }, undefined, undefined, undefined]);
  assert.deepEqual([hush(state, 101, "x", 2, 100), hush(state, 102, "x", 2, 100), hush(state, 300, "x", 2, 100), hush(state, 5, "x", 2, 100)], [{ missed: 3 }, { missed: 0 }, { missed: 0 }, { missed: 0 }]);
});

test("wallets() that never answers: it is told, and the watch goes on once it does", async (t) => {
  let hang = false;
  const w = world({ over: { wallets: () => (hang ? new Promise(() => {}) : [{ address: agent.address }]) } }), s = w.make();
  await w.pass(s, 30);
  hang = true;
  w.clock.t += 120;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settled = () => new Promise((r) => setImmediate(r)), stuck = s.round();
  await settled();
  hang = false;
  w.leave(hash(1), THIEF, 900n, hash(66));
  w.clock.t += 600;
  void s.round(); // the same one still
  assert.equal(s.stopped(), undefined);
  w.clock.t += 600;
  await s.round();
  assert.deepEqual([w.kinds()[0], !!s.stopped()], ["blind", true]);
  await settled();
  t.mock.timers.tick(30_000); // and the old one comes to an end too
  await stuck;
});

test("a clock that was a week ahead at the start: nothing is called quiet for a week", async () => {
  const w = world();
  w.clock.t += 7 * 86_400;
  w.make();
  w.clock.t -= 7 * 86_400;
  const s = w.make();
  await w.pass(s, 100);
  w.leave(hash(1), THIEF, 900n, hash(66));
  await w.pass(s, 2);
  assert.ok(s.stopped());
});

test("stolen money in one transaction to several, and on in a thousand equal parts: both are followed", async () => {
  const w = world({ over: { books: false } }), s = w.make(), other = addr(0xd0);
  await w.pass(s, 30);
  w.leave(hash(1), other, 50_000_000n);
  w.leave(hash(1), THIEF, 900_000_000n);
  await w.pass(s, 2);
  assert.ok(s.stopped()!.why.toLowerCase().includes(THIEF.toLowerCase()));
  for (let i = 0; i < 1_100; i++) w.leave(hash(1_000 + i), addr(0x11), 818_181n, undefined, THIEF);
  w.leave(hash(2), addr(0x12), 50_000_000n, undefined, other);
  await w.pass(s, 6);
  const hops = w.told.flatMap((t) => (t.kind === "moved" ? t.moved.hops : []));
  assert.ok(hops.some((h) => h.to === addr(0x11) && h.value > 800_000_000n) && hops.some((h) => h.to === addr(0x12)));
});

test("one wrong number at the first look: an hour later it is said and put right, and a theft after that is found", async () => {
  const w = world(), s = w.make();
  w.chain.numberSays = "0xffffff";
  await w.pass(s, 4);
  w.chain.numberSays = undefined;
  await w.pass(s, 90);
  assert.match(JSON.stringify(w.told), /has signed 0 transactions and not 16777215/);
  w.chain.number = 1;
  w.chain.native = 7n;
  await w.pass(s, 4);
  assert.match(s.stopped()!.why, /1 transaction was signed with the key/);
});

test("a wallet that is signed for but not watched is said loudly, once", async () => {
  const w = world({ over: { wallets: () => [{ address: addr(5) }] } }), signer = w.make().signer(agent);
  await signer.signTypedData(pay(hash(7)));
  await signer.signTypedData(pay(hash(8)));
  assert.equal(w.logs.filter((l) => /wallets\(\) doesn't give it/.test(l)).length, 1);
  const s = w.make(); // somebody opens accounts by the hundred: that mustn't be heard by the hundred
  for (let i = 0; i < 12; i++) await s.signer(privateKeyToAccount(generatePrivateKey())).signMessage({ message: "x" });
  assert.ok(w.kinds().filter((k) => k === "setup").length <= 5);
});

test("a full disk after a theft: it is told once, and written down when there is room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "full-")), store = openStore(join(dir, "s.db"));
  let full = false;
  const w = world({ over: { state: { ...store.state, set: (...a) => { if (full) throw new Error("disk full"); store.state.set(...a); } } } }), s = w.make();
  await w.pass(s, 30);
  full = true;
  w.leave(hash(1), THIEF, 9n, hash(66));
  await w.pass(s, 60);
  assert.equal(w.kinds().filter((k) => k === "latched").length, 1);
  full = false;
  await w.pass(s, 2);
  assert.ok(store.state.get("guard", "latched"));
});

test("what somebody does with a key given up long ago doesn't hide that money is missing from a wallet in use", async () => {
  const gone = privateKeyToAccount(generatePrivateKey()), w = world({ over: { sends: true, old: () => [{ address: gone.address }] } }), s = w.make();
  await w.pass(s, 30);
  for (let i = 0; i < 8; i++) w.leave(hash(1 + i), THIEF, 1n, undefined, gone.address);
  await w.pass(s, 2);
  w.chain.token -= 900_000_000n;
  await w.pass(s, 64);
  assert.ok(w.told.some((t) => t.kind === "doubt" && /900 USDC are missing/.test(t.finding.what)));
});

test("another process that starts while the latch is being shut doesn't open it again", () => {
  const w = world(), before = w.make();
  before.stop("me", "odd");
  const text = readFileSync(w.file, "utf8"), at = statSync(w.file).ino;
  w.make();
  assert.deepEqual([readFileSync(w.file, "utf8"), statSync(w.file).ino], [text, at]);
});

test("a theft, opened by a script, then stopped by hand: that is no theft, and the next one is told like the first", async () => {
  let got = 0;
  const w = world({ over: { recover: async () => void got++ } }), s = w.make();
  await w.pass(s, 30);
  w.leave(hash(1), THIEF, 9n, hash(66));
  await w.pass(s, 2);
  assert.equal(got, 1);
  const script = w.make();
  await script.open("me", "", { sameKeys: true });
  script.stop("me", "odd");
  await w.pass(s, 4);
  assert.equal(got, 1);
  await script.open("me");
  w.leave(hash(2), THIEF, 9n, hash(67));
  await w.pass(s, 2);
  assert.deepEqual([got, w.kinds().filter((k) => k === "latched").length], [2, 2]);
});

test("getting the money out may sign for as long as it likes, and a wallet is said to be unwatched once", async () => {
  const w = world({ over: { wallets: () => [{ address: addr(5) }] } }), s = w.make(), good = pay(hash(1)), long = { ...good, message: { ...good.message, validBefore: 2n ** 256n - 1n } };
  await assert.rejects(s.signer(agent).signTypedData(long), /are the most/);
  for (let i = 0; i < 5; i++) await s.signer(agent, { whileShut: true }).signTypedData(long);
  assert.equal(w.logs.filter((l) => /doesn't give it/.test(l)).length, 1);
});

test("nodes that say 0 for over an hour and then the right number again: no theft; one transaction more is", async () => {
  const w = world(), s = w.make();
  w.chain.number = 500;
  await w.pass(s, 30);
  w.chain.numberSays = "0x0";
  await w.pass(s, 90);
  w.chain.numberSays = undefined;
  await w.pass(s, 30);
  assert.equal(s.stopped(), undefined);
  w.chain.number = 501;
  w.chain.native = 7n;
  await w.pass(s, 4);
  assert.match(s.stopped()!.why, /1 transaction was signed with the key/);
});

test("a short look at a wrong clock doesn't end the quiet time", async () => {
  const w = world({ over: { restored: 1_800_000_000 } }), quiet = w.make().status().quietUntil;
  w.clock.t -= 5 * 3_600;
  w.make();
  w.clock.t += 5 * 3_600;
  const s = w.make();
  await s.round();
  assert.ok(s.status().quietUntil >= quiet);
});

test("a latch file that can't be replaced is found out at the start", () => {
  const w = world();
  mkdirSync(w.file);
  assert.throws(() => w.make(), /can't be written .*it isn't a file/);
});
