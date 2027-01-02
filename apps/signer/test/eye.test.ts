// The signer's own eye (eye.ts): the whole signer in this process, its alarm rung by hand, and a chain the test writes.

import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decodeFunctionData, encodeAbiParameters, getAddress, multicall3Abi, parseAbiParameters, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { revokeTypedData, spendControllerAbi } from "@allotrxyz/spend-controller";
import { authHeaders } from "../src/auth.ts";
import { WATCH } from "./limits.ts";
import { FEE, localSigner, NET, ownerDomain, ownerTypes, SERVER_KEY } from "./local.ts";

const owner = privateKeyToAccount(generatePrivateKey()), someone = () => getAddress(`0x${randomBytes(20).toString("hex")}`), nonce = () => `0x${randomBytes(32).toString("hex")}` as Hex;
const now = () => Math.floor(Date.now() / 1000), THIEF = someone(), SHOP = someone();
type Agent = { address: Address; key: string };
type Result = { signature?: Hex; error?: { code: string } };
let s: ReturnType<typeof localSigner>;

async function call<T>(path: string, body: unknown): Promise<T> {
  const text = JSON.stringify(body);
  return (await (await s.fetch(`https://signer.test${path}`, { method: "POST", headers: await authHeaders(SERVER_KEY, "POST", path, text), body: text })).json()) as T;
}
const sign = async (ask: object) => (await call<{ results: Result[] }>("/sign", { asks: [ask] })).results[0]!;
const transfer = (a: Agent, to: string, value: number, n: Hex, o: object = {}) => ({
  agent: a.address, key: a.key, type: "TransferWithAuthorization", contract: NET.usdc.address, message: { from: a.address, to, value: String(value), validAfter: "0", validBefore: String(now() + 600), nonce: n }, ...o,
});
const topUp = (a: Agent, grantId: number, o: object = {}) => ({
  agent: a.address, key: a.key, type: "TopUp", contract: NET.spendController!.address, message: { grantId: String(grantId), amount: "1000000", fee: "1000", feeRecipient: FEE, nonce: nonce(), deadline: String(now() + 600), ...o },
});
const lock = async () => (await call<{ lock: { why: string; by: string; theft?: true } | null }>("/status", {})).lock;
async function order(action: string, value = "") {
  const { number } = (await (await s.fetch("https://signer.test/owner")).json()) as { number: number }, m = { action, value, number, until: now() + 300 };
  const signature = await owner.signTypedData({ domain: ownerDomain(NET.chain.id), types: ownerTypes, primaryType: "Order", message: { ...m, number: BigInt(number), until: BigInt(m.until) } });
  return (await (await s.fetch("https://signer.test/owner", { method: "POST", body: JSON.stringify({ order: m, signature }) })).json()) as { lock: unknown; kept: number; eye: { ok: number; wallets: number }; endings?: { to: Address; data: Hex; grants: number }[] };
}
/** Minutes, in which the alarm rings. */
const pass = async (minutes: number) => {
  for (let i = 0; i < minutes; i++) (mock.timers.tick(60_000), await s.alarm());
};
const subjects = () => s.mails.map((m) => m.subject.replace(/^\[.*?\] /, ""));

before(() => mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 }));
after(() => (s.close(), mock.timers.reset()));
let a: Agent, b: Agent;
beforeEach(async () => {
  s?.close();
  s = localSigner({ env: { OWNERS: owner.address, PHONE_NTFY: "a-long-random-topic" } });
  [a, b] = (await call<{ agents: Agent[] }>("/adopt", { keys: [generatePrivateKey(), generatePrivateKey()] })).agents as [Agent, Agent];
  s.chain.balance.set(a.address.toLowerCase(), 50_000_000n);
  await active(a, b);
  await pass(1 + Math.ceil(WATCH.quiet / 60)); // what a new eye sees at first proves nothing
});
/** Brought in by the server, they count once something of them was signed here. */
const active = async (...all: Agent[]) => { for (const x of all) assert.ok((await sign(transfer(x, SHOP, 1, nonce()))).signature); };

