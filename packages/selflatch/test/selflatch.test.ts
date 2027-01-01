// Everything put together (selflatch.ts) with a real database and a real latch file; the chain is fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, hexToBigInt, keccak256, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSelflatch, Latched, type SelflatchOptions, type Told } from "../src/index.ts";
import { AREAS, changeLatch, latchReader } from "../src/latch.ts";
import { openStore } from "../src/sqlite.ts";

const T0 = 1_800_000_000, USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex, addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
const agent = privateKeyToAccount(generatePrivateKey()), THIEF = addr(0xbad), SHOP = addr(0x500);

/** A chain of two-second blocks that two nodes know. */
function world(o: { dir?: string; over?: Partial<SelflatchOptions>; second?: boolean; clock?: { t: number } } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "selflatch-")), clock = o.clock ?? { t: T0 }, told: Told[] = [], logs: string[] = [];
  const chain = { logs: [] as { address: Address; topics: Hex[]; data: Hex; transactionHash: Hex; blockNumber: Hex }[], down: false, secondKnows: true };
  const head = () => BigInt(Math.floor((clock.t - T0) / 2) + 10_000);
  const receipt = (tx: Hex) => {
    const mine = chain.logs.filter((l) => l.transactionHash === tx);
    if (!mine.length) throw Object.assign(new Error("no receipt"), { name: "TransactionReceiptNotFoundError" });
    return { status: "success", blockNumber: BigInt(mine[0]!.blockNumber), logs: mine };
  };
  const client = {
    chain: { id: 8453, blockTime: 2_000 },
    getBlockNumber: async () => { if (chain.down) throw new Error("fetch failed"); return head(); },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(T0) + (blockNumber - 10_000n) * 2n }),
    getTransactionReceipt: async ({ hash: tx }: { hash: Hex }) => receipt(tx),
    request: async ({ params: [q] }: { params: [{ topics: [Hex[], Hex[]]; fromBlock: Hex; toBlock: Hex }] }) =>
      chain.logs.filter((l) => q.topics[0].includes(l.topics[0]!) && q.topics[1].includes(l.topics[1]!) && hexToBigInt(l.blockNumber) >= hexToBigInt(q.fromBlock) && hexToBigInt(l.blockNumber) <= hexToBigInt(q.toBlock)),
  };
  const second = { getBlockNumber: async () => head(), getTransactionReceipt: async ({ hash: tx }: { hash: Hex }) => { if (!chain.secondKnows) throw Object.assign(new Error("x"), { name: "TransactionReceiptNotFoundError" }); return receipt(tx); } };
  const put = (event: "Transfer" | "AuthorizationUsed", args: object, tx: Hex, data: Hex = "0x") => chain.logs.push({ address: USDC, topics: encodeEventTopics({ abi, eventName: event, args } as never) as Hex[], data, transactionHash: tx, blockNumber: `0x${head().toString(16)}` });
  const leave = (tx: Hex, to: Address, value = 5_000_000n, nonce?: Hex) => {
    if (nonce) put("AuthorizationUsed", { authorizer: agent.address, nonce }, tx);
    put("Transfer", { from: agent.address, to }, tx, encodeAbiParameters([{ type: "uint256" }], [value]));
  };
  const file = join(dir, "latch.json"), store = openStore(join(dir, "selflatch.db"), { now: () => clock.t });
  const make = () => createSelflatch({
    client: client as never, ...(o.second === false ? {} : { second: second as never }), token: { address: USDC }, wallets: async () => [{ address: agent.address, name: "agent 1" }],
    file, ledger: store.ledger, state: store.state, now: () => clock.t, log: (l) => logs.push(l), tell: (t) => void told.push(t), ...o.over,
  });
  const pass = async (s: ReturnType<typeof make>, minutes: number) => { for (let i = 0; i < minutes; i += 2) ((clock.t += 120), await s.round()); };
  return { dir, file, clock, told, logs, chain, leave, make, pass, store, kinds: () => told.map((t) => t.kind) };
}
const pay = (nonce: Hex) => ({
  domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC }, primaryType: "TransferWithAuthorization",
  types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
  message: { from: agent.address, to: SHOP, value: 5_000_000n, validAfter: 0n, validBefore: 9_999_999_999n, nonce },
}) as const;
const plain = { chainId: 8453, type: "eip1559", to: USDC, data: "0x", nonce: 1, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } as const;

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
  again.open("dana", "keys replaced");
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
  again.open("dana");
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
  s.open("dana");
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
  assert.doesNotMatch(readFileSync(w.file, "utf8"), /signed|signature/);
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
  const w = world(), s = w.make(), signer = s.signer(agent), good = pay(hash(7));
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
  w.make().open("dana", "keys replaced");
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
  assert.deepEqual(w.kinds().slice(2), ["recover-failed"]);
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
