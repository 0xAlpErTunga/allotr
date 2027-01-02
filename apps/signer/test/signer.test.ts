import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, parseSignature, recoverTypedDataAddress, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { authorizationTypes, usdcDomainFor } from "@allotrxyz/shared";
import { authHeaders } from "../src/auth.ts";
import { Sealer, SealError } from "../src/seal.ts";
import * as real from "../src/limits.ts";
import { DEFAULT_LIMITS as L, RULES } from "./limits.ts";
import { FEE, limitProblem, localSigner, NET, ownerDomain, ownerTypes, SERVER_KEY, type Grant } from "./local.ts";

const HOUR = 3_600, DAY = 86_400, USDC = 1_000_000;
const owner = privateKeyToAccount(generatePrivateKey());
const someone = () => getAddress(`0x${randomBytes(20).toString("hex")}`);
const nonce = () => `0x${randomBytes(32).toString("hex")}` as Hex;
const now = () => Math.floor(Date.now() / 1000);
const big = 1 - RULES.small.percent / 100; // the part of a pool that is there for an agent that pays more than a little
const pass = (seconds: number) => mock.timers.tick(seconds * 1000);

let s: ReturnType<typeof localSigner>;
type Agent = { address: Address; key: string };
type Result = { signature?: Hex; error?: { code: string; message: string } };

async function call<T = Record<string, unknown>>(path: string, body: unknown, key = SERVER_KEY): Promise<{ status: number; body: T }> {
  const text = JSON.stringify(body);
  const r = await s.fetch(`https://signer.test${path}`, { method: "POST", headers: await authHeaders(key, "POST", path, text), body: text });
  return { status: r.status, body: (await r.json()) as T };
}
const agents = async (n: number) => (await call<{ agents: Agent[] }>("/agents", { count: n })).body.agents;
const transfer = (a: Agent, to: string, amount: number, o: { fee?: boolean; grants?: number[]; until?: number; nonce?: Hex; from?: string; contract?: string } = {}) => ({
  agent: a.address, key: a.key, type: "TransferWithAuthorization", contract: o.contract ?? NET.usdc.address,
  message: { from: o.from ?? a.address, to, value: String(amount), validAfter: "0", validBefore: String(o.until ?? now() + 600), nonce: o.nonce ?? nonce() }, ...(o.grants && { grants: o.grants.map(String) }), ...(o.fee && { fee: true }),
});
const sign = async (...asks: unknown[]) => (await call<{ results: Result[] }>("/sign", { asks })).body.results;
const old = async (n: number) => (await call<{ agents: Agent[] }>("/adopt", { keys: Array.from({ length: n }, () => generatePrivateKey()) })).body.agents;
const code = async (t: unknown) => (await sign(t))[0]!.error?.code ?? "signed";
const status = async () => (await call<{ lock: { why: string; by: string } | null; used: Record<"all" | "new" | "fees", { hour: number; day: number }>; limits: Record<string, number> }>("/status", {})).body;
const grant = (id: number, g: Grant) => void s.chain.grants.set(id, g);
async function order(action: string, value = "", o: { by?: typeof owner; number?: number; until?: number } = {}) {
  const number = o.number ?? ((await (await s.fetch("https://signer.test/owner")).json()) as { number: number }).number;
  const m = { action, value, number, until: o.until ?? now() + 300 };
  const signature = await (o.by ?? owner).signTypedData({ domain: ownerDomain(NET.chain.id), types: ownerTypes, primaryType: "Order", message: { ...m, number: BigInt(m.number), until: BigInt(m.until) } });
  const send = () => s.fetch("https://signer.test/owner", { method: "POST", body: JSON.stringify({ order: m, signature }) });
  const r = await send();
  return { status: r.status, body: (await r.json()) as { lock?: unknown; error?: { code: string } }, again: async () => (await send()).status };
}

