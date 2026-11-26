// Politika seçimi ve bütçe defteri (ağsız birim testleri).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaymentRequirements } from "@allotr/shared";
import { selectRequirement, usdc, BASE_SEPOLIA_USDC, Ledger, BudgetExceededError, type Policy } from "../src/index.ts";
import { JsonFileLedgerStore } from "../src/node.ts";

const PAY_TO = "0x152E00302964c464f09840c3558284343a17781D";
const req = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "exact", network: "eip155:84532", amount: "10000", asset: BASE_SEPOLIA_USDC.asset, payTo: PAY_TO,
  maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" }, ...over,
});
const policy = (over: Partial<Policy> = {}): Policy => ({ assets: [BASE_SEPOLIA_USDC], ...over });
const URL_ = "http://localhost:4021/api/x";

test("politika: uygun ilk seçeneği seçer, uymayanları gerekçesiyle atlar", () => {
  const sel = selectRequirement([req({ network: "eip155:1" }), req({ amount: "5000" })], URL_, policy());
  assert.ok(sel.ok);
  assert.equal(sel.ok && sel.requirement.amount, "5000");
});

test("politika: izinli olmayan token reddedilir", () => {
  const sel = selectRequirement([req({ asset: "0x0000000000000000000000000000000000000001" })], URL_, policy());
  assert.equal(sel.ok, false);
  assert.match(!sel.ok ? sel.rejections[0].reason : "", /izinli olmayan/);
});

test("politika: istek başına sınır, host ve alıcı izin listeleri", () => {
  assert.equal(selectRequirement([req({ amount: "60000" })], URL_, policy({ maxPerRequest: usdc("0.05") })).ok, false);
  assert.equal(selectRequirement([req()], "http://kotu.example/api", policy({ allowedHosts: ["localhost"] })).ok, false);
  assert.equal(selectRequirement([req()], URL_, policy({ allowedPayTo: ["0x0000000000000000000000000000000000000002"] })).ok, false);
  assert.equal(selectRequirement([req()], URL_, policy({ maxPerRequest: usdc("0.05"), allowedHosts: ["localhost"], allowedPayTo: [PAY_TO] })).ok, true);
});

test("politika: sıfır tutar ve EIP-712 domain'i olmayan şart reddedilir", () => {
  assert.equal(selectRequirement([req({ amount: "0" })], URL_, policy()).ok, false);
  assert.equal(selectRequirement([req({ extra: {} })], URL_, policy()).ok, false);
});

const entry = (n: number, amount: string, validBefore = 1000) => ({
  id: `p:${n}`, payer: PAY_TO, nonce: `0x${n.toString(16).padStart(64, "0")}`, network: "eip155:84532",
  asset: BASE_SEPOLIA_USDC.asset, payTo: PAY_TO, amount, url: URL_, validBefore,
}) as const;

test("defter: ayrılan tutar limite sayılır; limit aşılırsa BudgetExceededError", async () => {
  const ledger = new Ledger({ budget: { limit: 15_000n, window: "total" }, now: () => 100 });
  await ledger.reserve(entry(1, "10000"));
  await assert.rejects(ledger.reserve(entry(2, "10000")), BudgetExceededError);
  assert.equal(await ledger.remaining(), 5_000n);
});

test("defter: aynı anda gelen ayırmalar birlikte limiti aşamaz", async () => {
  const ledger = new Ledger({ budget: { limit: 10_000n, window: "total" }, now: () => 100 });
  const results = await Promise.allSettled([ledger.reserve(entry(1, "10000")), ledger.reserve(entry(2, "10000"))]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("defter: reconcile süresi dolmamış çeke dokunmaz; dolmuşsa zincire göre release/spent", async () => {
  let clock = 100;
  const ledger = new Ledger({ budget: { limit: 20_000n, window: "total" }, now: () => clock });
  await ledger.reserve(entry(1, "10000", 200)); // kullanılmamış çıkacak
  await ledger.reserve(entry(2, "10000", 200)); // gizlice bozdurulmuş çıkacak
  const used = new Set([entry(2, "").nonce as string]);
  const checker = async (_a: string, _p: string, nonce: string) => used.has(nonce);

  let r = await ledger.reconcile(checker);
  assert.equal(r.stillPending.length, 2);
  assert.equal(await ledger.remaining(), 0n);

  clock = 201; // süre doldu
  r = await ledger.reconcile(checker);
  assert.deepEqual(r.released.map((e) => e.id), ["p:1"]);
  assert.deepEqual(r.spent.map((e) => e.id), ["p:2"]);
  assert.equal(await ledger.remaining(), 10_000n); // sadece kullanılmayan geri döndü
});

test("defter: 24 saatlik pencere eski harcamaları saymaz", async () => {
  let clock = 1_000_000;
  const ledger = new Ledger({ budget: { limit: 10_000n, window: "24h" }, now: () => clock });
  const e = await ledger.reserve(entry(1, "10000", clock + 60));
  await ledger.markSpent(e.id, "0xtx");
  await assert.rejects(ledger.reserve(entry(2, "1")), BudgetExceededError);
  clock += 24 * 3600 + 1;
  await ledger.reserve(entry(3, "10000", clock + 60));
});

test("JSON dosya deposu: defter yeniden açıldığında harcama hatırlanır (yeniden başlatarak limit atlatılamaz)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "allotr-ledger-"));
  const path = join(dir, "ledger.json");
  try {
    const a = new Ledger({ store: new JsonFileLedgerStore(path), budget: { limit: 10_000n, window: "total" }, now: () => 100 });
    await a.reserve(entry(1, "8000"));
    const b = new Ledger({ store: new JsonFileLedgerStore(path), budget: { limit: 10_000n, window: "total" }, now: () => 100 });
    await assert.rejects(b.reserve(entry(2, "5000")), BudgetExceededError);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
