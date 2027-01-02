// Ways found to lock the signer falsely, to hide a grant from the owner's button, to slow its eye and to keep money from going home. None of
// them let money out; all are closed, and stay so.

import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { encodeAbiParameters, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { RULES, WATCH } from "./limits.ts";
import { phones } from "../src/phones.ts";
import { FEE, localSigner } from "./local.ts";
import { adopt, agents, call, lock, nonce, now, order, owner, revoke, sign, someone, topUp, transfer, type Agent, type S } from "./kit.ts";

let s: S;
const SHOP = someone(), THIEF = someone(), quiet = 2 + Math.ceil(WATCH.quiet / 60), env = { OWNERS: owner.address, PHONE_NTFY: "a-long-random-topic" };
const pass = async (minutes: number) => { for (let i = 0; i < minutes; i++) (mock.timers.tick(60_000), await s.alarm()); };
const file = () => `${mkdtempSync("/tmp/holes-")}/b.db`, subjects = () => s.mails.map((m) => m.subject.replace(/^\[.*?\] /, ""));
before(() => mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 }));
after(() => mock.timers.reset());
beforeEach(() => { s?.close(); s = localSigner({ env }); });
/** An agent that has been watched for long enough. */
const known = async () => { const [a] = await agents(s, 1) as [Agent]; await sign(s, transfer(a, SHOP, 1, nonce())); await pass(quiet); return a; };

test("the keys move here: what the server signed itself just before may be cashed for a while yet; they go back: what it signs then is no theft either", async () => {
  await pass(quiet);
  const own = nonce(), a = await adopt(s);
  await sign(s, transfer(a, SHOP, 1_000, nonce()));
  await pass(2);
  s.happens({ from: a.address, to: SHOP, value: 5_000n, nonce: own });
  await pass(2);
  assert.equal(await lock(s), null);
  await pass(quiet);
  await order(s, "open", "back");
  s.happens({ from: a.address, to: SHOP, value: 5_000n, nonce: nonce() });
  await pass(2);
  assert.equal(await lock(s), null);
  await sign(s, transfer(a, SHOP, 1_000, nonce())); // and here again
  await pass(quiet);
  s.happens({ from: a.address, to: THIEF, value: 5_000n, nonce: nonce() });
  await pass(1);
  assert.equal((await lock(s))?.theft, true);
});

test("another agent asked about the same grant in the same request doesn't keep the real one's ending out", async () => {
  const [a, b] = await agents(s, 2) as [Agent, Agent];
  for (const g of [5, 6]) s.chain.grants.set(g, { owner: someone(), agent: a.address, spent: 0n });
  await sign(s, topUp(a, 5), topUp(b, 5));
  await call(s, "/keep", { grants: [{ agent: a.address, key: a.key, grant: 6 }, { agent: b.address, key: b.key, grant: 6 }] });
  await s.settle();
  const r = await order(s, "revokes");
  assert.deepEqual([r.kept, r.endings!.map((e) => e.grants)], [2, [2]]);
});

test("the owner's button: no grant that is over, and those who can lose most come first, however many others somebody made", async () => {
  const [a, t] = await agents(s, 2) as [Agent, Agent], user = someone(), thief = someone();
  s.chain.grants.set(5, { owner: user, agent: a.address, spent: 0n });
  s.chain.balance.set(user.toLowerCase(), 80_000_000n);
  s.chain.balance.set(thief.toLowerCase(), 90_000_000n);
  for (let i = 0; i < 400; i++) s.chain.grants.set(1_000 + i, { owner: thief, agent: t.address, spent: 1n, ...(i < 40 ? { expiry: Math.floor(Date.now() / 1000) + 100 } : {}) });
  await sign(s, topUp(a, 5));
  for (let i = 0; i < 400; i += 200) await call(s, "/keep", { grants: Array.from({ length: 200 }, (_, j) => ({ agent: t.address, key: t.key, grant: 1_000 + i + j })) });
  mock.timers.tick(200_000);
  const r = await order(s, "revokes"), id = (5).toString(16).padStart(64, "0") + a.address.slice(2).toLowerCase().padStart(64, "0");
  assert.deepEqual([r.kept, r.endings!.reduce((n, e) => n + e.grants, 0), r.endings!.findIndex((e) => e.data.includes(id))], [401, 361, 0]);
});

