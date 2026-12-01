// Birden çok izinden fonlama: izin dizini, cüzdan sırası, izinlere bölünen doldurma, FIFO partiler ve iade.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { openMcpDatabase } from "../src/sqlite.ts";
import { LotCredit } from "../src/credit.ts";
import { GrantFunding, GrantIndexer, bindSpendController, bufferCap, dailyLimitOf, type FundingGrant, type GrantReader } from "../src/funding.ts";
import { MemoryKv } from "../src/store.ts";

const A = "0x00000000000000000000000000000000000000aA" as Address; // kullanıcının 1. cüzdanı
const B = "0x00000000000000000000000000000000000000bB" as Address; // 2. cüzdan
const X = "0x00000000000000000000000000000000000000cC" as Address; // başkası
const ORCH = "0x0000000000000000000000000000000000000001" as Address;
const FEE_TO = "0x00000000000000000000000000000000000000Fe" as Address;
const OTHER_ORCH = "0x0000000000000000000000000000000000000002" as Address;

type ChainGrant = { owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean };

function fakeReader(grants: ChainGrant[]) {
  const calls: bigint[][] = [];
  const reader: GrantReader = {
    count: async () => BigInt(grants.length),
    grants: async (ids) => (calls.push(ids), ids.map((id) => grants[Number(id) - 1])),
  };
  return { reader, calls };
}

test("izin dizini: sadece yeni izinler okunur; bu orkestratöre ve bağlı cüzdanlara ait olanlar, cüzdan sırasıyla", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-fund-"));
  try {
    const db = openMcpDatabase(join(dir, "mcp.db"));
    const g = (owner: Address, agent = ORCH, over: Partial<ChainGrant> = {}): ChainGrant => ({ owner, agent, parent: 0n, expiry: 2_000_000_000, revoked: false, ...over });
    const chain = [g(B), g(A), g(X), g(A, OTHER_ORCH), g(A, ORCH, { revoked: true }), g(B, ORCH, { expiry: 1 })];
    const { reader, calls } = fakeReader(chain);
    const idx = new GrantIndexer({ reader, store: db.grants, batch: 4 });
    assert.equal(await idx.sync(), 6);
    assert.deepEqual(calls.map((c) => c.length), [4, 2]); // partiler halinde
    assert.equal(await idx.sync(), 0); // yeni izin yok: tekrar okunmaz
    chain.push(g(A));
    assert.equal(await idx.sync(), 1);
    assert.deepEqual(calls[calls.length - 1], [7n]);

    const ids = (owners: Address[]) => idx.grantsFor(ORCH, owners, 1_800_000_000).map((x) => x.id);
    assert.deepEqual(ids([A, B]), [2n, 7n, 1n]); // A önce (iptal edilen #5 yok), sonra B (süresi dolan #6 yok); X'in #3'ü yok
    assert.deepEqual(ids([B, A]), [1n, 2n, 7n]); // kullanıcı sırayı değiştirdi
    assert.deepEqual(ids([]), []);

    // Sonradan iptal: sync yeni izin olmadığı için görmez, refresh görür (sadece canlı görünenler okunur).
    chain[1] = { ...chain[1]!, revoked: true };
    assert.equal(await idx.sync(), 0);
    assert.deepEqual(ids([A, B]), [2n, 7n, 1n]);
    const before = calls.length;
    assert.equal(await idx.refresh(ORCH, 1_800_000_000), 1);
    assert.deepEqual(calls.slice(before).flat(), [1n, 2n, 3n, 7n]); // bu agent'ın canlı izinleri; iptal edilmiş #5, süresi dolmuş #6 ve başka agent'ınki #4 okunmaz
    assert.deepEqual(ids([A, B]), [7n, 1n]);
    assert.equal(await idx.refresh(ORCH, 1_800_000_000), 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fundingWorld(avail: Record<string, bigint>, fail: Set<string> = new Set(), owedFee?: bigint) {
  const kv = new MemoryKv();
  const credit = new LotCredit(kv);
  const log: string[] = [];
  const grants: FundingGrant[] = [{ id: 1n, owner: A }, { id: 2n, owner: B }, { id: 3n, owner: A }];
  const funding = new GrantFunding({
    grants: async () => grants,
    credit,
    ops: {
      available: async (id) => avail[String(id)] ?? 0n,
      topUp: async (gr, amount) => {
        if (fail.has(`top:${gr.id}`)) throw new Error("sahibin bakiyesi yetmiyor");
        log.push(`top #${gr.id} ${amount}`);
        avail[String(gr.id)] -= amount;
        return { txHash: `0xt${gr.id}` };
      },
      refund: async (gr, amount, fee) => {
        if (fail.has(`ref:${gr.id}`)) throw new Error("relay kapalı");
        log.push(`refund #${gr.id} → ${gr.owner} ${amount}${fee ? ` + ücret ${fee.amount}` : ""}`);
        return { txHash: `0xr${gr.id}` };
      },
      ...(owedFee !== undefined ? { refundFee: async () => ({ fee: owedFee, recipient: FEE_TO }) } : {}),
    },
  });
  return { funding, credit, log, kv };
}

test("doldurma: izinlere sırayla bölünür, başarısız izin atlanır, kısmi tutar döner, partiler kaynağıyla tutulur", async () => {
  const w = fundingWorld({ "1": 30n, "2": 50n, "3": 100n }, new Set(["top:2"]));
  assert.equal(await w.funding.available(), 180n);
  const r = await w.funding.topUp(100n);
  assert.deepEqual(w.log, ["top #1 30", "top #3 70"]); // #2 hata verdi, #3'ten tamamlandı
  assert.equal(r.amount, 100n);
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 30n], ["spend:3", 70n]]);

  const w2 = fundingWorld({ "1": 10n }, new Set());
  assert.equal((await w2.funding.topUp(50n)).amount, 10n); // kalanı yetmedi: kısmi
  const w3 = fundingWorld({ "1": 10n }, new Set(["top:1"]));
  await assert.rejects(w3.funding.topUp(5n), /hiçbir izinden doldurulamadı/);
  await assert.rejects(fundingWorld({}).funding.topUp(5n), /doldurulabilecek izin yok/);
});