test("everything this signer signed is known to its eye: payments, deposits at Circle, and a refund that was asked for twice", async () => {
  const [pay, deposit, refund] = [nonce(), nonce(), nonce()];
  assert.ok((await sign(transfer(a, SHOP, 2_000_000, pay))).signature);
  s.happens({ from: a.address, to: SHOP, value: 2_000_000n, nonce: pay });
  assert.ok((await sign({ agent: a.address, key: a.key, type: "ReceiveWithAuthorization", contract: NET.usdc.address, message: { from: a.address, to: NET.gateway!.wallet, value: "1000000", validAfter: "0", validBefore: String(now() + 600), nonce: deposit } })).signature);
  s.happens({ from: a.address, to: NET.gateway!.wallet, value: 1_000_000n, nonce: deposit });
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 9_000_000n });
  const back = (value: number) => sign(transfer(a, SHOP, value, refund, { grants: ["5"] }));
  assert.ok((await back(3_000_000)).signature && (await back(2_500_000)).signature && (await back(2_700_000)).signature);
  s.happens({ from: a.address, to: SHOP, value: 2_500_000n, nonce: refund }); // whichever of them goes through
  await pass(4);
  assert.deepEqual([await lock(), s.mails.length], [null, 0]);
  assert.equal(s.alarms.at, Date.now() + WATCH.every * 1000);
  assert.equal((await call<{ eye: { error?: string } }>("/status", {})).eye.error, undefined); // it did look
  s.happens({ from: a.address, to: THIEF, value: 1n, nonce: nonce() });
  await pass(1);
  assert.ok(await lock());
});

test("a payment it never signed locks it, rings the phone, and the trail of the money is told", async () => {
  s.happens({ from: a.address, to: THIEF, value: 1n, nonce: nonce() });
  await pass(1);
  const l = await lock();
  assert.match(l!.why, /0\.000001 USDC left .*never signed/);
  assert.deepEqual([l!.by, l!.theft], ["signer", true]);
  assert.equal((await sign(transfer(b, SHOP, 1_000, nonce()))).error!.code, "locked");
  await s.settle();
  assert.match(subjects().join("|"), /^Anahtarlar çalınmış, imza servisi kendini kilitledi$/);
  assert.equal(s.rings.length, 1);
  assert.doesNotMatch(s.rings[0]!, /0x|USDC/);
  const mule = someone();
  mock.timers.tick(30_000);
  s.happens({ from: THIEF, to: mule, value: 1n });
  await pass(2);
  await s.settle();
  assert.match(s.mails.at(-1)!.text, new RegExp(`${THIEF} → ${mule}`, "i"));
});

test("a number of its own used for somebody else, a wallet signed over, a transaction sent with the key: each locks", async () => {
  for (const how of ["number", "code", "transaction"]) {
    if (how !== "number") (await order("open"), await pass(3));
    if (how === "number") {
      const n = nonce();
      await sign(transfer(a, SHOP, 2_000, n));
      s.happens({ from: a.address, to: THIEF, value: 50_000_000n, nonce: n });
    }
    if (how === "code") s.chain.code.add(a.address.toLowerCase());
    if (how === "transaction") s.chain.numbers.set(b.address.toLowerCase(), 1);
    await pass(3);
    assert.match((await lock())!.why, { number: /signed for something else/, code: /signed over to the contract 0x(ab){20}/, transaction: /1 transaction was signed with the key/ }[how]!);
  }
});

test("a fee to a stranger and a grant passed on lock, although no money left the agent's wallet", async () => {
  const amount = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
  s.happens({ events: [{ eventName: "ToppedUp", args: { grantId: 5n, agent: a.address }, data: amount(1n) }, { eventName: "FeePaid", args: { grantId: 5n, recipient: FEE }, data: amount(20n) }] });
  await pass(2);
  assert.equal(await lock(), null);
  s.happens({ events: [{ eventName: "ToppedUp", args: { grantId: 5n, agent: a.address }, data: amount(1n) }, { eventName: "FeePaid", args: { grantId: 5n, recipient: THIEF }, data: amount(4_000_000n) }] });
  await pass(1);
  assert.match((await lock())!.why, /as the fee of a top-up/);
  await order("open");
  const created = (grantId: bigint, parentId: bigint) => ({ eventName: "GrantCreated" as const, args: { grantId, parentId, owner: SHOP }, data: encodeAbiParameters(parseAbiParameters("address, address, uint96, uint32, uint96, uint40, bool"), [THIEF, NET.usdc.address, 1n, 1, 1n, 1, false]) });
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 0n });
  s.chain.grants.set(6, { owner: SHOP, agent: someone(), spent: 0n });
  s.happens({ events: [created(7n, 0n)] });
  s.happens({ events: [created(8n, 6n)] }); // somebody else's agent may
  await pass(2);
  assert.equal(await lock(), null);
  s.happens({ events: [created(9n, 5n)] });
  await pass(1);
  assert.match((await lock())!.why, /was passed on to/);
});