before(() => mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 }));
after(() => mock.timers.reset());
beforeEach(() => {
  s?.close();
  s = localSigner({ env: { OWNERS: owner.address } });
});
after(() => s.close());

test("a payment: the signature is the agent's, over the message that was asked for", async () => {
  const [a] = await agents(1);
  const to = someone(), t = transfer(a!, to, 20_000);
  const [r] = await sign(t);
  const m = t.message;
  const who = await recoverTypedDataAddress({
    domain: usdcDomainFor(NET), types: authorizationTypes, primaryType: "TransferWithAuthorization", signature: r!.signature!,
    message: { from: a!.address, to, value: 20_000n, validAfter: 0n, validBefore: BigInt(m.validBefore), nonce: m.nonce },
  });
  assert.equal(who, a!.address);
  assert.equal((await status()).used.all.hour, 20_000);
});

test("only the server is heard: no signature, a wrong key, an old request, a changed body or path", async () => {
  const body = JSON.stringify({ count: 1 });
  const post = (path: string, headers: Record<string, string>, b = body) => s.fetch(`https://signer.test${path}`, { method: "POST", headers, body: b }).then((r) => r.status);
  assert.equal(await post("/agents", {}), 401);
  assert.equal(await post("/agents", await authHeaders("another", "POST", "/agents", body)), 401);
  assert.equal(await post("/agents", await authHeaders(SERVER_KEY, "POST", "/agents", body, now() - 61)), 401);
  assert.equal(await post("/agents", await authHeaders(SERVER_KEY, "POST", "/agents", body), '{"count":2}'), 401);
  assert.equal(await post("/lock", await authHeaders(SERVER_KEY, "POST", "/agents", body)), 401);
  assert.equal(await post("/agents", await authHeaders(SERVER_KEY, "POST", "/agents", body)), 200);
  assert.equal((await status()).lock, null); // strangers' requests don't lock anything
});

test("a key opens only for its own agent, its own network and its own sealing key", async () => {
  const [a, b] = await agents(2);
  assert.equal((await sign(transfer({ address: a!.address, key: b!.key }, someone(), 1)))[0]!.error!.code, "key");
  assert.equal((await sign(transfer({ address: a!.address, key: `v1:${"A".repeat(80)}` }, someone(), 1)))[0]!.error!.code, "key");
  const one = new Sealer(1, "11".repeat(32)), k = await one.create();
  await assert.rejects(new Sealer(2, "11".repeat(32)).account(k.address, k.key), SealError);
  await assert.rejects(new Sealer(1, "22".repeat(32)).account(k.address, k.key), SealError);
  const changed = `s1:${Buffer.from(k.key.slice(3), "base64").fill(7, 20, 21).toString("base64")}`;
  await assert.rejects(one.account(k.address, changed), SealError);
  const next = new Sealer(1, "22".repeat(32), "11".repeat(32)), fresh = await next.renew(k.address, k.key);
  assert.equal((await new Sealer(1, "22".repeat(32)).account(k.address, fresh)).address, k.address);
  assert.equal(await next.renew(k.address, fresh), fresh);
});

test("the whole server taken over: with every agent's sealed key at hand, what the limits let out in an hour and a day is the end", async () => {
  const all = [...(await call<{ agents: Agent[] }>("/adopt", { keys: Array.from({ length: 200 }, () => generatePrivateKey()) })).body.agents];
  let got = 0;
  const thief = someone();
  const drain = async () => {
    const t = all.map((a) => transfer(a, thief, 5 * USDC));
    (await sign(...t)).forEach((x, i) => x.signature && ((got += 5), s.chain.used.add(t[i]!.message.nonce))); // the thief cashes them all
  };
  await Promise.all([drain(), drain(), drain()]);
  assert.equal(got * USDC, L.newHour * big); // the rest is for agents that pay little
  for (let h = 0; h < 23; h++) (pass(HOUR), await drain());
  assert.equal(got * USDC, L.newDay * big);
  await s.settle();
  assert.ok(s.mails.some((m) => /Half of a signing limit/.test(m.subject)));
  assert.equal((await status()).lock, null);
});

