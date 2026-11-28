// Kredi kontrolü ve toplu çekim (F2). Sahte zincir: izinler, bakiyeler, allowance ve çekim işlemleri bellekte.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotr/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, createBilling, createCollector, createCredit, DEFAULT_FEE_POLICY, ethUsdSource,
  type CollectorChain, type FeeGrantChain, type GasReceipt,
} from "../src/billing/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const COLLECTOR = addr();
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

type FakeGrant = { owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number; available: bigint };

class FakeFeeChain implements FeeGrantChain, CollectorChain {
  readonly collector = COLLECTOR;
  readonly usdc = USDC;
  grants = new Map<bigint, FakeGrant>();
  balances = new Map<string, bigint>();
  allowances = new Map<string, bigint>();
  sent: { grantId: bigint; amount: bigint; hash: Hex }[] = [];
  sendError: Error | null = null;
  confirmResult: boolean | null | "auto" = "auto";
  reads = 0;

  async grant(id: bigint) {
    this.reads++;
    const g = this.grants.get(id);
    return g ? { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked, expiry: g.expiry } : null;
  }
  async available(id: bigint) {
    return this.grants.get(id)?.available ?? 0n;
  }
  async balance(owner: Address) {
    return this.balances.get(owner) ?? 0n;
  }
  async allowance(owner: Address) {
    return this.allowances.get(owner) ?? 0n;
  }
  async topUp(grantId: bigint, amount: bigint): Promise<Hex> {
    if (this.sendError) throw this.sendError;
    const g = this.grants.get(grantId)!;
    // Gerçek kontrat gibi: limit + bakiye + allowance düşer
    g.available -= amount;
    this.balances.set(g.owner, (this.balances.get(g.owner) ?? 0n) - amount);
    this.allowances.set(g.owner, (this.allowances.get(g.owner) ?? 0n) - amount);
    const hash = `0x${(this.sent.length + 1).toString(16).padStart(64, "0")}` as Hex;
    this.sent.push({ grantId, amount, hash });
    return hash;
  }
  async confirm(txHash: Hex, from: Address, amount: bigint) {
    if (this.confirmResult !== "auto") return this.confirmResult;
    const s = this.sent.find((x) => x.hash === txHash);
    return !!s && s.amount === amount && getAddress(this.grants.get(s.grantId)!.owner) === getAddress(from);
  }
  /** Sahibine geçerli bir ücret izni ekler. */
  addGrant(id: bigint, owner: Address, over: Partial<FakeGrant> = {}, funds = 10_000_000n) {
    this.grants.set(id, { owner, agent: COLLECTOR, token: USDC, revoked: false, expiry: NOW_S + 86_400 * 30, available: 5_000_000n, ...over });
    this.balances.set(owner, funds);
    this.allowances.set(owner, funds);
  }
}

function setup(over: { now?: () => number } = {}) {
  let t = NOW_MS;
  const nowMs = over.now ?? (() => t);
  const store = new BillingStore(":memory:", { now: () => Math.floor(nowMs() / 1000) });
  const chain = new FakeFeeChain();
  const credit = createCredit({ store, chain, fee: DEFAULT_FEE_POLICY, now: nowMs });
  const logs: string[] = [];
  const collector = createCollector({ store, credit, chain, now: nowMs, log: (m) => logs.push(m) });
  /** Hesaplanmış ücreti olan bir tahsilat satırı ekler. */
  let n = 0;
  const charge = (account: string, fee: bigint, gas: Partial<{ gasUsed: bigint; gasPrice: bigint; l1Fee: bigint; ethUsd: bigint }> = {}) => {
    const txHash = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
    store.insertCharge({ txHash, account, keyId: "k", payer: addr(), payTo: addr(), amount: "1000" });
    store.setChargeFee(txHash, { gasUsed: 85_000n, gasPrice: 6_000_000n, l1Fee: 0n, ethUsd: 170_000_000_000n, priceSource: "fixed", fee, ...gas });
    return txHash;
  };
  return { store, chain, credit, collector, logs, charge, advance: (ms: number) => (t += ms) };
}

