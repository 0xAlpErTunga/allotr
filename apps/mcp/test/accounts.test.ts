// Çok kullanıcılı yapının temeli: anahtar şifreleme, hesaplar ve cüzdanlar, cüzdanla imza (SIWE), şema yükseltme.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { AesGcmVault, KeyVaultError } from "../src/keys.ts";
import { openMcpDatabase, AccountError } from "../src/sqlite.ts";
import { AccountService } from "../src/accounts.ts";
import { SiweService, SiweError } from "../src/siwe.ts";

const MASTER = "11".repeat(32);
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-acc-"));
  return { path: join(dir, "mcp.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

test("anahtar kasası: doğru hesapta çözülür; başka hesapta, değiştirilmiş veride ya da yanlış ana anahtarda çözülmez", () => {
  const v = new AesGcmVault(MASTER);
  const key = generatePrivateKey();
  const blob = v.encrypt(key, "hesap-a");
  assert.match(blob, /^v1:/);
  assert.notEqual(v.encrypt(key, "hesap-a"), blob); // rastgele IV
  assert.equal(v.decrypt(blob, "hesap-a"), key);
  assert.throws(() => v.decrypt(blob, "hesap-b"), KeyVaultError); // AAD: başka hesaba kopyalanamaz
  const raw = Buffer.from(blob.slice(3), "base64");
  raw[20] ^= 1;
  assert.throws(() => v.decrypt(`v1:${raw.toString("base64")}`, "hesap-a"), KeyVaultError);
  assert.throws(() => new AesGcmVault("22".repeat(32)).decrypt(blob, "hesap-a"), KeyVaultError);
  assert.throws(() => new AesGcmVault("kisa"), KeyVaultError);
});

test("hesaplar: orkestratör anahtarı şifreli saklanır; cüzdan bağlama kuralları; bir cüzdan tek hesaba", () => {
  const d = tempDir();
  try {
    const db = openMcpDatabase(d.path);
    const svc = new AccountService(db.accounts, new AesGcmVault(MASTER));
    const a = svc.create({ email: "Ali@Example.com" });
    const orch = svc.ensureOrchestrator(a.id);
    assert.equal(svc.ensureOrchestrator(a.id), orch); // tekrar üretmez
    assert.equal(svc.orchestratorSigner(a.id).address, orch);
    const stored = db.accounts.orchestrator(a.id)!;
    const plain = new AesGcmVault(MASTER).decrypt(stored.keyEnc, a.id);
    assert.equal(stored.keyEnc.includes(plain.slice(2)), false); // veritabanında düz anahtar yok
    assert.equal(Buffer.from(stored.keyEnc.slice(3), "base64").toString("hex").includes(plain.slice(2)), false);
    assert.equal(svc.signInWithEmail("ali@example.com").account.id, a.id); // e-posta büyük/küçük harf duyarsız

    const w1 = privateKeyToAccount(generatePrivateKey()).address;
    const w2 = privateKeyToAccount(generatePrivateKey()).address;
    const w3 = privateKeyToAccount(generatePrivateKey()).address;
    svc.linkWallet(a.id, w1); // ilk cüzdan onaysız
    assert.throws(() => svc.linkWallet(a.id, w2), /bağlı cüzdanlardan birinin onayı gerekli/);
    assert.throws(() => svc.linkWallet(a.id, w2, w3), /onaylayan cüzdan bu hesaba bağlı değil/);
    svc.linkWallet(a.id, w2, w1);
    assert.deepEqual(svc.wallets(a.id), [w1, w2]);
    svc.setWalletOrder(a.id, [w2, w1]);
    assert.deepEqual(svc.wallets(a.id), [w2, w1]);
    assert.throws(() => svc.setWalletOrder(a.id, [w2]), AccountError);

    const b = svc.signInWithWallet(w3); // bağlı olmayan cüzdan → e-postasız yeni hesap
    assert.equal(b.created, true);
    assert.equal(b.account.email, undefined);
    assert.notEqual(svc.ensureOrchestrator(b.account.id), orch); // hesap başına ayrı orkestratör
    assert.equal(svc.signInWithWallet(w1).account.id, a.id); // bağlı cüzdan → o hesap
    assert.throws(() => svc.linkWallet(b.account.id, w1, w3), /başka bir hesaba bağlı/);
    db.close();
  } finally {
    d.cleanup();
  }
});

test("SIWE: geçerli imza adresi döndürür; nonce tek kullanımlık; yanlış site / zincir / süre / imzalayan reddedilir", async () => {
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
      createSiweMessage({ ...siwe.params(), address: user.address, nonce: siwe.nonce(), issuedAt: new Date(now * 1000), statement: "Allotr'a giriş", ...over });

    const m1 = msg();
    const s1 = await user.signMessage({ message: m1 });
    assert.equal(await siwe.verify(m1, s1), user.address);
    await assert.rejects(siwe.verify(m1, s1), /nonce geçersiz/); // tekrar oynatma

    const wrongDomain = msg({ domain: "kotu.example" });
    await assert.rejects(siwe.verify(wrongDomain, await user.signMessage({ message: wrongDomain })), SiweError);
    const wrongChain = msg({ chainId: 1 });
    await assert.rejects(siwe.verify(wrongChain, await user.signMessage({ message: wrongChain })), SiweError);
    const other = privateKeyToAccount(generatePrivateKey());
    const m2 = msg();
    await assert.rejects(siwe.verify(m2, await other.signMessage({ message: m2 })), /imza mesajdaki adrese ait değil/);
    const m3 = msg();
    const s3 = await user.signMessage({ message: m3 });
    now += 301; // nonce süresi doldu
    await assert.rejects(siwe.verify(m3, s3), /süresi dolmuş/);
    db.close();
  } finally {
    d.cleanup();
  }
});

test("şema: v1 veritabanı açılınca güncel sürüme yükselir, eski veriler kalır", () => {
  const d = tempDir();
  try {
    const raw = new DatabaseSync(d.path);
    raw.exec(`CREATE TABLE kv (account TEXT NOT NULL, ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account, ns, key));
              INSERT INTO kv VALUES ('local', 'credit', 'spend:4', '777'); PRAGMA user_version = 1;`);
    raw.close();
    const db = openMcpDatabase(d.path);
    assert.equal(db.storesFor("local").kv.get("credit", "spend:4"), "777");
    assert.equal(db.accounts.all().length, 0); // yeni tablolar var
    db.close();
    const check = new DatabaseSync(d.path);
    assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4);
    const cols = (check.prepare("PRAGMA table_info(history)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("fee")); // v4: doldurma ücreti sütunu
    check.close();
    // Ücret geçmişe yazılır ve geri okunur; ücretsiz kayıtta alan yok.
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

test("kontrat taşıma: kredi ya da uzlaşmamış çek varsa reddedilir; yoksa izin dizini temizlenir, hesaplar kalır", () => {
  const db = openMcpDatabase(":memory:");
  const OLD = "0x00000000000000000000000000000000000000aa";
  const NEW = "0x00000000000000000000000000000000000000BB";
  db.storesFor("_global").kv.set("meta", "spend-controller", OLD);
  const acc = db.accounts.create({ id: "acc-1", email: "a@example.com" });
  db.grants.upsert([{ id: 1, owner: "0x01", agent: "0x02", parent: 0, expiry: 2_000_000_000, revoked: false }], 1);
  const kv = db.storesFor(acc.id).kv;

  kv.set("credit-lots", "lots", JSON.stringify([{ grant: "spend:1", owner: "0x01", amount: "190000" }]));
  assert.throws(() => db.rebindSpendController(NEW), /iade edilmemiş kredi 190000/);
  kv.set("credit-lots", "lots", "[]");
  db.storesFor(acc.id).pending.set("e1", { agent: "x", taskId: 1, amount: 1000n });
  assert.throws(() => db.rebindSpendController(NEW), /1 uzlaşmamış çek/);
  db.storesFor(acc.id).pending.delete("e1");

  assert.deepEqual(db.rebindSpendController(NEW), { from: OLD });
  assert.equal(db.storesFor("_global").kv.get("meta", "spend-controller"), NEW.toLowerCase());
  assert.equal(db.grants.cursor(), 0);
  assert.equal(db.grants.byAgent("0x02").length, 0);
  assert.ok(db.accounts.get(acc.id)); // hesap duruyor
  db.close();
});