test("one agent and newcomers together can't use up the room of the others", async () => {
  const [old] = (await call<{ agents: Agent[] }>("/adopt", { keys: [generatePrivateKey()] })).body.agents;
  const fresh = await agents(10);
  const one = await sign(...Array.from({ length: 50 }, () => transfer(fresh[0]!, someone(), USDC)));
  const its = (L.newHour * L.agentShare) / 100;
  assert.equal(one.filter((r) => r.signature).length * USDC, its);
  const rest = await sign(...fresh.slice(1).flatMap((a) => Array.from({ length: 10 }, () => transfer(a, someone(), USDC))));
  assert.equal(rest.filter((r) => r.signature).length * USDC, (L.newHour * L.freshShare) / 100 - its);
  assert.ok((await sign(transfer(old!, someone(), 10 * USDC)))[0]!.signature);
});

test("an address enough agents paid, the first of them long enough ago, counts against the wide limit only", async () => {
  const a = await old(4), shop = someone();
  const first = a.slice(0, RULES.known.agents).map((x) => transfer(x, shop, USDC));
  for (const t of first) assert.ok((await sign(t))[0]!.signature);
  assert.equal((await status()).used.new.hour, RULES.known.agents * USDC);
  pass(RULES.known.after - DAY);
  await sign(transfer(a[0]!, shop, USDC));
  assert.equal((await status()).used.new.hour, USDC); // too soon
  pass(DAY + HOUR);
  // The chain can't be asked, then it has one too few: still new
  s.chain.down = true;
  await sign(transfer(a[3]!, shop, 100));
  assert.equal((await status()).used.new.hour, 100);
  s.chain.down = false;
  for (const t of first.slice(1)) s.chain.used.add(t.message.nonce);
  pass(61);
  await sign(transfer(a[3]!, shop, 100));
  assert.equal((await status()).used.new.hour, 200);
  s.chain.used.add((s.db.prepare("SELECT nonce FROM signed ORDER BY seq DESC LIMIT 1").get() as { nonce: string }).nonce);
  const r = await sign(...Array.from({ length: 20 }, () => transfer(a[3]!, shop, 10 * USDC)));
  const its = (L.allHour * L.agentShare) / 100, got = r.filter((x) => x.signature).length;
  assert.equal(got, Math.floor((its - 200) / (10 * USDC)));
  assert.equal((await status()).used.new.hour, 200);
  const more = await sign(...a.slice(0, 3).flatMap((x) => Array.from({ length: 12 }, () => transfer(x, shop, 9.9 * USDC))));
  assert.equal(more.filter((x) => x.signature).length, Math.floor((L.allHour * big - 200 - got * 10 * USDC) / (9.9 * USDC))); // the rest is for small payments
  assert.ok((await sign(transfer((await old(1))[0]!, shop, USDC / 2)))[0]!.signature);
});

test("accounts that pay themselves in circles don't stop somebody who pays a little", async () => {
  const bad = (await call<{ agents: Agent[] }>("/adopt", { keys: Array.from({ length: 8 }, () => generatePrivateKey()) })).body.agents;
  for (const amount of [USDC * 5, USDC, 100_000]) await sign(...bad.flatMap((a) => Array.from({ length: 20 }, () => transfer(a, bad[0]!.address, amount))));
  const good = await agents(5);
  assert.ok((await sign(...good.map((a) => transfer(a, someone(), 500_000)))).every((r) => r.signature));
});