// ── Kredi ────────────────────────────────────────────────────────────────

test("kredi: ücret izni yoksa tahsilat yok", async () => {
  const { credit } = setup();
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /ücret izni yok/);
});

test("kredi: kapasite = min(izinlerin kalanı, bakiye, allowance); sahip başına paylaştırılır", async () => {
  const { store, chain, credit } = setup();
  const a = addr();
  const b = addr();
  chain.addGrant(1n, a, { available: 300_000n }, 1_000_000n);
  chain.addGrant(2n, a, { available: 900_000n }, 1_000_000n); // aynı sahip: bakiyeyi paylaşır
  chain.addGrant(3n, b, { available: 1_000_000n }, 1_000_000n);
  chain.allowances.set(b, 50_000n); // allowance düşük
  for (const [id, o] of [[1n, a], [2n, a], [3n, b]] as const) store.addFeeGrant("acc", id, o);
  const caps = await credit.capacities("acc");
  assert.deepEqual(caps.map((c) => [c.grant.grantId, c.cap]), [[1n, 300_000n], [2n, 700_000n], [3n, 50_000n]]);
});

test("kredi: geçersiz izinler (iptal, süresi dolmuş, agent/token/sahip uyuşmuyor, yok) 0 sayılır", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { revoked: true });
  chain.addGrant(2n, o, { expiry: NOW_S - 1 });
  chain.addGrant(3n, o, { agent: addr() });
  chain.addGrant(4n, o, { token: addr() });
  chain.addGrant(5n, addr()); // sahibi kayıttakinden farklı
  for (const id of [1n, 2n, 3n, 4n, 5n, 6n]) store.addFeeGrant("acc", id, o);
  assert.ok((await credit.capacities("acc")).every((c) => c.cap === 0n));
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /yeterli kalan yok/);
});

test("kredi: bir izin tek hesaba bağlanır (başkasının iznini kendi borcuna yazdıramaz)", () => {
  const { store } = setup();
  const o = addr();
  assert.equal(store.addFeeGrant("acc1", 7n, o), true);
  assert.equal(store.addFeeGrant("acc1", 7n, o), true); // aynı hesap tekrar: sorun yok
  assert.equal(store.addFeeGrant("acc2", 7n, o), false);
  assert.equal(store.listFeeGrants("acc2").length, 0);
});

test("kredi: yeni hesapta borç tavanı 1.25 × eşik (0.125 USDC); tavana gelince 402 sebebi", async () => {
  const { store, chain, credit, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  assert.equal(credit.threshold(), 100_000n);
  assert.equal(credit.debtCap("acc"), 125_000n);
  assert.equal(credit.trusted("acc"), false);
  // Gözlenen en büyük ücret 0.001 → tek tahsilat tahmini max(1.5 × 0.001, 2 × 0.001) = 0.002
  for (let i = 0; i < 123; i++) charge("acc", 1_000n); // borç 0.123
  assert.equal((await credit.reserve("acc")).ok, true); // 0.123 + 0.002 = 0.125 ≤ tavan
  charge("acc", 1_000n); // borç 0.124
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false); // 0.124 + 0.002 > 0.125
  assert.match(!r.ok ? r.reason : "", /borç tavanı/);
});