test("a refund that whoever has the key canceled is signed anew at once, also while it is locked; one that arrived isn't", async () => {
  const a = await known(), n = nonce(), back = async (v: number, x: Hex) => (await sign(s, transfer(a, SHOP, v, x, { grants: ["5"] })))[0]!;
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 1_500_000n });
  await order(s, "lock", "x");
  assert.ok((await back(1_500_000, n)).signature);
  assert.equal((await back(1_500_000, nonce())).error?.code, "locked");
  s.cancels(a.address, n);
  mock.timers.tick(61_000);
  const again = nonce();
  assert.ok((await back(1_500_000, again)).signature);
  s.chain.used.add(again.toLowerCase()); // this one arrived
  mock.timers.tick(3 * 3_600_000);
  for (let i = 0; i < 3; i++) (mock.timers.tick(61_000), assert.equal((await back(1_500_000, nonce())).error?.code, "locked"));
});

test("thousands of new agents: an agent that only ends grants isn't watched, many in a day are told, and then it's enough; the next look is never far", async () => {
  for (const a of await agents(s, 50)) await sign(s, revoke(a, 1));
  const eye = async () => (await call<{ eye: { wallets: number } }>(s, "/status", {})).eye.wallets;
  assert.equal(await eye(), 0);
  const codes: (string | undefined)[] = [];
  const odd = Math.ceil(RULES.agents.most / 4);
  // Money of a stranger's own in them and no top-up: somebody makes them. They get a quarter of the places, and everybody else still comes in
  for (const a of await agents(s, odd + 3)) codes.push((await sign(s, transfer(a, SHOP, 1, nonce())))[0]!.error?.code);
  assert.deepEqual([await eye(), codes.filter((c) => c === "limit").length], [odd, 3]);
  codes.length = 0;
  for (const a of await agents(s, RULES.agents.most - odd + 3)) codes.push((await sign(s, topUp(a, 5)))[0]!.error?.code);
  assert.deepEqual([await eye(), codes.filter((c) => c === "limit").length, subjects().filter((x) => /yeni agent/.test(x)).length], [RULES.agents.most, 3, 1]);
  s.db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) INSERT INTO agents (agent, first_at, old, sure) SELECT printf('0x%040x', i), 0, 1, 0 FROM n");
  await s.alarm();
  assert.ok(s.alarms.at! - Date.now() <= 300_000);
});

test("a disk that takes nothing more: a theft is told and nothing is paid, also the owner can lock", async () => {
  const a = await known();
  s.db.exec("CREATE TRIGGER full BEFORE INSERT ON kv BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
  s.happens({ from: a.address, to: THIEF, value: 40_000_000n, nonce: nonce() });
  await pass(5);
  await s.settle();
  assert.equal((await lock(s))?.theft, true);
  assert.equal(subjects().filter((x) => /çalınmış/.test(x)).length, 1);
  assert.equal((await sign(s, transfer(a, SHOP, 1, nonce())))[0]!.error?.code, "locked");
});

test("older code ran here in between and signed: for a while it is only told", async () => {
  s.close();
  const f = file();
  s = localSigner({ env, file: f });
  const a = await known(), n = nonce();
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 9_000_000n });
  await sign(s, transfer(a, SHOP, 3_000_000, n, { grants: ["5"] }));
  s.db.exec("UPDATE signed SET v = NULL, digest = 'x', amounts = NULL WHERE kind = 'refund'"); // as the older code leaves it after a second, smaller one
  s.close();
  s = localSigner({ env, file: f });
  s.happens({ from: a.address, to: SHOP, value: 2_500_000n, nonce: n });
  await pass(2);
  assert.equal(await lock(s), null);
  await pass(quiet);
  s.happens({ from: a.address, to: THIEF, value: 2n, nonce: nonce() });
  await pass(1);
  assert.equal((await lock(s))?.theft, true);
});