test("fees have a limit of their own, locked or not", async () => {
  const [a, b] = await agents(2);
  await call("/lock", { why: "test" });
  const r = await sign(...Array.from({ length: 6 }, () => transfer(a!, FEE, USDC, { fee: true })));
  assert.equal(r.filter((x) => x.signature).length * USDC, RULES.fees.agent);
  assert.ok((await sign(transfer(b!, FEE, 5_000, { fee: true })))[0]!.signature);
  assert.equal(await code(transfer(b!, FEE, 5_000)), "locked"); // not marked: a payment like any other
});

test("the same request twice counts once; the same number for something else is refused", async () => {
  const [a] = await agents(1), t = transfer(a!, someone(), USDC);
  const [x, y] = await Promise.all([sign(t), sign(t)]);
  assert.equal(x[0]!.signature, y[0]!.signature);
  assert.equal((await status()).used.all.hour, USDC);
  assert.equal((await sign({ ...t, message: { ...t.message, value: "2" } }))[0]!.error!.code, "nonce");
});

test("signatures nobody used give their room back to the others, not to the agent that asked; used ones, an unreadable chain and one that stands still don't", async () => {
  const [a, b, c, d] = await old(4), share = (L.newHour * L.agentShare) / 100;
  const fill = (x: Agent) => transfer(x, someone(), share);
  const t = [fill(a!), fill(b!)];
  assert.ok((await sign(...t)).every((r) => r.signature));
  assert.equal(await code(fill(c!)), "limit"); // 80 of 100 are gone
  s.chain.at = now();
  pass(800);
  s.chain.used.add(t[0]!.message.nonce);
  s.chain.down = true;
  assert.equal(await code(fill(c!)), "limit");
  s.chain.down = false;
  pass(20);
  assert.equal(await code(fill(c!)), "limit"); // its newest block is from before: the signature could still be used
  s.chain.at = undefined;
  pass(20);
  assert.equal(await code(fill(a!)), "limit"); // its own part
  assert.equal(await code(fill(b!)), "limit");
  assert.equal(await code(fill(c!)), "signed");
  assert.equal(await code(fill(d!)), "limit");
});

test("a few accounts with payments nobody cashes don't keep the limit full", async () => {
  const bad = await old(3), share = (L.newHour * L.agentShare) / 100;
  let refused = 0;
  for (let i = 0; i < 6; i++) {
    await sign(...bad.flatMap((a) => Array.from({ length: 50 }, () => transfer(a, someone(), share / 10, { until: now() + 30 }))));
    pass(200);
    if ((await code(transfer((await agents(1))[0]!, someone(), 5 * USDC))) !== "signed") refused++;
  }
  assert.equal(refused, 0);
  await s.settle();
  const mail = s.mails.find((m) => /REACHED/.test(m.subject))!;
  assert.ok(bad.some((a) => mail.text.includes(a.address.toLowerCase())), mail.text);
  assert.equal(s.mails.filter((m) => /REACHED/.test(m.subject)).length, 1); // once an hour
});

test("payments to our own address are payments, not fees: nobody can use up what fees and refunds need", async () => {
  const bad = await old(4);
  await sign(...bad.flatMap((a) => Array.from({ length: 30 }, () => transfer(a, FEE, USDC))));
  const u = (await status()).used;
  assert.equal(u.fees.day, 0);
  assert.ok(u.all.hour > 0);
  const [a] = await agents(1), fee = transfer(a!, FEE, 5_000, { fee: true });
  assert.equal(await code(fee), "signed");
  assert.equal((await status()).used.fees.day, 5_000);
  // One that never went out gives its room back
  pass(800);
  const all = await old(200);
  await sign(...all.map((x) => transfer(x, FEE, USDC, { fee: true })));
  assert.equal(await code(transfer(a!, FEE, USDC, { fee: true })), "limit");
  pass(800);
  assert.equal(await code(transfer(a!, FEE, USDC, { fee: true })), "signed");
});