test("kredi: eşik gas'a bağlı (50 × çekim maliyeti); güvenilir hesapta tavan max(1, 3 × eşik)", async () => {
  const { store, chain, credit, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  // gas 10 kat pahalı: 85k × 0.06 gwei × 1700 $ ≈ 0.00867 $ → eşik ≈ 0.43
  charge("acc", 10_000n, { gasPrice: 60_000_000n });
  assert.equal(credit.threshold(), 433_500n);
  assert.equal(credit.debtCap("acc"), 541_875n); // yeni hesap: 1.25 × eşik

  // Güven: 1 USDC çekilmiş + 7 gün + son çekim başarılı
  const id = store.createCollection("acc", 1n, store.collectableCharges("acc").map((c) => c.txHash))!.id;
  store.markCollectionSent(id, `0x${"cd".repeat(32)}`);
  store.markCollectionSuccess(id);
  assert.equal(credit.trusted("acc"), false); // 0.01 çekildi, 1 değil
  for (let i = 0; i < 100; i++) charge("acc", 10_000n, { gasPrice: 60_000_000n });
  const id2 = store.createCollection("acc", 1n, store.collectableCharges("acc").map((c) => c.txHash))!.id;
  store.markCollectionSuccess(id2);
  assert.equal(credit.trusted("acc"), false); // 7 gün dolmadı
  advance(7 * 86_400_000);
  assert.equal(credit.trusted("acc"), true);
  // 7 gün sonra son 24 saatte ölçüm yok → eşik tabana (0.10) döner → tavan max(1, 0.30) = 1 USDC
  assert.equal(credit.debtCap("acc"), 1_000_000n);
  charge("acc", 10_000n, { gasPrice: 60_000_000n }); // gas hâlâ pahalı → eşik 0.43 → tavan 3 × eşik
  assert.equal(credit.debtCap("acc"), 1_300_500n);
});

test("kredi: eşzamanlı tahsilatlar ayrılan yerle tavanı birlikte aşamaz; release yeri geri verir", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { available: 9_000n }); // izin kalanı 0.009 → en fazla 4 × 0.002
  store.addFeeGrant("acc", 1n, o);
  const rs = await Promise.all(Array.from({ length: 6 }, () => credit.reserve("acc")));
  assert.equal(rs.filter((r) => r.ok).length, 4);
  for (const r of rs) if (r.ok) r.release();
  assert.equal((await credit.reserve("acc")).ok, true);
});

test("kredi: zincir okuması önbelleklenir; invalidate ile tazelenir", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  await credit.capacities("acc");
  await credit.capacities("acc");
  assert.equal(chain.reads, 1);
  credit.invalidate("acc");
  await credit.capacities("acc");
  assert.equal(chain.reads, 2);
});

// ── Toplu çekim ──────────────────────────────────────────────────────────

test("çekim: eşik altında beklenir, eşik geçince ya da 24 saat dolunca çekilir", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 50; i++) charge("acc", 1_000n); // 0.05 < 0.10
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 });
  advance(86_400_000);
  assert.deepEqual(await collector.run(), { collected: 50_000n, collections: 1 });
  assert.equal(chain.balances.get(o), 10_000_000n - 50_000n);
  assert.deepEqual(store.debt("acc"), { computed: 0n, uncomputed: 0 });
  assert.equal(store.listCollections("acc")[0]?.status, "success");

  for (let i = 0; i < 100; i++) charge("acc", 1_000n); // 0.10 = eşik
  assert.deepEqual(await collector.run(), { collected: 100_000n, collections: 1 });
  assert.equal(chain.sent.length, 2);
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 }); // iki kez çekmez
});

test("çekim: izin kapasitesine göre birden çok izne bölünür; sığmayan sonraki tura kalır", async () => {
  const { store, chain, collector, charge, logs } = setup();
  const o = addr();
  chain.addGrant(1n, o, { available: 40_000n });
  chain.addGrant(2n, o, { available: 50_000n });
  store.addFeeGrant("acc", 1n, o);
  store.addFeeGrant("acc", 2n, o);
  for (let i = 0; i < 10; i++) charge("acc", 10_000n); // 0.10
  const r = await collector.run();
  assert.deepEqual(r, { collected: 90_000n, collections: 2 });
  assert.deepEqual(chain.sent.map((s) => [s.grantId, s.amount]), [[1n, 40_000n], [2n, 50_000n]]);
  assert.equal(store.debt("acc").computed, 10_000n);
  assert.match(logs.join("\n"), /sığmadı/);
});