test("the address of our fees changes: fees to the one before are ours for two weeks yet, to anybody else's they never are", async () => {
  s.close();
  const f = file(), amount = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
  s = localSigner({ env, file: f });
  const a = await known();
  await sign(s, topUp(a, 5));
  const fee = (to: string) => s.happens({ events: [{ eventName: "ToppedUp", args: { grantId: 5n, agent: a.address }, data: amount(1n) }, { eventName: "FeePaid", args: { grantId: 5n, recipient: to }, data: amount(1_000n) }] });
  s.close();
  s = localSigner({ env: { ...env, OWN_FEE_ADDRESSES: someone() }, file: f });
  fee(FEE);
  await pass(2);
  assert.equal(await lock(s), null);
  fee(THIEF);
  await pass(1);
  assert.equal((await lock(s))?.theft, true);
});

test("a server that comes and goes doesn't ring all night; an older one that says nothing about itself is heard too; an eye that never looked is told", async () => {
  const hear = (version?: string) => call(s, "/status", version ? { version } : {});
  await hear("v1");
  for (let i = 0; i < 24; i++) (await pass(11), await hear());
  await s.settle();
  assert.ok(s.rings.length <= 2, `${s.rings.length}`);
  for (let i = 0; i < 30; i++) (await hear(), await pass(1));
  const before = s.mails.length;
  for (let i = 0; i < 30; i++) (await hear(), await pass(1));
  assert.equal(s.mails.length, before);
  s.close();
  s = localSigner({ env });
  await s.wake();
  mock.timers.tick((WATCH.late + 60) * 1_000);
  await s.wake();
  await s.settle();
  assert.deepEqual(subjects(), ["İmza servisi zinciri göremiyor"]);
});

test("parts of the chain that noise kept unread are older than the book remembers: what was signed since is kept for them", async () => {
  s.close();
  const f = file();
  s = localSigner({ env, file: f });
  const a = await known(), n = nonce();
  await sign(s, transfer(a, SHOP, 2_000, n));
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: n });
  const b = BigInt(s.chain.logs.at(-1)!.blockNumber), skip = () => s.db.prepare("UPDATE selflatch_state SET value = ? WHERE space = 'guard' AND key = 'block-skipped'").run(JSON.stringify([[String(b - 2n), String(b + 2n)]]));
  await pass(2);
  const logs = s.chain.logs.splice(0);
  for (let d = 0; d < 16; d++) {
    s.chain.refuses = undefined;
    skip();
    s.close();
    s = localSigner({ env, file: f });
    mock.timers.tick(86_400_000);
    await sign(s, transfer(a, SHOP, 1, nonce()));
  }
  s.chain.logs.push(...logs);
  await pass(3);
  assert.equal(await lock(s), null);
});

// ── What the last look found ────────────────────────────────────────────

const full = () => s.db.exec("CREATE TRIGGER f1 BEFORE INSERT ON kv BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END; CREATE TRIGGER f2 BEFORE INSERT ON selflatch_state BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END;");
const met = async () => { const [a] = (await agents(s, 1)) as [Agent]; await sign(s, transfer(a, SHOP, 1, nonce())); await pass(quiet); return a; };
const back = async (a: Agent, n: Hex) => (await sign(s, transfer(a, SHOP, 1_500_000, n, { grants: ["5"] })))[0]!;
/** Locked, and the agent got 1.5 USDC from the shop's owner. */
const owed = async () => { const a = await met(); s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 1_500_000n }); await order(s, "lock", "x"); return a; };

test("a server that goes away twice for a little while and then for good: that is told within the night, not a day later", async () => {
  await call(s, "/status", { version: "v1" });
  for (let i = 0; i < 2; i++) (await pass(11), await call(s, "/status", { version: "v1" }), await pass(1));
  const told = () => subjects().filter((x) => x === "Sunucudan ses yok").length;
  await s.settle();
  assert.equal(told(), 2);
  for (let i = 0; i < 42; i++) (mock.timers.tick(600_000), await s.alarm());
  await s.settle();
  assert.equal(told(), 3);
});

test("requests that are refused make no new agents: nobody else is turned away for them", async () => {
  const [x, y] = (await agents(s, 2)) as [Agent, Agent];
  for (let i = 0; i < RULES.agents.most; i++) await sign(s, { ...topUp(x, 5), message: { ...topUp(x, 5).message, fee: "4000000", amount: "9000000" } });
  assert.ok((await sign(s, topUp(y, 6)))[0]!.signature);
});