test("agents that are new themselves, or pay next to nothing, don't make an address known", async () => {
  const fresh = await agents(RULES.known.agents), aged = await old(RULES.known.agents), x = someone(), y = someone();
  const t = [...fresh.map((a) => transfer(a, x, USDC)), ...aged.map((a) => transfer(a, y, RULES.known.least - 1))];
  await sign(...t);
  for (const { message } of t) s.chain.used.add(message.nonce);
  pass(RULES.known.after + HOUR);
  await sign(transfer(aged[0]!, x, USDC), transfer(aged[1]!, y, USDC));
  assert.equal((await status()).used.new.hour, 2 * USDC);
});

test("money goes back to who gave it, up to what came from them, and that isn't limited", async () => {
  const [a] = await agents(1), user = someone(), thief = someone();
  grant(1, { owner: user, agent: a!.address, spent: 300n * 1_000_000n });
  const back = (to: string, usdc: number, ids: number[]) => sign(transfer(a!, to, usdc * USDC, { grants: ids })).then((r) => r[0]!.error?.code ?? "signed");
  assert.equal(await back(user, 290, [1]), "signed");
  assert.equal((await status()).used.all.hour, 0);
  assert.equal(await back(user, 11, [1]), "signed"); // one more than there was: counted like a payment
  assert.equal((await status()).used.all.hour, 11 * USDC);
  // Whose grant it is and what came out of it is the chain's to say
  assert.equal(await back(thief, 100, [1]), "limit");
  grant(2, { owner: thief, agent: a!.address, spent: 1n });
  grant(3, { owner: thief, agent: someone(), spent: 10n ** 9n });
  grant(4, { owner: thief, agent: a!.address, spent: 10n ** 9n, parent: 1n });
  grant(5, { owner: thief, agent: a!.address, spent: 10n ** 9n, token: someone() });
  assert.equal(await back(thief, 100, [2, 3, 4, 5, 99]), "limit");
});

test("a refund that was never sent doesn't use up what may go back", async () => {
  const [a] = await agents(1), user = someone();
  grant(1, { owner: user, agent: a!.address, spent: 100n * 1_000_000n });
  await call("/lock", { why: "test" });
  const back = () => code(transfer(a!, user, 100 * USDC, { grants: [1] }));
  assert.equal(await back(), "signed");
  assert.equal(await back(), "locked");
  s.chain.at = now();
  pass(800);
  assert.equal(await back(), "locked"); // the chain stands still: the first may still go out
  s.chain.at = undefined;
  assert.equal(await back(), "signed");
});

test("the same refund tried again under its number counts once, with the larger amount; a used or finished one isn't signed anew", async () => {
  const [a] = await agents(1), user = someone(), n = nonce();
  grant(1, { owner: user, agent: a!.address, spent: 100n * 1_000_000n });
  await call("/lock", { why: "test" });
  const back = (usdc: number, number?: Hex) => code(transfer(a!, user, usdc * USDC, { grants: [1], nonce: number }));
  assert.equal(await back(60, n), "signed");
  pass(300);
  assert.equal(await back(50, n), "signed");
  assert.equal(await back(41), "locked"); // the first of the two may be the one that goes out
  assert.equal(await back(101, n), "nonce");
  assert.equal(await back(90, n), "signed");
  assert.equal(await back(11), "locked");
  assert.equal(await back(10), "signed");
  assert.equal(await code(transfer(a!, someone(), 1, { grants: [1], nonce: n })), "nonce");
  pass(800);
  s.chain.used.add(n);
  assert.equal(await back(11), "locked"); // on the way it is found that the 90 went out and the 10 didn't
  assert.equal(await back(10), "signed");
  assert.equal(await back(90, n), "nonce");
});

