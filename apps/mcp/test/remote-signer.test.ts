// The server with a separate signer: the real signer (apps/signer) in this process, asked over its own requests.

import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, zeroAddress, type Address, type LocalAccount } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GATEWAY_BURN_DOMAIN, authorizationTypes, gatewayBurnTypes, gatewayDepositTypedData, gatewayDomain, gatewayWithdrawalSpec, randomNonce, usdcDomain } from "@allotrxyz/shared";
import { revokeTypedData, spendRelayRefunder, topUpTypedData } from "@allotrxyz/spend-controller";
import { Sealer } from "@allotrxyz/signer/seal";
import { FEE, localSigner, NET, SERVER_KEY } from "../../signer/test/local.ts";
import { AccountService } from "../src/accounts.ts";
import { agentVault, ENGINE, startAgentVault, watchSigner } from "../src/agent-vault.ts";
import { LotCredit } from "../src/credit.ts";
import { GuardStore, noted } from "../src/guard-store.ts";
import { AesGcmVault } from "../src/keys.ts";
import { SignerClient, SignerError, type SignerStatus } from "../src/remote-signer.ts";
import { rescue } from "../src/rescue.ts";
import { openMcpDatabase } from "../src/sqlite.ts";

const MASTER = "33".repeat(32), URL_ = "https://signer.test";
const nowS = () => Math.floor(Date.now() / 1000);
const dir = mkdtempSync(join(tmpdir(), "allotr-signer-"));
let s = localSigner(), n = 0;
const outside = globalThis.fetch;
beforeEach(() => {
  s.close();
  s = localSigner();
  const other = globalThis.fetch;
  globalThis.fetch = ((u: string | URL | Request, i?: RequestInit) => (String(u).startsWith(URL_) ? s.fetch(u, i) : other(u, i))) as typeof fetch;
});
after(() => (s.close(), (globalThis.fetch = outside), rmSync(dir, { recursive: true, force: true })));

const env = { MCP_SIGNER_URL: URL_, MCP_SIGNER_KEY: SERVER_KEY };
const newDb = () => openMcpDatabase(join(dir, `${++n}.db`));
const lines: string[] = [];
const log = (l: string) => void lines.push(l);
const start = async (db: ReturnType<typeof newDb>, e: Record<string, string> = env, o: { feeAddress?: string } = {}) => {
  lines.length = 0;
  const v = agentVault(db, e, log);
  await startAgentVault(v, db, { log, tries: 1, ...o });
  return { v, accounts: new AccountService(db.accounts, v.vault) };
};
const typed = (a: LocalAccount, td: unknown, hint?: unknown) => (a.signTypedData as (t: unknown, h?: unknown) => Promise<string>)(td, hint);
const pay = (from: Address, to: Address, value: bigint) => ({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: { from, to, value, validAfter: 0n, validBefore: BigInt(nowS() + 600), nonce: randomNonce() } });
const someone = () => privateKeyToAccount(generatePrivateKey()).address;