test("nodes that were down while an agent moved here: what the server had signed itself is no theft", async () => {
  await pass(quiet);
  const a = await adopt(s);
  await sign(s, transfer(a, SHOP, 1_000, nonce()));
  await pass(2);
  s.chain.down = true;
  mock.timers.tick(5 * 60_000);
  s.happens({ from: a.address, to: SHOP, value: 5_000n, nonce: nonce() });
  for (let i = 0; i < quiet; i += 10) (mock.timers.tick(600_000), await s.alarm());
  s.chain.down = false;
  await pass(3);
  assert.ok(!(await lock(s)));
  s.happens({ from: a.address, to: THIEF, value: 5_000n, nonce: nonce() }); // from now on it is
  await pass(2);
  assert.ok((await lock(s))?.theft);
});

test("a refund canceled long ago is found a little later; one that ran out and is canceled afterwards isn't taken off twice", async () => {
  s.close();
  s = localSigner({ env: { ...env, LOG_CHUNK: "9500" } });
  const a = await owed(), n = nonce();
  assert.ok((await back(a, n)).signature);
  mock.timers.tick(400 * 60_000);
  s.cancels(a.address, n);
  mock.timers.tick(60_000);
  const tries: boolean[] = [];
  for (let i = 0; i < 3; i++) (tries.push(!!(await back(a, nonce())).signature), mock.timers.tick(61_000));
  assert.deepEqual(tries, [true, false, false]);
  s.close();
  s = localSigner({ env });
  const b = await owed(), first = nonce(), second = nonce();
  await back(b, first);
  mock.timers.tick(15 * 60_000);
  assert.ok((await back(b, second)).signature); // the first one ran out
  s.chain.used.add(second.toLowerCase());
  s.cancels(b.address, first);
  mock.timers.tick(61_000);
  assert.ok((await back(b, nonce())).error);
});

test("\"renewed\" gives up every agent, also one first seen while it was locked; \"back\" isn't for a theft", async () => {
  const a = await met(), [b] = (await agents(s, 1)) as [Agent];
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(1);
  assert.ok((await lock(s))?.theft);
  s.chain.grants.set(5, { owner: SHOP, agent: b.address, spent: 1_500_000n });
  assert.ok((await back(b, nonce())).signature);
  await order(s, "open", "back");
  assert.ok((await lock(s))?.theft);
  await order(s, "open", "renewed");
  assert.ok(!(await lock(s)));
  s.happens({ from: b.address, to: THIEF, value: 1n, nonce: nonce() });
  await pass(2);
  assert.ok(!(await lock(s)));
});

test("a full disk: that the chain can't be seen is told once a day, and a theft counts although it was locked before", async () => {
  const a = await met();
  await order(s, "lock", "x");
  full();
  s.chain.down = true;
  for (let i = 0; i < 20; i++) (mock.timers.tick(600_000), await s.alarm());
  await s.settle();
  assert.equal(subjects().filter((x) => x === "İmza servisi zinciri göremiyor").length, 1);
  s.chain.down = false;
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(3);
  await s.settle();
  assert.ok((await lock(s))?.theft);
  assert.equal(subjects().filter((x) => /Anahtarlar çalınmış/.test(x)).length, 1);
});

const room = () => s.db.exec("DROP TRIGGER f1; DROP TRIGGER f2");
test("a theft lock that couldn't be written down is written once there is room, and holds after a restart", async () => {
  const f = file();
  s.close();
  s = localSigner({ env, file: f });
  const a = await met();
  full();
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(3);
  assert.ok((await lock(s))?.theft);
  const { logs } = s.chain;
  s.close();
  s = localSigner({ env, file: f }); // started over while it is still full: found again
  s.chain.logs.push(...logs);
  assert.ok(!(await lock(s)));
  await pass(2);
  assert.ok((await lock(s))?.theft);
  room();
  await pass(1);
  s.close();
  s = localSigner({ env, file: f });
  assert.ok((await lock(s))?.theft);
});

