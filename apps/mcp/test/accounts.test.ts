// Foundation of the multi-user setup: key encryption, accounts and wallets, wallet signature (SIWE), schema upgrade.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { SIWE_STATEMENT } from "../src/terms.ts";
import { AesGcmVault, KeyVaultError, renewKeys } from "../src/keys.ts";
import { openMcpDatabase, AccountError } from "../src/sqlite.ts";
import { AccountService } from "../src/accounts.ts";
import { SiweService, SiweError } from "../src/siwe.ts";

const MASTER = "11".repeat(32);
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-acc-"));
  return { path: join(dir, "mcp.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

test("key vault: decrypts on the right account; not on another account, with modified data or a wrong master key", () => {
  const v = new AesGcmVault(MASTER);
  const key = generatePrivateKey();
  const blob = v.encrypt(key, "account-a");
  assert.match(blob, /^v1:/);
  assert.notEqual(v.encrypt(key, "account-a"), blob); // random IV
  assert.equal(v.decrypt(blob, "account-a"), key);
  assert.throws(() => v.decrypt(blob, "account-b"), KeyVaultError); // AAD: can't be copied to another account
  const raw = Buffer.from(blob.slice(3), "base64");
  raw[20] ^= 1;
  assert.throws(() => v.decrypt(`v1:${raw.toString("base64")}`, "account-a"), KeyVaultError);
  assert.throws(() => new AesGcmVault("22".repeat(32)).decrypt(blob, "account-a"), KeyVaultError);
  assert.throws(() => new AesGcmVault("kisa"), KeyVaultError);
});

test("accounts: the orchestrator key is stored encrypted; wallet linking rules; a wallet belongs to one account", () => {
  const d = tempDir();
  try {
    const db = openMcpDatabase(d.path);
    const svc = new AccountService(db.accounts, new AesGcmVault(MASTER));
    const a = svc.create({ email: "Ali@Example.com" });
    const orch = svc.ensureOrchestrator(a.id);
    assert.equal(svc.ensureOrchestrator(a.id), orch); // doesn't generate again
    assert.equal(svc.orchestratorSigner(a.id).address, orch);
    const stored = db.accounts.orchestrator(a.id)!;
    const plain = new AesGcmVault(MASTER).decrypt(stored.keyEnc, a.id);
    assert.equal(stored.keyEnc.includes(plain.slice(2)), false); // no plain key in the database
    assert.equal(Buffer.from(stored.keyEnc.slice(3), "base64").toString("hex").includes(plain.slice(2)), false);
    assert.equal(svc.signInWithEmail("ali@example.com").account.id, a.id); // email is case-insensitive

    const w1 = privateKeyToAccount(generatePrivateKey()).address;
    const w2 = privateKeyToAccount(generatePrivateKey()).address;
    const w3 = privateKeyToAccount(generatePrivateKey()).address;
    svc.linkWallet(a.id, w1); // first wallet without approval
    assert.throws(() => svc.linkWallet(a.id, w2), /requires the approval of one of the linked wallets/);
    assert.throws(() => svc.linkWallet(a.id, w2, w3), /approving wallet isn't linked to this account/);
    svc.linkWallet(a.id, w2, w1);
    assert.deepEqual(svc.wallets(a.id), [w1, w2]);
    svc.setWalletOrder(a.id, [w2, w1]);
    assert.deepEqual(svc.wallets(a.id), [w2, w1]);
    assert.throws(() => svc.setWalletOrder(a.id, [w2]), AccountError);

    const b = svc.signInWithWallet(w3); // unlinked wallet → new account without email
    assert.equal(b.created, true);
    assert.equal(b.account.email, undefined);
    assert.notEqual(svc.ensureOrchestrator(b.account.id), orch); // a separate orchestrator per account
    assert.equal(svc.signInWithWallet(w1).account.id, a.id); // linked wallet → that account
    assert.throws(() => svc.linkWallet(b.account.id, w1, w3), /linked to another account/);
    db.close();
  } finally {
    d.cleanup();
  }
});

test("SIWE: a valid signature returns the address; the nonce is single-use; wrong site / chain / time / signer is rejected", async () => {
  const d = tempDir();
  try {
    const db = openMcpDatabase(d.path);
    let now = 1_800_000_000;
    const siwe = new SiweService({
      kv: db.storesFor("_global").kv,
      verify: (address, message, signature) => verifyMessage({ address, message, signature }),
      publicUrl: "https://mcp.allotr.test",
      chainId: 84532,
      now: () => now,
    });
    const user = privateKeyToAccount(generatePrivateKey());
    const msg = (over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) =>
      createSiweMessage({ ...siwe.params(), address: user.address, nonce: siwe.nonce(), issuedAt: new Date(now * 1000), expirationTime: new Date((now + 900) * 1000), statement: SIWE_STATEMENT, ...over });

    const m1 = msg();
    const s1 = await user.signMessage({ message: m1 });
    assert.equal(await siwe.verify(m1, s1), user.address);
    await assert.rejects(siwe.verify(m1, s1), /nonce invalid/); // replay

    const wrongDomain = msg({ domain: "bad.example" });
    await assert.rejects(siwe.verify(wrongDomain, await user.signMessage({ message: wrongDomain })), SiweError);
    const wrongChain = msg({ chainId: 1 });
    await assert.rejects(siwe.verify(wrongChain, await user.signMessage({ message: wrongChain })), SiweError);
    const other = privateKeyToAccount(generatePrivateKey());
    const m2 = msg();
    await assert.rejects(siwe.verify(m2, await other.signMessage({ message: m2 })), /doesn't belong to the address in the message/);
    // Only the server's own text: the terms sentence and an expiry must be in what was signed
    for (const m of [msg({ statement: "Sign in to Allotr" }), msg({ statement: undefined }), msg({ expirationTime: undefined })])
      await assert.rejects(siwe.verify(m, await user.signMessage({ message: m })), (e: SiweError) => e instanceof SiweError && e.code === "siwe_invalid");
    const m3 = msg();
    const s3 = await user.signMessage({ message: m3 });
    now += 901; // the nonce expired (15 min)
    await assert.rejects(siwe.verify(m3, s3), /expired/);
    db.close();
  } finally {
    d.cleanup();
  }
});

test("schema: opening a v1 database upgrades it to the current version, old data stays", () => {
  const d = tempDir();
  try {
    const raw = new DatabaseSync(d.path);
    raw.exec(`CREATE TABLE kv (account TEXT NOT NULL, ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account, ns, key));
              INSERT INTO kv VALUES ('local', 'credit', 'spend:4', '777'); PRAGMA user_version = 1;`);
    raw.close();
    const db = openMcpDatabase(d.path);
    assert.equal(db.storesFor("local").kv.get("credit", "spend:4"), "777");
    assert.equal(db.accounts.all().length, 0); // the new tables exist
    db.close();
    const check = new DatabaseSync(d.path);
    assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 7);
    const cols = (check.prepare("PRAGMA table_info(history)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("fee")); // v4: top-up fee column
    check.close();
    // The fee is written to history and read back; a fee-free record has no field.
    const again = openMcpDatabase(d.path);
    const h = again.storesFor("local").history;
    h.add({ kind: "topup", at: 1, amount: 200_000n, fee: 3_500n });
    h.add({ kind: "payment", at: 2, amount: 1_000n });
    const [pay, top] = h.list();
    assert.equal(top.fee, 3_500n);
    assert.equal("fee" in pay, false);
    again.close();
  } finally {
    d.cleanup();
  }
});

test("contract migration: rejected if there's credit or an unreconciled check; otherwise the grant index is cleared, accounts stay", () => {
  const db = openMcpDatabase(":memory:");
  const OLD = "0x00000000000000000000000000000000000000aa";
  const NEW = "0x00000000000000000000000000000000000000BB";
  db.storesFor("_global").kv.set("meta", "spend-controller", OLD);
  const acc = db.accounts.create({ id: "acc-1", email: "a@example.com" });
  db.grants.upsert([{ id: 1, owner: "0x01", agent: "0x02", parent: 0, expiry: 2_000_000_000, revoked: false }], 1);
  const kv = db.storesFor(acc.id).kv;

  kv.set("credit-lots", "lots", JSON.stringify([{ grant: "spend:1", owner: "0x01", amount: "190000" }]));
  assert.throws(() => db.rebindSpendController(NEW), /unrefunded credit 190000/);
  kv.set("credit-lots", "lots", "[]");
  db.storesFor(acc.id).pending.set("e1", { agent: "x", taskId: 1, amount: 1000n });
  assert.throws(() => db.rebindSpendController(NEW), /1 unreconciled checks/);
  db.storesFor(acc.id).pending.delete("e1");

  assert.deepEqual(db.rebindSpendController(NEW), { from: OLD });
  assert.equal(db.storesFor("_global").kv.get("meta", "spend-controller"), NEW.toLowerCase());
  assert.equal(db.grants.cursor(), 0);
  assert.equal(db.grants.byAgent("0x02").length, 0);
  assert.ok(db.accounts.get(acc.id)); // the account remains
  db.close();
});

test("SIWE: issuing a nonce stores nothing (public endpoint); only this server's nonces count, once, also after a restart", async () => {
  const kv = openMcpDatabase(":memory:").storesFor("_global").kv;
  let now = 1_800_000_000;
  let verified = 0;
  const service = (over: { kv?: typeof kv } = {}) =>
    new SiweService({ kv: over.kv ?? kv, verify: async () => (await new Promise((r) => setImmediate(r)), verified++, true), publicUrl: "https://mcp.allotr.test", chainId: 84532, now: () => now });
  const siwe = service();
  for (let i = 0; i < 25_000; i++) siwe.nonce(); // however many are asked for, the next person gets one
  assert.deepEqual([kv.keys("siwe-nonce").length, kv.keys("siwe-used").length], [0, 0]);
  const user = privateKeyToAccount(generatePrivateKey());
  const msg = (nonce: string) => createSiweMessage({ ...siwe.params(), address: user.address, nonce, issuedAt: new Date(now * 1000), expirationTime: new Date((now + 900) * 1000), statement: SIWE_STATEMENT });
  const nonce = siwe.nonce();
  const used = (e: unknown) => e instanceof SiweError && e.code === "siwe_nonce";
  // Not from this server: another one's, a later expiry, a changed character, other text
  const foreign = service({ kv: openMcpDatabase(":memory:").storesFor("_global").kv }).nonce();
  for (const n of [foreign, `ffffffff${nonce.slice(8)}`, nonce.slice(0, -1) + (nonce.endsWith("0") ? "1" : "0"), "a1b2c3d4e5f6g7h8i9"])
    await assert.rejects(siwe.verify(msg(n), "0x01"), used);
  assert.equal(verified, 0);
  // The same message sent twice at once: one sign-in
  const twice = await Promise.allSettled([siwe.verify(msg(nonce), "0x01"), siwe.verify(msg(nonce), "0x01")]);
  assert.deepEqual(twice.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const open = siwe.nonce();
  const failed = siwe.nonce();
  await assert.rejects(siwe.verify(msg(failed).replace(siwe.params().uri, "https://bad.example"), "0x01"), SiweError);
  await assert.rejects(siwe.verify(msg(failed), "0x01"), used); // one try per message, right or wrong
  await assert.rejects(service().verify(msg(nonce), "0x01"), used); // still used after a restart
  assert.equal(await service().verify(msg(open), "0x01"), user.address); // and one being signed meanwhile still works
  now += 901;
  await siwe.verify(msg(siwe.nonce()), "0x01"); // the expired ones are cleaned up
  assert.equal(kv.keys("siwe-used").length, 1);
});

test("deleteAccount: identity, keys, sessions and settings go; payment records and strikes move to an anonymous id; other accounts untouched", async () => {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "gone", email: "gone@example.com" });
  db.accounts.create({ id: "stays", email: "stays@example.com" });
  db.accounts.linkWallet("gone", "0x00000000000000000000000000000000000000a1");
  const gone = db.storesFor("gone");
  gone.kv.set("settings", "account", "{}");
  gone.history.add({ kind: "payment", at: 86_400 * 3 + 777, amount: 1000n, taskId: 4, agent: "jane", payTo: "0xSELLER", source: "spend:7", tx: "0x01", url: "https://s.example/x/jane" });
  await gone.blocklist.save([{ kind: "host", value: "s.example", strikes: [{ at: 5, reason: "r", evidence: { nonce: "0xabc", url: "https://s.example/x/jane", amount: "9" } }], countFrom: 0, banCount: 0, bannedUntil: null }]);
  db.accounts.setOrchestrator("gone", "0x00000000000000000000000000000000000000b1", "v1:x");
  db.accounts.setOrchestrator("stays", "0x00000000000000000000000000000000000000b2", "v1:x");
  db.grants.upsert([
    { id: 7, owner: "0x00000000000000000000000000000000000000a1", agent: "0x00000000000000000000000000000000000000b1", parent: 0, expiry: 9, revoked: false },
    { id: 8, owner: "0x00000000000000000000000000000000000000a2", agent: "0x00000000000000000000000000000000000000b2", parent: 0, expiry: 9, revoked: false },
  ], 8);
  db.storesFor("stays").history.add({ kind: "payment", at: 2, amount: 2000n, tx: "0x02" });
  const tomb = db.deleteAccount("gone");
  assert.match(tomb, /^deleted-[0-9a-f]{24}$/);
  assert.equal(db.accounts.get("gone"), undefined);
  assert.equal(db.accounts.findByEmail("gone@example.com"), undefined);
  assert.equal(db.accounts.findByWallet("0x00000000000000000000000000000000000000a1"), undefined); // the wallet can join another account
  assert.equal(db.storesFor("gone").kv.get("settings", "account"), undefined);
  assert.equal(db.storesFor("gone").history.list().length, 0);
  // Kept, and nothing in it leads back through the public chain
  assert.deepEqual(db.storesFor(tomb).history.list().map(({ id: _, ...r }) => r), [{ kind: "payment", at: 86_400 * 3, amount: 1000n, url: "https://s.example" }]);
  assert.deepEqual((await db.storesFor(tomb).blocklist.load())[0]!.strikes, [{ at: 5, reason: "r", evidence: { nonce: "", url: "https://s.example", amount: "9" } }]);
  assert.deepEqual([db.grants.byAgent("0x00000000000000000000000000000000000000b1").length, db.grants.byAgent("0x00000000000000000000000000000000000000b2").length, db.grants.cursor()], [0, 1, 8]);
  assert.equal(db.storesFor("stays").history.list().length, 1);
  assert.ok(db.accounts.get("stays"));
  assert.throws(() => db.deleteAccount("gone"), /no such account/);
  db.close();
});

test("deleteAccount: the account's endpoints leave the facilitator's public catalog (same database file)", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DiscoveryStore } = await import("@allotrxyz/facilitator-app/discovery");
  const dir = mkdtempSync(join(tmpdir(), "allotr-del-"));
  try {
    const path = join(dir, "mcp.db");
    const db = openMcpDatabase(path);
    const index = new DiscoveryStore(path);
    for (const id of ["gone", "stays"]) {
      db.accounts.create({ id, email: `${id}@example.com` });
      const r = index.seen({ account: id, resource: `https://${id}.example/x`, origin: `https://${id}.example`, probeUrl: `https://${id}.example/x`, method: "GET" });
      if (r !== "taken") index.addCall(r.id, "0x9999999999999999999999999999999999999999");
    }
    index.setAccountHidden("gone", true);
    db.deleteAccount("gone");
    assert.equal(index.listForAccount("gone").length, 0);
    assert.equal(index.accountHidden("gone"), false);
    assert.equal(index.listForAccount("stays").length, 1);
    index.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paid addresses are kept without what was asked (the part after \"?\"): in new records and, once, in those of earlier versions", async () => {
  const d = tempDir();
  const asked = "https://api.example/people?name=Jane%20Doe&key=s3cret", kept = "https://api.example/people";
  try {
    let db = openMcpDatabase(d.path);
    let st = db.storesFor("a");
    const request = { id: 1, agent: "#1/r", url: asked, amount: 5n, reason: "why", createdAt: 1 };
    st.approvals.save({ ...request, status: "approved" });
    assert.equal(st.approvals.load()[0]!.url, asked); // the same call must still match
    st.approvals.save({ ...request, status: "used" });
    await st.ledger.save([{ id: "p:1", payer: `0x${"1".repeat(40)}`, nonce: `0x${"2".repeat(64)}`, network: "n", asset: `0x${"3".repeat(40)}`, payTo: `0x${"4".repeat(40)}`, amount: "5", url: asked, status: "reserved", createdAt: 1, validBefore: 2 }]);
    assert.doesNotMatch(JSON.stringify([st.approvals.load(), await st.ledger.load()], (_, v) => (typeof v === "bigint" ? String(v) : v)), /s3cret/);
    db.close();

    // As an earlier version left it
    const raw = new DatabaseSync(d.path);
    raw.exec("DELETE FROM kv WHERE key = 'inputs-dropped'");
    raw.prepare("INSERT INTO history (account, kind, at, amount, url) VALUES ('a', 'payment', 1, '5', ?), ('a', 'payment', 2, '5', ?)").run(asked, kept);
    raw.prepare("INSERT INTO blocklist (account, kind, value, data) VALUES ('a', 'host', 'api.example', ?)").run(JSON.stringify({ kind: "host", value: "api.example", strikes: [{ at: 1, reason: "why?", evidence: { nonce: "0x1", url: asked, amount: "5" } }], countFrom: 0, banCount: 0, bannedUntil: null }));
    raw.prepare("INSERT INTO kv (account, ns, key, value) VALUES ('a', 'anomaly', 'state', ?)").run(JSON.stringify({ paused: [], crossed: [], alerts: [{ agent: "r", kind: "unpaid", severity: "pause", message: `3 payments (last: ${asked})`, at: 1 }] }));
    raw.close();
    db = openMcpDatabase(d.path);
    st = db.storesFor("a");
    assert.deepEqual(st.history.list().map((h) => h.url), [kept, kept]);
    const [b] = await st.blocklist.load();
    assert.equal(b!.strikes[0]!.evidence!.url, kept);
    assert.equal(b!.strikes[0]!.reason, "why?");
    assert.equal(st.anomalies.load()!.alerts[0]!.message, `3 payments (last: ${kept})`);
    db.close();
    const check = new DatabaseSync(d.path);
    assert.doesNotMatch(JSON.stringify(["history", "blocklist", "kv", "ledger", "approvals"].map((t) => check.prepare(`SELECT * FROM ${t}`).all())), /s3cret/);
    check.close();
  } finally {
    d.cleanup();
  }
});

test("a new master key: every agent keeps its wallet, the old key opens nothing any more, and an earlier version reads the result", () => {
  const db = openMcpDatabase(":memory:");
  const NEW = "22".repeat(32);
  const before = new AccountService(db.accounts, new AesGcmVault(MASTER));
  const ids = ["a", "b"].map((n) => before.create({ email: `${n}@example.com` }).id);
  const wallets = ids.map((id) => before.ensureOrchestrator(id));
  // The old one is left out by mistake: nothing is touched, and it is noticed
  assert.equal(renewKeys(db.agentKeys, new AesGcmVault(NEW)).unreadable.length, 2);
  const vault = new AesGcmVault(NEW, MASTER);
  const between = new AccountService(db.accounts, vault);
  assert.equal(between.orchestratorSigner(ids[0]!).address, wallets[0]); // both work while the change is under way
  assert.deepEqual(renewKeys(db.agentKeys, vault), { total: 2, renewed: 2, unreadable: [] });
  assert.deepEqual(renewKeys(db.agentKeys, vault), { total: 2, renewed: 0, unreadable: [] });
  const after = new AccountService(db.accounts, new AesGcmVault(NEW));
  assert.deepEqual(ids.map((id) => after.orchestratorSigner(id).address), wallets);
  assert.throws(() => before.orchestratorSigner(ids[0]!), KeyVaultError);
  assert.ok(db.agentKeys.all().every((k) => k.keyEnc.startsWith("v1:")));
  db.close();
});