test("what the second node doesn't know locks nothing and is told; a stop of the alarm loses nothing", async () => {
  s.chain.secondMissing = true;
  s.happens({ from: a.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(2 + Math.ceil(WATCH.ask / 60));
  assert.equal(await lock(), null);
  await s.settle();
  assert.deepEqual(subjects(), ["Bir agent cüzdanında açıklanamayan bir hareket var"]);
  s.chain.secondMissing = false;
  const n = nonce();
  await sign(transfer(a, SHOP, 2_000, n));
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: n });
  s.happens({ from: a.address, to: THIEF, value: 7n, nonce: nonce() });
  mock.timers.tick(3 * 3_600_000); // the alarm is gone for three hours
  s.alarms.at = null;
  await s.wake();
  assert.equal(s.alarms.at, Date.now());
  await pass(1);
  assert.match((await lock())!.why, /0\.000007 USDC/); // it counts although a pause came before: this list has no gaps
});

test("blind, or without a word from the server: it is told once, and when it is over", async () => {
  await call("/status", { version: "v92" });
  await pass(3);
  s.chain.down = true;
  await pass(Math.ceil(WATCH.late / 60) + 2);
  s.chain.down = false;
  await pass(2);
  for (const v of ["v93", "v94", "v93"]) await call("/status", { version: v }); // one email, not three
  await pass(1);
  await s.settle();
  assert.deepEqual(subjects(), ["Sunucudan ses yok", "İmza servisi zinciri göremiyor", "İmza servisi zinciri yeniden görüyor", "Sunucuda yeni sürüm çalışıyor", "Sunucudan yeniden ses geldi"]);
});

test("for every grant it tops up it keeps a signature that ends it: the owner gets them as transactions anybody can send", async () => {
  assert.equal((await order("status")).kept, 0);
  for (const g of [5, 6, 7]) s.chain.grants.set(g, { owner: SHOP, agent: g === 7 ? b.address : a.address, spent: 0n });
  for (const g of [5, 5, 6, 99]) assert.ok((await sign(topUp(a, g))).signature);
  assert.ok((await sign(topUp(b, 7))).signature);
  assert.ok((await sign(topUp(b, 5))).signature); // whoever asks for somebody else's grant doesn't take its place
  for (const g of [5, 6, 7]) s.chain.grants.set(g, { owner: SHOP, agent: g === 7 ? b.address : a.address, spent: 0n, revoked: g === 6 });
  const r = await order("revokes");
  assert.equal(r.kept, 3); // neither somebody else's nor one that doesn't exist
  assert.deepEqual(r.endings!.map((e) => e.grants), [2]); // #6 is over already
  const calls = decodeFunctionData({ abi: multicall3Abi, data: r.endings![0]!.data }).args[0] as readonly { target: Address; allowFailure: boolean; callData: Hex }[];
  for (const [i, [id, agent]] of ([[7n, b], [5n, a]] as const).entries()) {
    assert.deepEqual([calls[i]!.target, calls[i]!.allowFailure], [NET.spendController!.address, true]);
    const [grantId, signer, n, deadline, signature] = decodeFunctionData({ abi: spendControllerAbi, data: calls[i]!.callData }).args as [bigint, Address, Hex, bigint, Hex];
    assert.deepEqual([grantId, signer, Number(deadline) > now() + 390 * 86_400], [id, agent.address, true]);
    const td = revokeTypedData({ grantId, signer, nonce: n, deadline, address: NET.spendController!.address, chainId: NET.chain.id });
    assert.equal(await recoverTypedDataAddress({ ...td, signature } as never), agent.address);
  }
  // One that was signed over to a contract is left out: none of its signatures would count
  s.chain.code.add(b.address.toLowerCase());
  const t = (await order("revokes")) as typeof r & { taken: number };
  assert.deepEqual([t.endings!.map((e) => e.grants), t.taken], [[1], 1]);
  const before = s.db.prepare("SELECT until FROM kept WHERE grantid = 5 AND agent = ?").get(a.address.toLowerCase())!.until;
  mock.timers.tick(210 * 86_400_000);
  await sign(topUp(a, 5)); // it is made again before it runs out
  assert.ok(Number(s.db.prepare("SELECT until FROM kept WHERE grantid = 5 AND agent = ?").get(a.address.toLowerCase())!.until) > Number(before));
  s.chain.down = true;
  assert.deepEqual((await order("revokes")).endings!.map((e) => e.grants), [3]); // without an answer from the chain: all
});