test("ücretli doldurma: her izinden tutar + ücret ≤ kalan; ücret partiye girmez, toplam ücret döner", async () => {
  // Ücret: tutarın %10'u (yukarı), en az 3. Zincirdeki kalan ücreti de kapsar.
  const feeOf = (x: bigint) => { const p = (x + 9n) / 10n; return p > 3n ? p : 3n; };
  const net = async (gross: bigint) => {
    let x = gross;
    while (x > 0n && x + feeOf(x) > gross) x--;
    return x;
  };
  const kv = new MemoryKv();
  const credit = new LotCredit(kv);
  const avail: Record<string, bigint> = { "1": 25n, "2": 1000n };
  const charged: string[] = [];
  const funding = new GrantFunding({
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: B }],
    credit,
    ops: {
      available: async (id) => avail[String(id)],
      net,
      topUp: async (gr, amount) => {
        const fee = feeOf(amount);
        assert.ok(amount + fee <= avail[String(gr.id)], "izin kalanı aşıldı");
        avail[String(gr.id)] -= amount + fee;
        charged.push(`#${gr.id} ${amount}+${fee}`);
        return { txHash: `0xt${gr.id}`, fee };
      },
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.equal(await funding.available(), (await net(25n)) + (await net(1000n)));
  const r = await funding.topUp(100n);
  assert.deepEqual(charged, ["#1 22+3", "#2 78+8"]); // #1'in 25'i tam: 22 + en az 3 ücret
  assert.equal(r.amount, 100n);
  assert.equal(r.fee, 11n);
  assert.deepEqual(credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 22n], ["spend:2", 78n]]); // sadece agent'a gelen
});

test("partiler: ödeme en eskiden düşer; iade FIFO ve her parça kendi sahibine; hata olursa kısmi iade", async () => {
  const w = fundingWorld({ "1": 100n, "2": 100n, "3": 100n }, new Set());
  w.credit.addLot("spend:1", A, 40n);
  w.credit.addLot("spend:1", A, 10n); // aynı izin: birleşir
  w.credit.addLot("spend:2", B, 30n);
  w.credit.addLot("spend:3", A, 20n);
  assert.equal(w.credit.lots().length, 3);
  w.credit.sub(45n); // ödeme: #1'den 45
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:1", 5n], ["spend:2", 30n], ["spend:3", 20n]]);

  const r = await w.funding.refund(50n);
  assert.deepEqual(w.log, [`refund #1 → ${A.toLowerCase()} 5`, `refund #2 → ${B.toLowerCase()} 30`, `refund #3 → ${A.toLowerCase()} 15`]);
  assert.equal(r.amount, 50n);
  w.credit.sub(r.amount); // çağıran düşer: aynı FIFO
  assert.deepEqual(w.credit.lots().map((l) => [l.grant, l.amount]), [["spend:3", 5n]]);

  const f = fundingWorld({}, new Set(["ref:2"]));
  f.credit.addLot("spend:1", A, 5n);
  f.credit.addLot("spend:2", B, 5n);
  f.credit.addLot("spend:3", A, 5n);
  const p = await f.funding.refund(15n);
  assert.equal(p.amount, 5n); // #2'de durdu; #3 sıradaki iadeye kalır (FIFO bozulmasın)
  f.credit.sub(p.amount);
  assert.deepEqual(f.credit.lots().map((l) => l.grant), ["spend:2", "spend:3"]);
});