test("every message the server has signed comes out of the signer exactly as from the key itself", async () => {
  const db = newDb();
  const old = new AccountService(db.accounts, new AesGcmVault(MASTER));
  const { id } = old.create({ email: "a@example.com" });
  old.ensureOrchestrator(id);
  const local = old.orchestratorSigner(id), a = local.address;
  const { accounts } = await start(db, { ...env, MCP_MASTER_KEY: MASTER });
  const remote = accounts.orchestratorSigner(id);
  assert.equal(remote.address, a);
  const until = BigInt(nowS() + 120), nonce = randomNonce;
  const messages: Record<string, unknown> = {
    payment: pay(a, someone(), 20_000n),
    "payment through Circle": { domain: gatewayDomain(NET), types: authorizationTypes, primaryType: "TransferWithAuthorization", message: { from: a, to: someone(), value: 1_000n, validAfter: 0n, validBefore: BigInt(nowS() + 4 * 86_400 + 60), nonce: nonce() } },
    "top-up": topUpTypedData({ grantId: 3n, amount: 1_000_000n, fee: 1_000n, feeRecipient: FEE, nonce: nonce(), deadline: until }),
    "top-up without a fee": topUpTypedData({ grantId: 3n, amount: 1_000_000n, fee: 0n, feeRecipient: undefined, nonce: nonce(), deadline: until }),
    revoke: revokeTypedData({ grantId: 3n, signer: a, nonce: nonce(), deadline: until }),
    "deposit at Circle": gatewayDepositTypedData(NET, { from: a, value: 1_000_000n, validBefore: until, nonce: nonce() }),
    "back from Circle": { domain: GATEWAY_BURN_DOMAIN, types: gatewayBurnTypes, primaryType: "BurnIntent", message: { maxBlockHeight: 2n ** 256n - 1n, maxFee: 5_000n, spec: gatewayWithdrawalSpec(NET, a, 900_000n, nonce()) } },
  };
  for (const [what, td] of Object.entries(messages)) assert.equal(await typed(remote, td), await typed(local, td), what);
  await assert.rejects(remote.signMessage({ message: "x" }), SignerError);
  assert.equal((await new SignerClient({ url: URL_, key: SERVER_KEY, fetch: s.fetch }).status()).lock, null);
  db.close();
});