test("one piece of a long question to the chain fails: that's no answer, not grants that don't exist", async () => {
  const a = await agents(60), users = a.map(() => someone());
  a.forEach((x, i) => grant(i + 1, { owner: users[i]!, agent: x.address, spent: 1_000_000n }));
  await call("/lock", { why: "test" });
  s.chain.refuses = (id) => id === 1;
  const all = () => sign(...a.map((x, i) => transfer(x, users[i]!, USDC, { grants: [i + 1] }))).then((r) => [...new Set(r.map((x) => x.error?.code ?? "signed"))]);
  assert.deepEqual(await all(), ["chain"]);
  s.chain.refuses = undefined;
  assert.deepEqual(await all(), ["chain"]); // not asked again for a moment
  pass(16);
  assert.deepEqual(await all(), ["signed"]);
});

test("a node that fails is left out for a moment, the next one answers meanwhile", async () => {
  const [a] = await agents(1), user = someone(), asked: string[] = [], now = globalThis.fetch;
  for (const i of [1, 2, 3, 4]) grant(i, { owner: user, agent: a!.address, spent: 1_000_000n });
  await call("/lock", { why: "test" });
  globalThis.fetch = (async (u: string | URL | Request, i?: RequestInit) => {
    const host = new URL(String(u instanceof Request ? u.url : u)).host;
    asked.push(host);
    if (host === "rpc.test") throw new Error("busy");
    return now(u, i);
  }) as typeof fetch;
  const publicNode = new URL(NET.publicRpc).host;
  for (const i of [1, 2, 3]) assert.equal(await code(transfer(a!, user, USDC, { grants: [i] })), "signed");
  assert.deepEqual(asked, ["rpc.test", publicNode, publicNode, publicNode]);
  pass(16);
  assert.equal(await code(transfer(a!, user, USDC, { grants: [4] })), "signed");
  assert.equal(asked[4], "rpc.test");
  globalThis.fetch = now;
});

test("a body that is too long isn't read to its end, whatever its header says", async () => {
  let sent = 0;
  const body = new ReadableStream({ pull: (c) => void (sent++ < 200 ? c.enqueue(new Uint8Array(1_000_000)) : c.close()) });
  const r = await s.fetch("https://signer.test/sign", { method: "POST", headers: await authHeaders(SERVER_KEY, "POST", "/sign", ""), body, duplex: "half" } as RequestInit);
  assert.equal(r.status, 413);
  assert.ok(sent < 20, `${sent} MB`);
});

test("locked: no payments and no top-ups; revokes, refunds, their fee and the way home from Circle go on", async () => {
  const [a] = await agents(1), user = someone();
  grant(1, { owner: user, agent: a!.address, spent: 5n * 1_000_000n });
  const topup = { agent: a!.address, key: a!.key, type: "TopUp", contract: NET.spendController!.address, message: { grantId: "1", amount: "1000000", fee: "1000", feeRecipient: FEE, nonce: nonce(), deadline: String(now() + 120) } };
  const revoke = { agent: a!.address, key: a!.key, type: "Revoke", contract: NET.spendController!.address, message: { grantId: "1", signer: a!.address, nonce: nonce(), deadline: String(now() + 3600) } };
  assert.ok((await sign(topup))[0]!.signature);
  assert.equal((await call("/lock", { why: "money left without a signature" })).status, 200);
  const r = await sign(transfer(a!, someone(), 1), { ...topup, message: { ...topup.message, nonce: nonce() } }, revoke, transfer(a!, user, 5 * USDC, { grants: [1] }), transfer(a!, FEE, 5_000, { fee: true }), transfer(a!, user, 1, { grants: [1] }));
  assert.deepEqual(r.map((x) => x.error?.code ?? "signed"), ["locked", "locked", "signed", "signed", "signed", "locked"]);
  s.chain.down = true;
  const [b] = await agents(1);
  assert.equal((await sign(transfer(b!, user, 1, { grants: [7] })))[0]!.error!.code, "chain");
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0]!.text, /money left without a signature/);
});

