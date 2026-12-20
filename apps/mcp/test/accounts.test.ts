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
import { AesGcmVault, KeyVaultError } from "../src/keys.ts";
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

test("SIWE: outstanding nonces are capped (public endpoint); expired ones free up room", () => {
  const db = openMcpDatabase(":memory:");
  let now = 1_800_000_000;
  const siwe = new SiweService({
    kv: db.storesFor("_global").kv, verify: async () => true, publicUrl: "https://mcp.allotr.test", chainId: 84532,
    now: () => now, nonceTtlSeconds: 900, maxNonces: 3,
  });
  siwe.nonce();
  siwe.nonce();
  siwe.nonce();
  assert.throws(() => siwe.nonce(), (e: unknown) => e instanceof SiweError && e.status === 429);
  now += 901; // all expired: the next call purges them
  siwe.nonce();
  assert.equal(db.storesFor("_global").kv.keys("siwe-nonce").length, 1);
});

test("deleteAccount: identity, keys, sessions and settings go; payment records and strikes move to an anonymous id; other accounts untouched", async () => {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "gone", email: "gone@example.com" });
  db.accounts.create({ id: "stays", email: "stays@example.com" });
  db.accounts.linkWallet("gone", "0x00000000000000000000000000000000000000a1");
  const gone = db.storesFor("gone");
  gone.kv.set("settings", "account", "{}");
  gone.history.add({ kind: "payment", at: 1, amount: 1000n, tx: "0x01", url: "https://s.example/x" });
  db.storesFor("stays").history.add({ kind: "payment", at: 2, amount: 2000n, tx: "0x02" });
  const tomb = db.deleteAccount("gone");
  assert.match(tomb, /^deleted-[0-9a-f]{24}$/);
  assert.equal(db.accounts.get("gone"), undefined);
  assert.equal(db.accounts.findByEmail("gone@example.com"), undefined);
  assert.equal(db.accounts.findByWallet("0x00000000000000000000000000000000000000a1"), undefined); // the wallet can join another account
  assert.equal(db.storesFor("gone").kv.get("settings", "account"), undefined);
  assert.equal(db.storesFor("gone").history.list().length, 0);
  assert.equal(db.storesFor(tomb).history.list().length, 1); // kept, anonymous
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
