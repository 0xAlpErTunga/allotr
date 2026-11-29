// Barındırılan facilitator'ın ücret katmanı: ücret hesabı, fiyat kaynağı, defter ve anahtarlı /settle.
// Zincire gitmez: sahte zincir + gerçek imzalar; makbuz ve fiyat okuyucuları sahte.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { createFacilitator, MemorySettlementStore } from "@allotr/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, createBilling, ethUsdSource, formatUsd, gasCostMicroUsdc, gasCostWei, parseUsd, settlementFee,
  type GasReceipt,
} from "../src/billing/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

// Base Sepolia'da gerçek bir tahsilatın makbuzu (2026-11-27): 85 684 gas × 0.006 gwei + L1 veri ücreti.
const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
const ETH_USD = 166_810_000_000n; // 1668.10 $ (Chainlink biçimi, 8 ondalık)

// ── Ücret hesabı ─────────────────────────────────────────────────────────

test("ücret: gerçek makbuzla maliyet × 1.25, yukarı yuvarlanır", () => {
  const cost = gasCostWei(REAL);
  assert.equal(cost, 525_686_101_205n);
  assert.equal(gasCostMicroUsdc(cost, ETH_USD), 877n); // ≈ 0.000877 $
  assert.equal(settlementFee(cost, ETH_USD), 1097n); // ≈ 0.001097 USDC (en az ücretin üstünde)
});

test("ücret: ucuz gas'ta en az 0.001 USDC, pahalı gas'ta orantılı artar", () => {
  assert.equal(settlementFee(gasCostWei({ ...REAL, effectiveGasPrice: 1_000_000n, l1Fee: 0n }), ETH_USD), 1000n);
  // gas fiyatı 10 kat: maliyet ~0.00858 $ → ücret ~0.0107
  const fee = settlementFee(gasCostWei({ ...REAL, effectiveGasPrice: 60_000_000n }), ETH_USD);
  assert.equal(fee, 10_744n);
  // özel tarife
  assert.equal(settlementFee(0n, ETH_USD, { multiplierBps: 10_000, min: 5n }), 5n);
  assert.throws(() => settlementFee(1n, 0n), /geçersiz/);
});

test("fiyat: parseUsd / formatUsd", () => {
  assert.equal(parseUsd("1668.10"), ETH_USD);
  assert.equal(parseUsd("1700"), 170_000_000_000n);
  assert.equal(formatUsd(ETH_USD), "1668.10");
  for (const bad of ["", "-1", "0", "1,5", "abc", "1.123456789"]) assert.throws(() => parseUsd(bad), /fiyat/, bad);
});

// ── Fiyat kaynağı ────────────────────────────────────────────────────────

test("fiyat kaynağı: Chainlink taze ise kullanılır ve önbelleklenir; ondalık 8'e çevrilir", async () => {
  let t = 1_800_000_000_000;
  let reads = 0;
  const src = ethUsdSource({
    read: async () => (reads++, { answer: 1668_100_000_000_000_000_000n, decimals: 18, updatedAt: t / 1000 - 60 }),
    now: () => t,
  });
  assert.deepEqual(await src.get(), { price: ETH_USD, source: "chainlink", updatedAt: t / 1000 - 60 });
  await src.get();
  assert.equal(reads, 1); // önbellek
  t += 61_000;
  await src.get();
  assert.equal(reads, 2);
});

test("fiyat kaynağı: bayat ya da okunamayan Chainlink → yedek; yedek yoksa hata", async () => {
  const t = 1_800_000_000_000;
  const reasons: string[] = [];
  const stale = ethUsdSource({ read: async () => ({ answer: ETH_USD, decimals: 8, updatedAt: t / 1000 - 7200 }), fixed: 170_000_000_000n, now: () => t, onFallback: (r) => reasons.push(r) });
  assert.equal((await stale.get()).source, "fixed");
  assert.match(reasons[0]!, /bayat/);

  const broken = ethUsdSource({ read: async () => { throw new Error("RPC kapalı"); }, fixed: 170_000_000_000n, now: () => t });
  assert.deepEqual(await broken.get(), { price: 170_000_000_000n, source: "fixed", updatedAt: t / 1000 });

  const none = ethUsdSource({ read: async () => { throw new Error("RPC kapalı"); }, now: () => t });
  await assert.rejects(none.get(), /yedek fiyat/);
  await assert.rejects(ethUsdSource({ read: async () => ({ answer: 0n, decimals: 8, updatedAt: t / 1000 }), now: () => t }).get(), /geçersiz/);
});