test("a refund takes the owner's grants along, so it goes out while signing is locked; a payment doesn't", async () => {
  const db = newDb(), { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  const agent = accounts.ensureOrchestrator(id), user = someone(), signer = accounts.orchestratorSigner(id);
  db.grants.upsert([{ id: 5, owner: user, agent, parent: 0, expiry: nowS() + 999, revoked: true }], 5);
  s.chain.grants.set(5, { owner: user, agent, spent: 2_000_000n });
  await v.client!.lock("test");
  let body: { signature?: string; fee?: { signature?: string } } = {};
  const refund = spendRelayRefunder({ url: "https://relay.test", agent: signer, grantId: 5n, owner: user, fetch: (async (_u: unknown, i: RequestInit) => ((body = JSON.parse(String(i.body))), Response.json({ txHash: "0x1" }))) as typeof fetch });
  await refund(2_000_000n, { amount: 5_000n, recipient: FEE });
  assert.match(body.signature!, /^0x/);
  assert.match(body.fee!.signature!, /^0x/);
  await assert.rejects(typed(signer, pay(agent, someone(), 1n)), (e: SignerError) => e.code === "locked");
  // The engine names the grant itself, for a wallet the index doesn't know yet
  const other = someone();
  s.chain.grants.set(6, { owner: other, agent, spent: 1n });
  await assert.rejects(typed(signer, pay(agent, other, 1n)), SignerError);
  assert.match(await typed(signer, pay(agent, other, 1n), { grantId: "6" }), /^0x/);
  db.close();
});

test("the security engine's rescue works with the signer locked: every grant revoked, all money back to its owner, nothing the watch doesn't know", async () => {
  const db = newDb(), { v, accounts } = await start(db), own = new DatabaseSync(join(dir, `${n}.db`)), store = new GuardStore(own, nowS), usdc = new Map<string, bigint>(), gone = new Set<number>(), owners = new Map<string, Address>();
  for (let i = 1; i <= 120; i++) {
    const { id } = accounts.create({ email: `r${i}@example.com` }), agent = accounts.ensureOrchestrator(id), owner = someone();
    db.grants.upsert([{ id: i, owner, agent, parent: 0, expiry: nowS() + 9_999, revoked: false }], i);
    s.chain.grants.set(i, { owner, agent, spent: 1_500_000n });
    new LotCredit(db.storesFor(id).kv).addLot(`spend:${i}`, owner, 1_500_000n);
    usdc.set(agent.toLowerCase(), 1_500_000n);
    owners.set(agent.toLowerCase(), owner);
  }
  const kv = db.storesFor("_global").kv, watch = watchSigner({ client: v.client!, remote: v.remote!, log, kv, knows: () => (a, x) => store.knows(a, x) });
  watch.lock("the security engine: a test");
  while ((await v.client!.status()).lock === null) await new Promise((r) => setTimeout(r, 5));
  s.http.count = 0;
  const post = (async (_u: string, init: RequestInit) => {
    for (const c of (JSON.parse(init.body as string) as { calls: Record<string, string>[] }).calls) {
      if (c.kind === "revoke") gone.add(Number(c.grantId));
      else {
        assert.equal(getAddress(c.to!), getAddress(owners.get(c.from!.toLowerCase())!));
        usdc.set(c.from!.toLowerCase(), usdc.get(c.from!.toLowerCase())! - BigInt(c.value!));
        s.chain.used.add(c.nonce!.toLowerCase());
      }
    }
    return Response.json({ txHash: "0x1" });
  }) as typeof fetch;
  const r = await rescue({
    store, signer: (id) => noted(accounts.orchestratorSigner(id), usdcDomain.verifyingContract as Address, store), storesFor: (id) => db.storesFor(id), kept: kv, relay: { url: "https://relay.test", key: "k", fetch: post }, log,
    chain: {
      balances: async (all) => all.map((a) => usdc.get(a.toLowerCase())!), drawable: async (all) => all.map(() => 0n), wait: async () => {},
      revoked: async (all) => all.map((g) => gone.has(Number(g))), used: async (all) => all.map((t) => s.chain.used.has(t.nonce.toLowerCase())),
    },
  });
  assert.deepEqual([r.revoked, r.open, r.wallets, r.sent, r.stayed], [120, 0, 120, 180_000_000n, 0n]);
  assert.ok(s.http.count <= 10, `${s.http.count} requests`); // not one per signature: 240 of them
  lines.length = 0;
  await watch.tick();
  assert.ok(!lines.some((l) => /never asked/.test(l)), lines.join("\n"));
  own.close();
  db.close();
});

test("what is asked for together goes in one request, each with its own answer", async () => {
  const db = newDb(), { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  const a = accounts.ensureOrchestrator(id), signer = accounts.orchestratorSigner(id);
  await v.client!.status();
  s.http.count = 0;
  const r = await Promise.allSettled(Array.from({ length: 150 }, (_, i) => typed(signer, pay(a, someone(), i === 7 ? 0n : 1n))));
  assert.equal(s.http.count, 2);
  assert.deepEqual(r.flatMap((x, i) => (x.status === "rejected" ? [i] : [])), [7]);
  db.close();
});

test("the signer away: tried twice, then a clear error; new accounts wait; back again without a restart", async () => {
  const db = newDb(), { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  const a = accounts.ensureOrchestrator(id), signer = accounts.orchestratorSigner(id);
  s.http.broken = true;
  s.http.count = 0;
  await assert.rejects(typed(signer, pay(a, someone(), 1n)), /no payment was made/);
  assert.equal(s.http.count, 2);
  for (let i = 0; i < 199; i++) accounts.ensureOrchestrator(accounts.create({ email: `${i}@example.com` }).id);
  assert.throws(() => accounts.create({ email: "last@example.com" }), /try again/);
  assert.equal(accounts.findByEmail("last@example.com"), undefined); // no half-made account
  s.http.broken = false;
  await new Promise((r) => setTimeout(r, 20));
  assert.throws(() => accounts.create({ email: "last@example.com" })); // this one asks for new ones
  await v.remote!.fill(1);
  accounts.create({ email: "last@example.com" });
  assert.match(await typed(signer, pay(a, someone(), 1n)), /^0x/);
  const all = db.agentKeys.every();
  assert.equal(new Set(all.map((k) => k.address)).size, 201); // nobody shares an agent
  assert.ok(all.every((k) => k.keyEnc.startsWith("s1:")));
  db.close();
});

test("an answer that got lost: the second try gets the same signature and counts once", async () => {
  const db = newDb();
  let lose = true;
  const client = new SignerClient({ url: URL_, key: SERVER_KEY, fetch: (async (u: string, i: RequestInit) => {
    const r = await s.fetch(u, i);
    if (lose && u.endsWith("/sign")) return (lose = false), Promise.reject(new Error("reset"));
    return r;
  }) as typeof fetch });
  const [a] = await client.agents(1);
  const m = pay(a!.address, someone(), 9n).message;
  await client.sign({ agent: a!.address, key: a!.key, type: "TransferWithAuthorization", contract: NET.usdc.address, message: { ...m } });
  assert.equal((await client.status()).used.all.hour, 9);
  assert.equal((await client.signed(0)).length, 1);
  db.close();
});

test("the move: every key goes, those put aside too; the same agents afterwards, twice changes nothing, and back again", async (t) => {
  const path = join(dir, "move.db"), db = openMcpDatabase(path);
  const old = new AccountService(db.accounts, new AesGcmVault(MASTER));
  const ids = Array.from({ length: 130 }, (_, i) => old.create({ email: `${i}@example.com` }).id);
  for (const id of ids) old.ensureOrchestrator(id);
  const aside = db.accounts.orchestrator(ids[0]!)!.address;
  db.setAgentAside(ids[0]!);
  old.ensureOrchestrator(ids[0]!);
  const before = db.agentKeys.every();
  assert.equal(before.length, 131);

  // A signer that doesn't know our fee address: nothing moves
  await start(db, { ...env, MCP_MASTER_KEY: MASTER }, { feeAddress: someone() });
  assert.match(lines.join(), /OWN_FEE_ADDRESSES/);
  assert.deepEqual(db.agentKeys.every(), before);
  // One that doesn't answer: the same, and the agents still sign here
  s.http.broken = true;
  const alone = await start(db, { ...env, MCP_MASTER_KEY: MASTER });
  assert.match(lines.join(), /!!! the signer can't be used/);
  assert.deepEqual(db.agentKeys.every(), before);
  const from = alone.accounts.orchestratorSigner(ids[1]!);
  assert.match(await typed(from, pay(from.address, someone(), 1n)), /^0x/);
  s.http.broken = false;

  const { accounts } = await start(db, { ...env, MCP_MASTER_KEY: MASTER }, { feeAddress: FEE });
  assert.match(lines.join(), /131 agent keys are with the signer now/);
  const moved = db.agentKeys.every();
  assert.deepEqual(moved.map((k) => k.address), before.map((k) => k.address));
  assert.ok(moved.some((k) => k.address === aside) && moved.every((k) => k.keyEnc.startsWith("s1:")));
  assert.equal(db.agentKeys.copies().length, 131);
  const x = accounts.orchestratorSigner(ids[5]!);
  assert.match(await typed(x, pay(x.address, someone(), 1n)), /^0x/);
  await start(db, { ...env, MCP_MASTER_KEY: MASTER });
  assert.deepEqual(db.agentKeys.every(), moved);

  // An account from after the move, then back to the way before
  const late = accounts.create({ email: "late@example.com" }).id;
  accounts.ensureOrchestrator(late);
  db.close();
  // The script is a process of its own: it asks the signer over a real connection
  const web = createServer(async (q, r) => {
    const parts: Buffer[] = [];
    for await (const p of q) parts.push(p as Buffer);
    const a = await s.fetch(`${URL_}${q.url}`, { method: q.method, headers: q.headers as Record<string, string>, body: Buffer.concat(parts) });
    r.writeHead(a.status, { "content-type": "application/json" }).end(await a.text());
  });
  await new Promise<void>((ok) => web.listen(0, "127.0.0.1", ok));
  t.after(() => web.close());
  const asked = { MCP_SIGNER_URL: `http://127.0.0.1:${(web.address() as AddressInfo).port}`, MCP_SIGNER_KEY: SERVER_KEY };
  const run = (args: string[], e: Record<string, string>) => new Promise<string>((ok) => {
    execFile(process.execPath, ["scripts/signer-keys.ts", ...args], { env: { PATH: process.env.PATH, MCP_DB_PATH: path, ...e }, cwd: join(import.meta.dirname, "../../.."), encoding: "utf8" }, (e, out, err) => ok(e ? `failed: ${err}` : out));
  });
  assert.match(await run([], {}), /132 agent keys: 132 with the signer, 0 in the database.*Copies from before the move: 131\.\n$/);
  assert.match(await run([], asked), /The signer opens all 132\.\nThe signer is open\.\nThe signer's own eye hasn't looked at the chain yet\./);
  const [who, sealedKey] = (await run(["sample"], {})).trim().split(" ");
  assert.equal((await new Sealer(NET.chain.id, s.env.SEAL_KEY).account(who as Address, sealedKey!)).address.toLowerCase(), who!.toLowerCase());
  assert.match(await run(["back"], { MCP_MASTER_KEY: "44".repeat(32) }), /failed/);
  assert.match(await run(["back"], { MCP_MASTER_KEY: MASTER }), /failed: 1 agents were made after the move/);
  assert.match(await run(["back"], { MCP_MASTER_KEY: MASTER, SIGNER_SEAL_KEY: s.env.SEAL_KEY }), /132 keys are back/);
  const again = openMcpDatabase(path), back = new AccountService(again.accounts, new AesGcmVault(MASTER));
  for (const id of [...ids, late]) assert.equal(back.orchestratorSigner(id).address.toLowerCase(), again.accounts.orchestrator(id)!.address);

  // Forward once more, and the copies go
  assert.match(await run(["finish"], {}), /failed: 132 keys haven't moved/);
  await start(again, { ...env, MCP_MASTER_KEY: MASTER });
  again.close();
  assert.match(await run(["finish"], {}), /failed: .*MCP_SIGNER_URL and MCP_SIGNER_KEY aren't set.*nothing was deleted/);
  // The signer doesn't open one of them (sealed with another key): the copies are all there is
  const raw = new DatabaseSync(path), { address, k: own } = raw.prepare("SELECT address, key_enc AS k FROM orchestrators LIMIT 1").get() as { address: string; k: string };
  const put = (k: string) => raw.prepare("UPDATE orchestrators SET key_enc = ? WHERE address = ?").run(k, address);
  put((await new Sealer(NET.chain.id, "b2".repeat(32)).seal(generatePrivateKey())).key);
  assert.match(await run([], asked), /PROBLEM: the signer doesn't open every key/);
  assert.match(await run(["finish"], asked), /failed: The signer doesn't open every key .*nothing was deleted/);
  put(own);
  raw.close();
  assert.match(await run(["finish"], asked), /132 copies deleted/);
  for (const f of [path, `${path}-wal`]) if (existsSync(f)) assert.ok(!readFileSync(f).includes("v1:"), f); // not in what the file let go of either
  assert.match(await run([], {}), /Copies from before the move: 0/);
  const end = openMcpDatabase(path), only = await start(end);
  assert.deepEqual(lines, []);
  assert.equal(only.accounts.orchestratorSigner(ids[0]!).address.toLowerCase(), end.accounts.orchestrator(ids[0]!)!.address);
  end.deleteAccount(ids[0]!);
  end.close();
});

test("a deleted account's copy goes with it", async () => {
  const db = newDb(), old = new AccountService(db.accounts, new AesGcmVault(MASTER));
  const { id } = old.create({ email: "a@example.com" });
  old.ensureOrchestrator(id);
  await start(db, { ...env, MCP_MASTER_KEY: MASTER });
  assert.equal(db.agentKeys.copies().length, 1);
  db.deleteAccount(id);
  assert.equal(db.agentKeys.copies().length, 0);
  db.close();
});

test("a signer that answers with other agents changes nothing", async () => {
  const db = newDb(), old = new AccountService(db.accounts, new AesGcmVault(MASTER));
  old.ensureOrchestrator(old.create({ email: "a@example.com" }).id);
  const before = db.agentKeys.every(), wrong = await new Sealer(NET.chain.id, "11".repeat(32)).create();
  const real = s.fetch;
  s.fetch = (async (u: string, i: RequestInit) => (String(u).endsWith("/adopt") ? Response.json({ agents: [wrong] }) : real(u, i))) as typeof fetch;
  await start(db, { ...env, MCP_MASTER_KEY: MASTER });
  assert.match(lines.join(), /other agents/);
  assert.deepEqual(db.agentKeys.every(), before);
  db.close();
});

test("settings: a half set-up signer, plain http and no key at all don't start", () => {
  const db = newDb();
  assert.throws(() => agentVault(db, {}), /MCP_MASTER_KEY/);
  assert.throws(() => agentVault(db, { MCP_SIGNER_URL: URL_, MCP_MASTER_KEY: MASTER }), /both/);
  assert.throws(() => agentVault(db, { MCP_SIGNER_URL: "http://signer.test", MCP_SIGNER_KEY: "x" }), /https/);
  assert.ok(agentVault(db, { MCP_MASTER_KEY: MASTER }).vault instanceof AesGcmVault);
  db.close();
});

test("the watch tells once when the signer locks or stops answering, and once when it's over", async () => {
  const said: string[] = [];
  let next: Partial<SignerStatus> | undefined = { lock: null, seq: 0 };
  const client = { status: async () => { if (!next) throw new Error("away"); return next as SignerStatus; }, signed: async () => [], lock: async () => {} };
  const w = watchSigner({ client, remote: { asked: () => true, forget() {} }, log: (l) => said.push(l) });
  const ticks = async (k: number) => { for (let i = 0; i < k; i++) await w.tick(); };
  await ticks(2);
  next = { lock: { at: 1, why: "because", by: "signer" }, seq: 0 };
  await ticks(2);
  assert.equal(w.locked(), true);
  next = { lock: null, seq: 0 };
  await ticks(1);
  next = undefined;
  await ticks(5);
  assert.equal(w.answering(), false);
  next = { lock: null, seq: 0 };
  await ticks(2);
  assert.deepEqual(said.map((l) => l.slice(0, 28)), ["!!! the signer is LOCKED (by", "the signer is open again", "!!! the signer hasn't answer", "the signer answers again"]);
});

test("an agent's wallet can only be signed back to itself, never over to a contract", async () => {
  const db = newDb(), { v, accounts } = await start(db), { id } = accounts.create({ email: "a@example.com" }), a = accounts.ensureOrchestrator(id), signer = accounts.orchestratorSigner(id);
  await assert.rejects(signer.signAuthorization!({ address: zeroAddress, chainId: NET.chain.id, nonce: 1 }), /isn't signed over/); // not needed now, and it would never end
  s.chain.code.add(a.toLowerCase());
  const auth = await signer.signAuthorization!({ address: zeroAddress, chainId: NET.chain.id, nonce: 1 });
  assert.equal((await recoverAuthorizationAddress({ authorization: auth } as never)).toLowerCase(), a.toLowerCase());
  await assert.rejects(signer.signAuthorization!({ address: someone(), chainId: NET.chain.id, nonce: 1 }), /never signed over/);
  const w = watchSigner({ client: v.client!, remote: v.remote!, log });
  lines.length = 0;
  await w.tick();
  assert.deepEqual(lines, []);
  db.close();
});

test("a theft the signer saw is passed on, and what runs here is said with every look", async () => {
  const said: unknown[] = [], lock = { at: 7, why: "seen", by: "signer", theft: true as const };
  let next: Partial<SignerStatus> = { lock: null, seq: 0, eye: { ok: 5, wallets: 1 } };
  const w = watchSigner({ client: { status: async (v) => (said.push(v), next as SignerStatus), signed: async () => [], lock: async () => {} }, remote: { asked: () => true, forget() {} }, log: () => {}, version: "v9", onTheft: (l) => void said.push(l) });
  await w.tick();
  next = { lock: { at: 6, why: "by hand", by: "owner" }, seq: 0 };
  await w.tick();
  assert.equal(w.eye(), 0);
  next = { lock, seq: 0, eye: { ok: 9, wallets: 1 } };
  await w.tick();
  assert.deepEqual([said, w.eye()], [["v9", "v9", "v9", lock], 9]);
});

test("somebody else with the server's key and the sealed keys: seen at the next look, and locked", async () => {
  const db = newDb(), { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  const a = accounts.ensureOrchestrator(id), signer = accounts.orchestratorSigner(id);
  const w = watchSigner({ client: v.client!, remote: v.remote!, log });
  await w.tick();
  for (let i = 0; i < 3; i++) await typed(signer, pay(a, someone(), 1n));
  await typed(signer, revokeTypedData({ grantId: 3n, signer: a, nonce: randomNonce(), deadline: BigInt(nowS() + 60) }));
  await w.tick();
  assert.equal((await v.client!.status()).lock, null);
  assert.deepEqual(lines, []);
  // The emergency script revokes with a client of its own: that isn't a stranger
  const other = agentVault(db, env).vault.signer(a, db.accounts.orchestrator(id)!.keyEnc, id);
  await typed(other, revokeTypedData({ grantId: 3n, signer: a, nonce: randomNonce(), deadline: BigInt(nowS() + 60) }));
  await w.tick();
  assert.equal((await v.client!.status()).lock, null);
  await typed(other, pay(a, someone(), 1n));
  await w.tick();
  assert.match(lines.join(), /URGENT the signer signed 1 messages this server never asked for/);
  assert.match((await v.client!.status()).lock!.why, /somebody else/);
  await assert.rejects(typed(other, pay(a, someone(), 1n)), SignerError);
  db.close();
});

test("a restart doesn't hide what was signed meanwhile, nor forget a lock that is still to be told", async () => {
  const db = newDb(), kv = db.storesFor("_global").kv, { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  const a = accounts.ensureOrchestrator(id), signer = accounts.orchestratorSigner(id), engine = new Set<string>();
  const watch = (x: typeof v) => watchSigner({ client: x.client!, remote: x.remote!, log, kv, knows: () => (_a, nonce) => engine.has(nonce) });
  await watch(v).tick();
  const mine = pay(a, someone(), 50_000n);
  engine.add(mine.message.nonce);
  await typed(signer, mine);
  await typed(signer, pay(a, someone(), 900n)); // through Circle, say: the engine doesn't write those down
  const next = await start(db);
  await watch(next.v).tick();
  assert.equal((await v.client!.status()).lock, null);
  // The process before asked, and the signer answered only after this one had looked for the first time
  const running = watch(next.v), late = pay(a, someone(), 50_000n);
  await running.tick();
  engine.add(late.message.nonce);
  await typed(signer, late);
  await running.tick();
  assert.equal((await v.client!.status()).lock, null);
  await typed(agentVault(db, env).vault.signer(a, db.accounts.orchestrator(id)!.keyEnc, id), pay(a, someone(), 50_000n)); // the thief, while nobody looks
  s.http.broken = true;
  const third = agentVault(db, env);
  watch(third).lock("the security engine: proof");
  await new Promise((r) => setTimeout(r, 10));
  s.http.broken = false;
  await watch(agentVault(db, env)).tick();
  assert.match(lines.join(), /never asked for/);
  assert.match((await v.client!.status()).lock!.why, /proof/);
  db.close();
});

test("a fee recipient the signer doesn't know is refused here: it doesn't lock", async () => {
  const db = newDb(), { v, accounts } = await start(db);
  const { id } = accounts.create({ email: "a@example.com" });
  accounts.ensureOrchestrator(id);
  const topup = (feeRecipient: Address) => typed(accounts.orchestratorSigner(id), topUpTypedData({ grantId: 3n, amount: 1n, fee: 1n, feeRecipient, nonce: randomNonce(), deadline: BigInt(nowS() + 60) }));
  await assert.rejects(topup(someone()), /address the signer doesn't know/);
  assert.match(lines.join(), /OWN_FEE_ADDRESSES/);
  assert.match(await topup(FEE), /^0x/);
  assert.equal((await v.client!.status()).lock, null);
  db.close();
});

test("a lock the signer couldn't be told about is told at the next look", async () => {
  const db = newDb(), { v } = await start(db);
  const w = watchSigner({ client: v.client!, remote: v.remote!, log });
  s.http.broken = true;
  w.lock("the security engine: a transfer nobody signed");
  await new Promise((r) => setTimeout(r, 10));
  assert.match(lines.join(), /couldn't be locked/);
  s.http.broken = false;
  await w.tick();
  assert.match((await v.client!.status()).lock!.why, /a transfer nobody signed/);
  db.close();
});

test("an admin has opened before the signer could be told: it isn't locked afterwards", async () => {
  const db = newDb(), { v } = await start(db), w = watchSigner({ client: v.client!, remote: v.remote!, log, kv: db.storesFor("_global").kv });
  s.http.broken = true;
  w.lock("the security engine: x");
  await new Promise((r) => setTimeout(r, 10));
  w.leave();
  s.http.broken = false;
  await w.tick();
  assert.equal((await v.client!.status()).lock ?? undefined, undefined);
  db.close();
});

test("once a day the signer is given the open grants whose end it may have to sign without us; one that doesn't know that yet does no harm", async () => {
  let t = 1_800_000_000, fail = false;
  const kv = new Map<string, string>(), given: number[][] = [], said: string[] = [];
  const w = watchSigner({
    client: { status: async () => ({ now: t, lock: null, seq: 0, used: {} as never, limits: {}, feeAddresses: [] }), signed: async () => [], lock: async () => {}, keep: async (g) => { if (fail) throw new SignerError("not_found", "nothing here"); given.push(g.map((x) => x.grant)); return g.length; } },
    remote: { asked: () => true, forget() {} }, log: (l) => said.push(l), now: () => t, kv: { get: (_n, k) => kv.get(k), set: (_n, k, v) => void kv.set(k, v), delete: (_n, k) => void kv.delete(k) },
    grants: () => [{ agent: "0x1", key: "s1:x", grant: 7 }],
  });
  const rounds = async (n: number, s: number) => { for (let i = 0; i < n; i++) ((t += s), await w.tick(), await new Promise((r) => setImmediate(r))); };
  await rounds(5, 60);
  assert.deepEqual(given, [[7]]);
  fail = true;
  await rounds(1, 86_400);
  await rounds(10, 60);
  assert.equal(said.filter((l) => /couldn't be given/.test(l)).length, 1);
  fail = false;
  await rounds(2, 3_600);
  assert.deepEqual(given, [[7], [7]]);
});

test("a signature nobody asked for, and the signer away just then: what the security engine says meanwhile doesn't take its place", async () => {
  const kept = new Map<string, string>([["seen", "0"]]), locks: string[] = [];
  let down = false;
  const w = watchSigner({
    client: {
      status: async () => ({ seq: 1, lock: null }) as never, lock: async (why) => { if (down) throw new Error("down"); locks.push(why); },
      signed: async (after) => (after >= 1 ? [] : ((down = true), [{ seq: 1, agent: "0x1", nonce: "0x2", kind: "pay", to: "0x3", amount: 50_000, at: 1 }]) as never),
    },
    remote: { asked: () => false, forget() {} }, log: () => {}, knows: () => () => false,
    kv: { get: (_, k) => kept.get(k), set: (_, k, v) => void kept.set(k, v), delete: (_, k) => void kept.delete(k) },
  });
  await w.tick();
  w.lock(`${ENGINE}a wallet was robbed`);
  w.leave();
  down = false;
  await w.tick();
  assert.equal(locks.length, 1);
  assert.match(locks[0]!, /somebody else has the server's key/);
});