test("çekim: gönderilemezse ya da zincirde başarısızsa ücretler serbest kalır ve sonra yeniden çekilir", async () => {
  const { store, chain, collector, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);

  chain.sendError = new Error("insufficient funds for gas");
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 });
  assert.equal(store.listCollections("acc")[0]?.status, "failed");
  assert.equal(store.collectableCharges("acc").length, 100);

  chain.sendError = null;
  chain.confirmResult = false; // işlem gitti ama zincirde başarısız
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "failed");
  assert.equal(store.collectableCharges("acc").length, 100);

  chain.confirmResult = "auto";
  assert.deepEqual(await collector.run(), { collected: 100_000n, collections: 1 });
});

test("çekim: makbuz gecikirse sonraki turda uzlaşır; hash'siz yarım kayıt 'unknown' olur ve tekrar çekilmez", async () => {
  const { store, chain, collector, charge, advance, logs } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);

  chain.confirmResult = null; // makbuz yok
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "sent");
  assert.equal(store.debt("acc").computed, 100_000n); // para gelene kadar borç
  chain.confirmResult = "auto";
  await collector.run(); // açık çekim uzlaşır
  assert.equal(store.listCollections("acc")[0]?.status, "success");

  // Süreç gönderim sırasında çöktü: kayıt açılmış, hash yok
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  const c = store.createCollection("acc", 1n, store.collectableCharges("acc").map((x) => x.txHash))!;
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "pending"); // henüz taze
  advance(121_000);
  await collector.run();
  const after = store.listCollections("acc").find((x) => x.id === c.id)!;
  assert.equal(after.status, "unknown");
  assert.equal(store.collectableCharges("acc").length, 0); // ücretler bağlı kalır: iki kez çekmektense eksik
  assert.equal(chain.sent.length, 1);
  assert.match(logs.join("\n"), /elle kontrol/);
});

test("çekim: makbuzu 1 saat gelmeyen gönderim 'unknown' olur, hesap yeni çekimlere açılır", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  chain.confirmResult = null;
  await collector.run();
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  await collector.run(); // açık çekim varken yeni çekim yok
  assert.equal(chain.sent.length, 1);
  advance(3_601_000);
  await collector.run();
  assert.equal(store.listCollections("acc").at(-1)?.status, "unknown");
  chain.confirmResult = "auto";
  await collector.run();
  assert.equal(chain.sent.length, 2); // ikinci 100 ücret çekildi
  assert.equal(chain.sent[1]!.amount, 100_000n);
});

// ── /settle ile ──────────────────────────────────────────────────────────

test("anahtarlı mod + kredi: ücret izni yoksa 402 ve işlem gönderilmez; izin verilince tahsilat geçer", async () => {
  const fc = new FakeChain();
  const writer = new FakeWriter(fc);
  const facilitator = createFacilitator({ chain: fc, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const chain = new FakeFeeChain();
  const credit = createCredit({ store, chain, fee: DEFAULT_FEE_POLICY, policy: { ...(await import("../src/billing/index.ts")).DEFAULT_CREDIT_POLICY, cacheMs: 0 } });
  const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
  const billing = createBilling({ store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }) });
  const app = createApp(facilitator, { billing });
  const { secret } = store.createKey("acc", "t");
  const f = fixture();
  store.addPayTo("acc", f.payTo);
  const req = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });

  const no = await app.request("/settle", req(await f.request()));
  assert.equal(no.status, 402);
  assert.equal(((await no.json()) as { error: string }).error, "fee_credit_insufficient");
  assert.equal(writer.sent.length, 0);

  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  const yes = await app.request("/settle", req(await f.request()));
  assert.equal(yes.status, 200);
  assert.equal(((await yes.json()) as { success: boolean }).success, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.debt("acc").computed, 1097n);
});