// ── Defter ───────────────────────────────────────────────────────────────

test("defter: anahtar bir kez gösterilir, sadece özeti saklanır, iptal edilince geçmez", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-billing-"));
  try {
    const path = join(dir, "b.db");
    const store = new BillingStore(path);
    const { key, secret } = store.createKey("acc1", "üretim");
    assert.match(secret, /^alk_test_[A-Za-z0-9_-]{43}$/);
    assert.equal(key.prefix, secret.slice(0, 16));
    assert.equal(store.findActiveKey(secret)?.id, key.id);
    assert.equal(store.findActiveKey(secret + "x"), undefined);
    store.close();
    // Dosyada anahtarın kendisi yok (sadece SHA-256)
    for (const f of [path, `${path}-wal`]) {
      try {
        assert.equal(readFileSync(f).includes(secret.slice(9)), false, f);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const again = new BillingStore(path);
    assert.equal(again.revokeKey("başka-hesap", key.id), false); // başkasının anahtarı iptal edilemez
    assert.equal(again.revokeKey("acc1", key.id), true);
    assert.equal(again.findActiveKey(secret), undefined);
    assert.equal(again.listKeys("acc1")[0]?.revokedAt !== undefined, true);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defter: payTo büyük/küçük harf duyarsız, hesaba özel; ücret satırı tekrar yazılmaz", () => {
  const store = new BillingStore(":memory:");
  const to = "0x00000000000000000000000000000000000000Ab";
  store.addPayTo("acc1", to);
  store.addPayTo("acc1", to); // tekrar eklemek sorun değil
  assert.equal(store.isPayToAllowed("acc1", to.toLowerCase()), true);
  assert.equal(store.isPayToAllowed("acc2", to), false);
  assert.equal(store.listPayTo("acc1").length, 1);

  const c = { txHash: `0x${"aa".repeat(32)}` as Hex, account: "acc1", keyId: "k", payer: to, payTo: to, amount: "1000" } as const;
  assert.equal(store.insertCharge(c), true);
  assert.equal(store.insertCharge({ ...c, txHash: c.txHash.toUpperCase().replace("0X", "0x") as Hex }), false);
  assert.equal(store.pendingCharges().length, 1);
  store.setChargeFee(c.txHash, { gasUsed: 1n, gasPrice: 2n, l1Fee: 3n, ethUsd: ETH_USD, priceSource: "chainlink", fee: 1097n });
  store.setChargeFee(c.txHash, { gasUsed: 9n, gasPrice: 9n, l1Fee: 9n, ethUsd: 9n, priceSource: "x", fee: 9n }); // hesaplanmış ücret değişmez
  assert.equal(store.getCharge(c.txHash)?.fee, "1097");
  assert.equal(store.pendingCharges().length, 0);
  assert.deepEqual(store.feeStats(0), { count: 1, total: 1097n });
  assert.equal(store.removePayTo("acc1", to), true);
  assert.equal(store.isPayToAllowed("acc1", to), false);
  store.close();
});

test("defter: MCP veritabanıyla aynı dosyada çalışır, user_version'a dokunmaz; yeni şemayı eski kod açmaz", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-billing-"));
  try {
    const path = join(dir, "shared.db");
    const mcp = new DatabaseSync(path);
    mcp.exec("PRAGMA user_version = 4; CREATE TABLE accounts (id TEXT PRIMARY KEY)");
    mcp.close();

    new BillingStore(path).close();
    const db = new DatabaseSync(path);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'accounts'").get());
    db.prepare("UPDATE fac_meta SET value = '99' WHERE key = 'schema_version'").run();
    db.close();
    assert.throws(() => new BillingStore(path), /şema sürümü 99/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Anahtarlı /settle ────────────────────────────────────────────────────

const post = (body: unknown, key?: string) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
  body: JSON.stringify(body),
});

function hosted(opts: { receipt?: (h: Hex) => Promise<GasReceipt | null>; store?: BillingStore } = {}) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = opts.store ?? new BillingStore(":memory:");
  const logs: string[] = [];
  const billing = createBilling({
    store,
    receipt: opts.receipt ?? (async () => REAL),
    ethUsd: ethUsdSource({ fixed: ETH_USD }),
    log: (m) => logs.push(m),
  });
  const { secret, key } = store.createKey("acc1", "test");
  return { app: createApp(facilitator, { billing }), writer, store, billing, secret, key, logs };
}

test("anahtarlı mod: /settle anahtarsız ya da geçersiz anahtarla 401, işlem gönderilmez; /verify açık", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();

  const noKey = await h.app.request("/settle", post(req));
  assert.equal(noKey.status, 401);
  assert.match(noKey.headers.get("www-authenticate") ?? "", /^Bearer/);
  assert.equal(((await noKey.json()) as { error: string }).error, "api_key_required");
  assert.equal((await h.app.request("/settle", post(req, "alk_test_yanlisanahtaryanlisanahtar"))).status, 401);
  assert.equal((await h.app.request("/settle", { ...post(req), headers: { authorization: `Basic ${h.secret}` } })).status, 401);

  h.store.revokeKey("acc1", h.key.id);
  assert.equal((await h.app.request("/settle", post(req, h.secret))).status, 401);
  assert.equal(h.writer.sent.length, 0);

  const v = await h.app.request("/verify", post(req));
  assert.equal(v.status, 200);
  assert.equal(((await v.json()) as { isValid: boolean }).isValid, true);
});

test("anahtarlı mod: izinli olmayan payTo 403, işlem gönderilmez", async () => {
  const h = hosted();
  const req = await fixture().request(); // payTo listede değil
  const res = await h.app.request("/settle", post(req, h.secret));
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { error: string }).error, "pay_to_not_allowed");
  assert.equal(h.writer.sent.length, 0);
});