test("a book from before the eye is taken over", async () => {
  const { DatabaseSync } = await import("node:sqlite"), { mkdtempSync } = await import("node:fs"), file = `${mkdtempSync("/tmp/book-")}/b.db`, n = nonce();
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE signed (seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, nonce TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
     payee TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL, scopes TEXT NOT NULL, open INTEGER NOT NULL);
     CREATE TABLE agents (agent TEXT PRIMARY KEY, first_at INTEGER NOT NULL) WITHOUT ROWID;`);
  old.prepare("INSERT INTO signed (agent, nonce, kind, digest, payee, amount, at, until, scopes, open) VALUES (?, ?, 'pay', 'x', ?, 2000, ?, ?, '', 1)").run(a.address.toLowerCase(), n, SHOP.toLowerCase(), now(), now() + 600);
  old.prepare("INSERT INTO agents VALUES (?, 0)").run(a.address.toLowerCase());
  old.close();
  s.close();
  s = localSigner({ env: { OWNERS: owner.address }, file });
  await pass(1 + Math.ceil(WATCH.quiet / 60));
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: n });
  await pass(2);
  assert.equal(await lock(), null);
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: nonce() });
  await pass(1);
  assert.ok((await lock())!.theft);
});

test("after so long without a look that the list has forgotten what was signed, what happened meanwhile proves nothing", async () => {
  const n = nonce();
  await sign(transfer(a, SHOP, 2_000, n));
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: n });
  s.chain.down = true;
  for (let d = 0; d < 15; d++) (mock.timers.tick(86_400_000), await s.alarm());
  await sign(transfer(a, SHOP, 2_000, nonce())); // and the list is tidied
  s.chain.down = false;
  for (let i = 0; i < 3_000 && (await s.alarm(), (await call<{ eye: { error?: string } }>("/status", {})).eye.error); i++);
  assert.equal(await lock(), null);
  await pass(1 + Math.ceil(WATCH.quiet / 60));
  s.happens({ from: a.address, to: SHOP, value: 2_000n, nonce: nonce() });
  await pass(1);
  assert.ok((await lock())!.theft);
});

test("grants from before this are kept too, when the server says them once; not for somebody else's agent", async () => {
  for (const g of [5, 6]) s.chain.grants.set(g, { owner: SHOP, agent: a.address, spent: 0n });
  const keep = () => call<{ kept: number }>("/keep", { grants: [{ agent: a.address, key: a.key, grant: 5 }, { agent: b.address, key: b.key, grant: 6 }] });
  await keep();
  const r = await order("revokes");
  assert.deepEqual([r.kept, r.endings!.map((e) => e.grants), (await keep()).kept], [1, [1], 1]); // the second time only the one that isn't there
});

test("after a theft the keys are changed: opened like that, the old ones can't lock it again, and only the way home is signed for them", async () => {
  s.happens({ from: a.address, to: THIEF, value: 1n, nonce: nonce() });
  await pass(1);
  assert.equal((await lock())!.theft, true);
  await order("open", "renewed");
  assert.deepEqual([(await sign(transfer(a, SHOP, 2_000, nonce()))).error?.code, (await sign(topUp(a, 5))).error?.code], ["retired", "retired"]);
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 9_000_000n });
  assert.ok((await sign(transfer(a, SHOP, 1_000_000, nonce(), { grants: ["5"] }))).signature);
  const [c] = (await call<{ agents: Agent[] }>("/agents", { count: 1 })).agents as [Agent];
  await active(c);
  for (let i = 0; i < 20; i++) (s.happens({ from: a.address, to: THIEF, value: 1n, nonce: nonce() }), await pass(1));
  await s.settle();
  assert.deepEqual([await lock(), subjects().filter((x) => /açıklanamayan/.test(x)).length, s.rings.length], [null, 1, 2]);
  s.happens({ from: c.address, to: THIEF, value: 1n, nonce: nonce() });
  await pass(1);
  assert.equal((await lock())!.theft, true);
});

test("an agent the server brought in counts only once something of it was signed here: until then the server may still sign by itself", async () => {
  const [c] = (await call<{ agents: Agent[] }>("/adopt", { keys: [generatePrivateKey()] })).agents as [Agent];
  await pass(3);
  s.happens({ from: c.address, to: SHOP, value: 5n, nonce: nonce() });
  await pass(2);
  assert.equal(await lock(), null);
  await active(c);
  await pass(1 + Math.ceil(WATCH.quiet / 60));
  s.happens({ from: c.address, to: THIEF, value: 5n, nonce: nonce() });
  await pass(1);
  assert.ok(await lock());
});

test("a signature that makes a wallet an ordinary one again is no theft, however late it is used", async () => {
  s.chain.code.add(a.address.toLowerCase());
  await pass(1);
  assert.ok(await lock());
  assert.ok((await sign({ agent: a.address, key: a.key, type: "Plain", contract: `0x${"0".repeat(40)}`, message: { number: "0" } })).signature);
  s.chain.code.clear();
  await order("open");
  await pass(24 * 60 / 12);
  mock.timers.tick(20 * 86_400_000);
  await pass(2 + Math.ceil(WATCH.quiet / 60));
  await sign(transfer(b, SHOP, 1, nonce())); // tidies up
  s.chain.numbers.set(a.address.toLowerCase(), 1);
  await pass(5);
  assert.equal(await lock(), null);
  s.chain.numbers.set(a.address.toLowerCase(), 2);
  await pass(5);
  assert.match((await lock())!.why, /1 transaction was signed/);
});

test("one part of the look that fails for weeks doesn't take the lock away from the rest", async () => {
  s.chain.refuses = () => true;
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 0n });
  const created = { eventName: "GrantCreated" as const, args: { grantId: 9n, parentId: 5n, owner: SHOP }, data: encodeAbiParameters(parseAbiParameters("address, address, uint96, uint32, uint96, uint40, bool"), [THIEF, NET.usdc.address, 1n, 1, 1n, 1, false]) };
  s.happens({ events: [created] });
  for (let day = 0; day < 15; day++) (mock.timers.tick(86_400_000), await pass(3));
  await s.settle();
  assert.ok(subjects().includes("İmza servisi zinciri göremiyor"));
  s.happens({ from: a.address, to: THIEF, value: 40_000_000n, nonce: nonce() });
  await pass(2);
  assert.match((await lock())!.why, /40 USDC left/);
});

test("the book was put back to an earlier day: with RESTORED the payments in between are told and lock nothing", async () => {
  const n = nonce();
  await sign(transfer(a, SHOP, 3_000, n));
  s.happens({ from: a.address, to: SHOP, value: 3_000n, nonce: n });
  const { mkdtempSync } = await import("node:fs"), file = `${mkdtempSync("/tmp/book-")}/b.db`;
  s.db.exec(`VACUUM INTO '${file}'`);
  const logs = s.chain.logs;
  for (const restored of [undefined, String(now())]) {
    const copy = `${file}.${restored}`;
    (await import("node:fs")).copyFileSync(file, copy);
    s.close();
    s = localSigner({ env: { OWNERS: owner.address, ...(restored ? { RESTORED: restored } : {}) }, file: copy });
    s.chain.logs.push(...logs);
    s.db.exec("DELETE FROM signed");
    await pass(3);
    if (restored) assert.equal((await lock())?.why, undefined);
    else assert.ok(await lock());
  }
});

test("a look that never ends: the other clock says so", async () => {
  await pass(1);
  mock.timers.tick((WATCH.late + 60) * 1_000);
  await s.wake();
  await s.wake();
  await s.settle();
  assert.deepEqual(subjects(), ["İmza servisi zinciri göremiyor"]);
});

test("what one agent may keep at Circle has an end, and a book that grows without end stops payments before it stops everything", async () => {
  const deposit = () => sign({ agent: a.address, key: a.key, type: "ReceiveWithAuthorization", contract: NET.usdc.address, message: { from: a.address, to: NET.gateway!.wallet, value: "1000000", validAfter: "0", validBefore: String(now() + 600), nonce: nonce() } });
  for (let i = 0; i < 4; i++) assert.ok((await deposit()).signature);
  assert.equal((await deposit()).error!.code, "limit");
  s.size.bytes = 6.5e9;
  assert.equal((await sign(transfer(b, SHOP, 1_000, nonce()))).error!.code, "full");
  s.chain.grants.set(5, { owner: SHOP, agent: a.address, spent: 9_000_000n });
  assert.ok((await sign(transfer(a, SHOP, 1_000_000, nonce(), { grants: ["5"] }))).signature);
  await s.settle();
  assert.equal(subjects().filter((x) => x === "İmza servisinin defteri büyüyor").length, 1);
});