test("iade: birikmiş kullanım ücreti ilk partiden kesilir; parti ücretten küçükse tamamı ücrete gider", async () => {
  const w = fundingWorld({}, new Set(), 7n);
  w.credit.addLot("spend:1", A, 5n);
  w.credit.addLot("spend:2", B, 30n);
  const r = await w.funding.refund(35n);
  // #1'in 5'i tamamen ücrete (iade 0), kalan 2 ücret #2'den
  assert.deepEqual(w.log, [`refund #1 → ${A.toLowerCase()} 0 + ücret 5`, `refund #2 → ${B.toLowerCase()} 28 + ücret 2`]);
  assert.deepEqual([r.amount, r.fee], [28n, 7n]);
  w.credit.sub(r.amount + r.fee);
  assert.equal(w.credit.get(), 0n);

  const z = fundingWorld({}, new Set(), 0n); // borç yok: eskisi gibi
  z.credit.addLot("spend:1", A, 10n);
  assert.deepEqual((await z.funding.refund(10n)).fee, 0n);
  assert.deepEqual(z.log, [`refund #1 → ${A.toLowerCase()} 10`]);
});

test("eski tek izinli kredi kaydı ilk açılışta partiye dönüşür", () => {
  const kv = new MemoryKv();
  kv.set("credit", "spend:4", "777");
  const c = new LotCredit(kv, "lots", { key: "spend:4", owner: A });
  assert.deepEqual(c.lots(), [{ grant: "spend:4", owner: A.toLowerCase(), amount: 777n }]);
  assert.equal(kv.get("credit", "spend:4"), undefined);
  assert.equal(new LotCredit(kv, "lots", { key: "spend:4", owner: A }).get(), 777n); // tekrar taşımaz
});

test("veritabanı tek bir SpendController adresine bağlanır; adres değişirse açılmaz", () => {
  const kv = new MemoryKv();
  const a = "0x00000000000000000000000000000000000000Aa" as Address;
  const b = "0x00000000000000000000000000000000000000Bb" as Address;
  bindSpendController(kv, a); // ilk açılış: kaydedilir
  bindSpendController(kv, a.toLowerCase() as Address); // aynı adres (büyük/küçük harf farkı önemsiz)
  assert.throws(() => bindSpendController(kv, b), /başka bir SpendController/);
});

test("günlük limit: dönemsel limit güne çevrilir; yoksa toplam limit; ikisi de yoksa 0", () => {
  const u6 = (s: string) => BigInt(Math.round(Number(s) * 1e6));
  assert.equal(dailyLimitOf({ periodLimit: u6("0.5"), period: 86_400, totalLimit: 0n }), u6("0.5"));
  assert.equal(dailyLimitOf({ periodLimit: u6("1"), period: 3_600, totalLimit: 0n }), u6("24")); // saatte 1
  assert.equal(dailyLimitOf({ periodLimit: u6("7"), period: 7 * 86_400, totalLimit: 0n }), u6("1")); // haftada 7
  assert.equal(dailyLimitOf({ periodLimit: 0n, period: 0, totalLimit: u6("3") }), u6("3"));
  assert.equal(dailyLimitOf({ periodLimit: 0n, period: 0, totalLimit: 0n }), 0n);
});

test("tampon sınırı: günlük limitin %25'i, en az 0.50, en fazla 10", () => {
  const r = { ratioPct: 25, min: 500_000n, max: 10_000_000n };
  assert.equal(bufferCap(0n, r), 500_000n); // izin yok / küçük izin → alt sınır
  assert.equal(bufferCap(1_000_000n, r), 500_000n); // günde 1 → %25 = 0.25 < 0.50
  assert.equal(bufferCap(8_000_000n, r), 2_000_000n); // günde 8 → 2
  assert.equal(bufferCap(100_000_000n, r), 10_000_000n); // günde 100 → mutlak sınır 10
});

test("fonlama: kullanılabilir izinlerin günlük limitleri toplanır, okunamayan izin 0 sayılır", async () => {
  const gf = new GrantFunding({
    credit: new LotCredit(new MemoryKv()),
    grants: async () => [{ id: 1n, owner: A }, { id: 2n, owner: A }, { id: 3n, owner: A }],
    ops: {
      available: async () => 0n,
      dailyLimit: async (id) => (id === 3n ? Promise.reject(new Error("rpc")) : id * 1_000_000n),
      topUp: async () => ({ txHash: "0x" }),
      refund: async () => ({ txHash: "0x" }),
    },
  });
  assert.equal(await gf.dailyLimit(), 3_000_000n);
});