test("anahtarlı mod: başarılı tahsilat deftere yazılır, ücret makbuzdan hesaplanır; tekrar eden istek ikinci ücret yazmaz", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();

  const res = await h.app.request("/settle", post(req, h.secret));
  assert.equal(res.status, 200);
  const s = (await res.json()) as { success: boolean; transaction: Hex };
  assert.equal(s.success, true);
  await new Promise((r) => setImmediate(r)); // arka plandaki ücret hesabı

  const charge = h.store.getCharge(s.transaction)!;
  assert.equal(charge.account, "acc1");
  assert.equal(charge.keyId, h.key.id);
  assert.equal(charge.amount, "10000");
  assert.equal(charge.fee, "1097");
  assert.equal(charge.priceSource, "fixed");
  assert.equal(charge.gasUsed, "85684");
  assert.ok(h.store.listKeys("acc1")[0]?.lastUsedAt);

  // Aynı çek tekrar: çekirdek kayıttan döner, yeni işlem ve yeni ücret yok
  const again = (await (await h.app.request("/settle", post(req, h.secret))).json()) as { success: boolean; transaction: Hex };
  assert.equal(again.success, true);
  assert.equal(h.writer.sent.length, 1);
  assert.equal(h.store.listCharges("acc1").length, 1);
});

test("anahtarlı mod: makbuz gecikirse ücret bekler ve sonra hesaplanır", async () => {
  let ready = false;
  const h = hosted({ receipt: async () => (ready ? REAL : null) });
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const s = (await (await h.app.request("/settle", post(await f.request(), h.secret))).json()) as { transaction: Hex };
  await new Promise((r) => setImmediate(r));
  assert.equal(h.store.getCharge(s.transaction)?.fee, undefined);
  assert.equal(h.store.getCharge(s.transaction)?.feeError, "makbuz henüz yok");

  ready = true;
  assert.equal(await h.billing.processPending(), 1);
  assert.equal(h.store.getCharge(s.transaction)?.fee, "1097");
  assert.equal(h.store.getCharge(s.transaction)?.feeError, undefined);
});

test("anahtarlı mod: defter yazılamazsa tahsilat cevabı yine başarılı döner (para aktarıldı)", async () => {
  class BrokenStore extends BillingStore {
    override insertCharge(): boolean {
      throw new Error("database is locked");
    }
  }
  const h = hosted({ store: new BrokenStore(":memory:") });
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const res = await h.app.request("/settle", post(await f.request(), h.secret));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { success: boolean }).success, true);
  assert.match(h.logs.join("\n"), /YAZILAMADI/);
});