test("blind again the same day after it could see: told again", async () => {
  await met();
  const blind = async () => { s.chain.down = true; await pass(45); s.chain.down = false; await pass(5); };
  await blind();
  await blind();
  await s.settle();
  assert.equal(subjects().filter((x) => x === "İmza servisi zinciri göremiyor").length, 2);
});

test("a disk that is full for days: a payment nobody signed is found, and a fee that went to somebody else", async () => {
  const amount = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
  for (const theft of ["payment", "fee"]) {
    s.close();
    s = localSigner({ env: { ...env, LOG_CHUNK: "9500" } });
    const a = await met();
    await sign(s, topUp(a, 5));
    await pass(1);
    full();
    for (let i = 0; i < 40; i++) (mock.timers.tick(3_600_000), await s.alarm());
    if (theft === "payment") s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
    else s.happens({ events: [{ eventName: "ToppedUp", args: { grantId: 5n, agent: a.address }, data: amount(1n) }, { eventName: "FeePaid", args: { grantId: 5n, recipient: THIEF }, data: amount(1_000n) }] });
    await pass(5);
    assert.ok((await lock(s))?.theft, theft);
  }
});

test("the alarm can't be set: the look goes on all the same", async () => {
  const a = await met();
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  Object.defineProperty(s.alarms, "at", { get: () => null, set: () => { throw new Error("database or disk is full"); } });
  mock.timers.tick(600_000);
  await s.wake();
  assert.ok((await lock(s))?.theft);
});

test("a canceled refund: found within minutes whatever lies before it, also when the node has the log only later", async () => {
  for (const [chunk, hours, late, most] of [["9500", 46, 0, 2], ["200", 46, 0, 2], ["200", 0, 0, 2], ["9500", 0, 4, 6], ["200", 0, 4, 20]] as const) {
    s.close();
    s = localSigner({ env: { ...env, LOG_CHUNK: chunk } });
    const a = await met(), old = nonce(), n = nonce();
    s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 3_000_000n });
    assert.ok((await back(a, old)).signature);
    s.chain.used.add(old.toLowerCase());
    mock.timers.tick(hours * 3_600_000);
    await order(s, "lock", "x");
    assert.ok((await back(a, n)).signature);
    mock.timers.tick(10_000);
    s.cancels(a.address, n);
    const log = s.chain.logs.pop()!;
    let m = 0;
    for (; m < most; m++) {
      mock.timers.tick(61_000);
      if (m === late) s.chain.logs.push(log);
      if ((await back(a, nonce())).signature) break;
    }
    assert.ok(m < most, `${chunk} ${hours} ${late}`);
  }
});

test("a node that hangs on searches for logs: it is asked once, not once for every refund", async () => {
  const real = globalThis.fetch, all = (await agents(s, 4)) as Agent[];
  let searches = 0;
  globalThis.fetch = (async (i: string, init: RequestInit) => (String(init?.body ?? "").includes("eth_getLogs") ? (searches++, Promise.reject(new Error("took too long"))) : real(i, init))) as typeof fetch;
  try {
    all.forEach((a, i) => s.chain.grants.set(5 + i, { owner: SHOP, agent: a.address, spent: 1_000_000n }));
    const ask = (a: Agent, i: number) => transfer(a, SHOP, 1_000_000, nonce(), { grants: [String(5 + i)] });
    assert.ok((await sign(s, ...all.map(ask))).every((r) => r.signature));
    await order(s, "lock", "x");
    assert.ok((await sign(s, ...all.map(ask))).every((r) => r.error));
    assert.equal(searches, 2); // the two nodes
  } finally {
    globalThis.fetch = real;
  }
});

test("a node of another network: the eye says that it can't see", async () => {
  s.chain.id = 1;
  await pass(45);
  await s.settle();
  assert.ok(s.mails.some((m) => /göremiyor/.test(m.subject) && /is on chain 1, not on 84532/.test(m.text)));
});