test("what an honest server never asks for locks everything, the rest of the same request too", async () => {
  const strange: ((a: Agent) => unknown)[] = [
    (a) => transfer(a, someone(), 1, { from: someone() }),
    (a) => ({ ...transfer(a, someone(), 1), type: "Permit" }),
    (a) => ({ ...transfer(a, someone(), 1), type: "Delegate" }),
    (a) => ({ agent: a.address, key: a.key, type: "TopUp", contract: NET.spendController!.address, message: { grantId: "1", amount: "1", fee: "5000000", feeRecipient: someone(), nonce: nonce(), deadline: String(now() + 60) } }),
    (a) => ({ agent: a.address, key: a.key, type: "Revoke", contract: someone(), message: { grantId: "1", signer: a.address, nonce: nonce(), deadline: String(now() + 60) } }),
    (a) => ({ agent: a.address, key: a.key, type: "ReceiveWithAuthorization", contract: NET.usdc.address, message: { from: a.address, to: someone(), value: "1", validAfter: "0", validBefore: String(now() + 60), nonce: nonce() } }),
  ];
  for (const f of strange) {
    s.close();
    s = localSigner({ env: { OWNERS: owner.address } });
    const [a] = await agents(1);
    const r = await sign(f(a!), transfer(a!, someone(), 1));
    assert.ok(r[0]!.error);
    assert.equal(r[1]!.error!.code, "locked");
    assert.equal((await status()).lock!.by, "signer");
  }
});

test("what a buyer or a seller can cause is refused and locks nothing", async () => {
  const [a] = await agents(1);
  const bad = [
    transfer(a!, someone(), 1, { contract: someone() }), transfer(a!, someone(), 0), transfer(a!, `0x${"0".repeat(40)}`, 1), transfer(a!, "nobody", 1),
    transfer(a!, someone(), 1, { until: now() }), transfer(a!, someone(), 1, { until: now() + 3_700 }), transfer(a!, someone(), 1, { contract: NET.gateway!.wallet, until: now() + 60 * DAY }),
    transfer(a!, someone(), 10_000, { contract: NET.gateway!.wallet }), transfer(a!, someone(), 1e11), { ...transfer(a!, someone(), 1), message: null }, null, 5, { ...transfer(a!, someone(), 1), grants: ["x"] },
  ];
  const r = await sign(...bad);
  assert.ok(r.every((x) => x.error && !x.signature), JSON.stringify(r));
  assert.equal((await status()).lock, null);
  assert.equal((await call("/sign", { asks: Array(201).fill(null) })).status, 400);
  assert.equal((await status()).used.all.hour, 0);
});

test("only the owner's wallet opens the lock and changes limits, each order once", async () => {
  await call("/lock", { why: "test" });
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await order("open", "", { by: stranger })).body.error!.code, "signature");
  assert.equal((await order("open", "", { until: now() - 1 })).body.error!.code, "late");
  assert.equal((await order("open", "", { until: now() + 7_000 })).body.error!.code, "late");
  assert.equal((await order("open", "", { number: 7 })).body.error!.code, "used");
  const o = await order("open");
  assert.deepEqual([o.status, o.body.lock], [200, null]);
  await call("/lock", { why: "again" });
  assert.equal(await o.again(), 400);
  assert.ok((await status()).lock);
  assert.equal((await order("limits", JSON.stringify({ newHour: L.allHour + 1 }))).body.error!.code, "bad_request"); // above the one for everybody
  assert.equal((await order("limits", JSON.stringify({ allHour: -1 }))).status, 400);
  assert.equal((await order("limits", '{"other":1}')).status, 400);
  assert.equal((await order("limits", JSON.stringify({ allHour: 500e6 }))).status, 200);
  assert.equal((await status()).limits.allHour, 500e6);
  assert.equal((await order("status")).status, 200);
  await order("lock");
  assert.ok((await status()).lock);
});