test("anahtarlı mod: GET /pricing tarifeyi ve son 24 saati ilan eder; anahtarsız modda /pricing yok", async () => {
  const h = hosted();
  const p = (await (await h.app.request("/pricing")).json()) as Record<string, unknown>;
  assert.equal(p.multiplier, 1.25);
  assert.equal(p.minFee, "1000");
  assert.equal(p.ethUsd, "1668.10");
  assert.deepEqual(p.last24h, { settlements: 0, averageFee: null });

  const open = createApp(createFacilitator({ chain: new FakeChain(), writer: new FakeWriter(), store: new MemorySettlementStore(), networks, now }));
  assert.equal((await open.request("/pricing")).status, 404);
});

// ── Hız sınırları, gövde sınırı, iç anahtar (F4) ─────────────────────────

test("hız sınırı: /verify IP başına; geçersiz anahtar denemeleri IP başına; /settle anahtar başına; 429 + Retry-After", async () => {
  let t = 1_800_000_000_000;
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const billing = createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) });
  const app = createApp(facilitator, {
    billing,
    limits: { clientIp: (r) => r.headers.get("x-allotr-client-ip") ?? "?", perIpPerMinute: 2, badAuthPerIpPerMinute: 2, settlePerKeyPerSecond: 1, settlePerKeyPerMinute: 5, now: () => t },
  });
  const ip = (a: string) => ({ "x-allotr-client-ip": a });
  const f = fixture();
  const req = await f.request();
  const v = (a: string) => app.request("/verify", { method: "POST", headers: { "content-type": "application/json", ...ip(a) }, body: JSON.stringify(req) });
  assert.equal((await v("1.1.1.1")).status, 200);
  assert.equal((await v("1.1.1.1")).status, 200);
  const limited = await v("1.1.1.1");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await v("2.2.2.2")).status, 200); // başka IP etkilenmez

  const bad = () => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alk_test_yanlisyanlisyanlisyanlis", ...ip("3.3.3.3") }, body: JSON.stringify(req) });
  assert.equal((await bad()).status, 401);
  assert.equal((await bad()).status, 401);
  assert.equal((await bad()).status, 429); // anahtar tahmini yavaşlatılır

  const { secret } = store.createKey("acc", "k");
  store.addPayTo("acc", f.payTo);
  const settle = async () => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...ip("4.4.4.4") }, body: JSON.stringify(await f.request()) });
  assert.equal((await settle()).status, 200);
  assert.equal((await settle()).status, 429); // saniyede 1
  t += 1_000;
  assert.equal((await settle()).status, 200);
  t += 61_000;
  assert.equal((await v("1.1.1.1")).status, 200); // pencere doldu
});

test("gövde sınırı: 16 KB'tan büyük istek 413", async () => {
  const h = hosted();
  const big = JSON.stringify({ x: "a".repeat(17 * 1024) });
  const r = await h.app.request("/verify", { method: "POST", headers: { "content-type": "application/json" }, body: big });
  assert.equal(r.status, 413);
});

test("iç anahtar: sadece kendi satıcı adresine, kredisiz ve ücretsiz; başka payTo 403", async () => {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const f = fixture();
  const key = `alk_internal_${"x".repeat(43)}`;
  // Kredi katmanı var ama ücret izni yok: normal anahtar 402 alırdı.
  const credit = { reserve: async () => ({ ok: false as const, reason: "ücret izni yok", limit: 0n, exposure: 0n }) } as unknown as Parameters<typeof createBilling>[0]["credit"];
  const billing = createBilling({ store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }), internal: { key, payTo: [f.payTo] } });
  const app = createApp(facilitator, { billing });
  const post = (body: unknown, k: string) => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${k}` }, body: JSON.stringify(body) });

  const ok = await post(await f.request(), key);
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { success: boolean }).success, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.listCharges("_internal").length, 0); // ücret yazılmaz
  assert.equal((await post(await fixture().request(), key)).status, 403); // başka satıcı adresi
  assert.equal((await post(await f.request(), key.slice(0, -1) + "y")).status, 401); // benzer ama yanlış
  assert.equal(writer.sent.length, 1);
});