test("a book that is nearly full, and an agent that was given up: a refund that is none isn't paid out as a payment", async () => {
  const [a, c] = (await agents(s, 2)) as [Agent, Agent], codes = (r: { error?: { code: string } }[]) => r.map((x) => x.error?.code), stranger = someone();
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 3_000_000n });
  const fee = (v: number) => transfer(a, FEE, v, nonce(), { fee: true });
  assert.deepEqual(codes(await sign(s, transfer(a, stranger, 10_000, nonce(), { grants: ["5"] }), fee(1))), [undefined, undefined]);
  s.size.bytes = 6.5e9;
  assert.deepEqual(codes(await sign(s, transfer(a, stranger, 10_000, nonce()), transfer(a, stranger, 10_000, nonce(), { grants: ["5"] }), fee(1), transfer(a, SHOP, 1, nonce(), { grants: ["5"] }))), ["full", "full", "full", "full"]);
  assert.deepEqual(codes(await sign(s, fee(5_000), transfer(a, SHOP, 1_000_000, nonce(), { grants: ["5"] }), revoke(a, 5))), [undefined, undefined, undefined]);
  s.size.bytes = 0;
  await order(s, "lock", "x");
  await order(s, "open", "renewed");
  assert.deepEqual(codes(await sign(s, transfer(a, stranger, 10_000, nonce(), { grants: ["5"] }), transfer(a, SHOP, 1_000_000, nonce(), { grants: ["5"] }), transfer(c, stranger, 10_000, nonce()))), ["retired", undefined, undefined]);
});

test("agents brought in days after the move, or by a fee, count for the day like any new one", async () => {
  await adopt(s);
  mock.timers.tick(2 * 86_400_000);
  s.db.exec(`INSERT OR REPLACE INTO kv (key, value) VALUES ('new:agents', '${JSON.stringify({ at: now(), n: RULES.agents.most - 1 })}')`);
  await adopt(s); // the last one
  const more = await call<{ error?: { code: string } }>(s, "/adopt", { keys: [generatePrivateKey()] }), [a, b] = (await agents(s, 2)) as [Agent, Agent];
  s.chain.grants.set(5, { owner: SHOP, agent: b.address, spent: 3_000_000n });
  const r = await sign(s, transfer(a, FEE, 5_000, nonce(), { fee: true }), transfer(b, SHOP, 1_000_000, nonce(), { grants: ["5"] }));
  assert.deepEqual([more.error?.code, r[0]!.error?.code, r[1]!.error?.code], ["limit", "limit", undefined]); // real money always gets home
});

test("a signer in use to which no keys were ever moved: whoever has the server can't begin the first day of a move", async () => {
  await met();
  mock.timers.tick(30 * 86_400_000);
  s.db.exec(`INSERT OR REPLACE INTO kv (key, value) VALUES ('new:agents', '${JSON.stringify({ at: now(), n: RULES.agents.most })}')`);
  assert.equal((await call<{ error?: { code: string } }>(s, "/adopt", { keys: [generatePrivateKey()] })).error?.code, "limit");
});

test("phones written wrongly are left out, and nothing breaks", () => {
  for (const [PHONE_NTFY, PHONE_PUSHOVER, n] of [["https://", "only-a-token", 0], ["https://ntfy.sh/", "", 0], ["https://x.y/abc", "a:b", 2], ["abc", undefined, 1], [undefined, undefined, 0]] as const) assert.equal(phones({ PHONE_NTFY, PHONE_PUSHOVER }).length, n, PHONE_NTFY ?? "none");
});

test("a full disk: the server still hears that it is locked for a theft", async () => {
  const a = await met();
  full();
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(3);
  assert.ok((await call<{ lock?: { theft?: true } }>(s, "/status", { version: "another" })).lock?.theft);
});

test("a canceled refund on a node that takes small searches, asked for only every ten minutes: found within a few", async () => {
  s.close();
  s = localSigner({ env: { ...env, LOG_CHUNK: "20" } });
  const a = await met(), n = nonce();
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 1_500_000n });
  await order(s, "lock", "x");
  assert.ok((await back(a, n)).signature);
  mock.timers.tick(10_000);
  s.cancels(a.address, n);
  mock.timers.tick(30 * 60_000);
  let m = 0;
  for (; m < 5 && !(await back(a, nonce())).signature; m++) mock.timers.tick(600_000);
  assert.ok(m < 5);
});