test("the limits it starts with make sense", () => {
  assert.equal(limitProblem(real.DEFAULT_LIMITS), undefined);
  assert.ok(real.RULES.known.agents > 1 && real.RULES.known.after >= DAY && real.RULES.small.percent > 0 && real.RULES.small.percent < 100 && real.RULES.fees.agent > 0 && real.RULES.fees.percent <= 100);
});

test("without an owner nobody gives orders", async () => {
  s.close();
  s = localSigner();
  assert.equal((await order("open")).body.error!.code, "signature");
});

test("old agents can only be brought in during the week of the move", async () => {
  const adopt = async () => (await call<{ agents: Agent[] }>("/adopt", { keys: [generatePrivateKey()] })).body.agents[0]!;
  await adopt();
  pass(8 * DAY);
  const late = await adopt();
  assert.equal(Number(s.db.prepare("SELECT first_at FROM agents WHERE agent = ?").get(late.address.toLowerCase())!.first_at), now());
});

test("the book survives a restart, and lists what was signed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "signer-")), file = join(dir, "book.db");
  try {
    s.close();
    s = localSigner({ file });
    const [a] = await agents(1), to = someone();
    const t = transfer(a!, to, 7);
    await sign(t);
    await call("/lock", { why: "stay" });
    s.close();
    s = localSigner({ file });
    assert.equal((await status()).lock!.why, "stay");
    const { signed } = (await call<{ signed: Record<string, unknown>[] }>("/signed", { after: 0 })).body;
    assert.deepEqual(signed, [{ seq: 1, agent: a!.address.toLowerCase(), nonce: t.message.nonce, kind: "pay", to: to.toLowerCase(), amount: 7, at: now() }]);
    assert.equal(((await call<{ signed: unknown[] }>("/signed", { after: 1 })).body.signed).length, 0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true });
    s = localSigner();
  }
});

test("no answer carries a key or a secret", async () => {
  const key = generatePrivateKey();
  const texts = await Promise.all([call("/adopt", { keys: [key] }), call("/adopt", { keys: ["0x12"] }), call("/sign", { asks: [{ key }] }), call("/status", {})]);
  const all = JSON.stringify(texts);
  for (const secret of [key.slice(2), s.env.SEAL_KEY, SERVER_KEY, "rpc.test"]) assert.ok(!all.includes(secret));
  const page = await (await s.fetch("https://signer.test/")).text();
  assert.ok(page.includes("<html") && !page.includes(s.env.SEAL_KEY));
});

test("a wallet that was signed over to a contract can be made an ordinary one again, also while it is locked; to any other contract it can't be asked for", async () => {
  const { recoverAuthorizationAddress } = await import("viem/utils"), key = generatePrivateKey(), a = (await call<{ agents: { address: Address; key: string }[] }>("/adopt", { keys: [key] })).body.agents[0]!;
  await call("/lock", { why: "x" });
  s.chain.code.add(a.address.toLowerCase());
  const ask = { agent: a.address, key: a.key, type: "Plain", contract: zeroAddress, message: { number: "3" } };
  const { results } = (await call<{ results: { signature?: Hex }[] }>("/sign", { asks: [ask, ask, { ...ask, message: { number: "3", contract: a.address, chainId: "0" } }, { ...ask, message: { number: "x" } }] })).body;
  const { r, s: S, yParity } = parseSignature(results[0]!.signature!);
  assert.equal(await recoverAuthorizationAddress({ authorization: { address: zeroAddress, chainId: NET.chain.id, nonce: 3, r, s: S, yParity } }), a.address);
  assert.deepEqual([results[1], results[2], results[3]!.signature], [results[0], results[0], undefined]);
  // Only when it is needed: such a signature never ends
  const no = async () => ((await call<{ results: { error?: { code: string } }[] }>("/sign", { asks: [{ ...ask, message: { number: "4" } }] })).body.results[0]!.error?.code);
  s.chain.code.clear();
  assert.equal(await no(), "plain");
  s.chain.down = true;
  assert.equal(await no(), "chain");
});
