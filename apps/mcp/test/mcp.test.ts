// MCP sunucusu: pay defteri birim testleri + RESMİ MCP istemcisiyle uçtan uca test.
// Uçtan uca: MCP istemcisi → bizim MCP sunucumuz → araçlar → örnek ücretli API (gerçek) → gömülü facilitator → sahte zincir.
// İmzalar gerçek; port açılmaz, ağa çıkılmaz.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseUnits, verifyTypedData } from "viem";
import { createFacilitator, MemorySettlementStore } from "@40two/facilitator";
import { BASE_SEPOLIA_USDC, createSpendingWallet } from "@40two/x402-client";
import { createServerApp } from "../../server/src/app.ts";
import { FakeChain, FakeWriter, NOW, networks } from "../../../packages/facilitator/test/helpers.ts";
import { AllocationBook, BookError } from "../src/book.ts";
import { createTools } from "../src/tools.ts";
import { createMcpApp } from "../src/server.ts";
import { MemoryCredit } from "../src/credit.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { AnomalyMonitor } from "../src/anomaly.ts";

const u = (s: string) => parseUnits(s, 6);

// ── Pay defteri ────────────────────────────────────────────────────────────

test("defter: görev bütçesi sunucunun üst sınırını aşamaz", () => {
  const b = new AllocationBook({ maxTaskBudget: u("0.50") });
  assert.throws(() => b.startTask("x", u("0.51")), BookError);
  assert.equal(b.startTask("x", u("0.40")).budget, u("0.40"));
});

test("defter: paylar dağıtılmamış bütçeyi aşamaz; harcama payı aşamaz", () => {
  const b = new AllocationBook({ maxTaskBudget: u("1") });
  b.startTask("x", u("0.40"));
  b.allocate("a", u("0.15"));
  b.allocate("b", u("0.15"));
  assert.throws(() => b.allocate("c", u("0.11")), /dağıtılmamış bütçe yetersiz/);
  b.charge("a", u("0.10"));
  assert.throws(() => b.charge("a", u("0.06")), /payı yetersiz/);
  assert.throws(() => b.charge("yok", u("0.01")), /pay ayrılmamış/);
});

test("defter: charge beklemeye alır; settle harcar, refund geri verir; release sadece serbest kısmı döndürür", () => {
  const b = new AllocationBook({ maxTaskBudget: u("1") });
  b.startTask("x", u("0.40"));
  b.allocate("a", u("0.20"));
  const id = b.charge("a", u("0.05"));
  b.settle("a", u("0.05"), id);
  b.charge("a", u("0.03")); // beklemede kalır
  assert.equal(b.remaining("a"), u("0.12"));
  assert.equal(b.release("a"), u("0.12"));
  assert.equal(b.unallocated, u("0.32")); // harcanan 0.05 + beklemede 0.03 payda kalır
  assert.equal(b.pendingTotal, u("0.03"));
  b.refund("a", u("0.03"), id);
  assert.equal(b.pendingTotal, 0n);
  assert.equal(b.spentTotal, u("0.05"));
});

test("defter: önceki görevin geç sonuçlanan ödemesi yeni göreve karışmaz", () => {
  const b = new AllocationBook({ maxTaskBudget: u("1") });
  b.startTask("eski", u("0.10"));
  b.allocate("a", u("0.05"));
  const old = b.charge("a", u("0.02"));
  b.startTask("yeni", u("0.10"));
  b.allocate("a", u("0.05"));
  b.settle("a", u("0.02"), old);
  b.refund("a", u("0.02"), old);
  assert.equal(b.remaining("a"), u("0.05"));
  assert.equal(b.spentTotal, 0n);
});

test("defter: görev başlamadan pay ayrılamaz", () => {
  const b = new AllocationBook({ maxTaskBudget: u("1") });
  assert.throws(() => b.allocate("a", u("0.01")), /aktif görev yok/);
});

// ── Uçtan uca: resmi MCP istemcisi ─────────────────────────────────────────

async function world(opts: { maxPerRequest?: bigint; walletBalance?: bigint; credit?: MemoryCredit } = {}) {
  const clock = { now: NOW };
  // İsteğe bağlı sahte harcama cüzdanı: bakiye bellekte, iade bakiyeyi sıfırlar.
  const wallet = { balance: opts.walletBalance ?? 0n, refunds: [] as bigint[] };
  const spendingWallet =
    opts.walletBalance === undefined
      ? undefined
      : createSpendingWallet({
          balanceOf: async () => wallet.balance,
          topUp: async (a) => ((wallet.balance += a), { txHash: "0xdoldur" }),
          threshold: 0n,
          topUpAmount: u("0.03"),
          refund: async (a) => (wallet.refunds.push(a), (wallet.balance -= a), { txHash: "0xiade" }),
        });
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now: () => NOW });
  const api = createServerApp(facilitator, privateKeyToAccount(generatePrivateKey()).address);
  const apiFetch = (async (i: string | URL | Request, init?: RequestInit) => api.request(String(i), init)) as typeof fetch;

  const tools = createTools({
    book: new AllocationBook({ maxTaskBudget: u("0.50") }),
    apiBase: "http://localhost:4021",
    signer: privateKeyToAccount(generatePrivateKey()),
    policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["localhost"], ...(opts.maxPerRequest ? { maxPerRequest: opts.maxPerRequest } : {}) },
    fetch: apiFetch,
    now: () => clock.now,
    isAuthorizationUsed: (asset, payer, nonce) => chain.authorizationState(asset, payer, nonce),
    spendingWallet,
    idleRefundSeconds: 3600,
    credit: opts.credit,
  });
  // Kök iznin sahibi: onayları ve "devam" kararlarını sadece o imzalayabilir.
  const owner = privateKeyToAccount(generatePrivateKey());
  const mcp = createMcpApp(tools, {
    owner: owner.address,
    chainId: 84532,
    now: () => clock.now,
    verify: (address, message, signature) =>
      verifyTypedData({ address, domain: decisionDomain(84532), types: decisionTypes, primaryType: "Decision", message, signature }),
  });
  const decide = async (signer: typeof owner, action: string, target: string, approve: boolean, deadline = clock.now + 600) => {
    const signature = await signer.signTypedData({
      domain: decisionDomain(84532), types: decisionTypes, primaryType: "Decision",
      message: { action, target, approve, deadline: BigInt(deadline) },
    });
    const path = action === "payment" ? `/approvals/${target.slice(1)}` : `/agents/${encodeURIComponent(target)}/resume`;
    return mcp.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approve, deadline: String(deadline), signature }) });
  };
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
      fetch: (async (i: string | URL | Request, init?: RequestInit) => mcp.request(String(i), init)) as typeof fetch,
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call, writer, chain, clock, wallet, tools, mcp, owner, decide };
}

test("MCP: araçlar listelenir ve sunucu talimatı iletilir", async () => {
  const { client } = await world();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["allocate_budget", "check_budget", "end_task", "list_services", "paid_fetch", "release_budget", "start_task"]);
  assert.match(client.getInstructions() ?? "", /start_task/);
});

test("MCP: görev → pay → ücretli çağrı; ödeme agent'ın payından düşer", async () => {
  const { call, writer } = await world();
  assert.equal((await call("start_task", { title: "hava araştırması", budget_usdc: "0.10" })).isError, false);
  assert.equal((await call("allocate_budget", { agent: "arastirmaci-1", amount_usdc: "0.03" })).isError, false);

  const r = await call("paid_fetch", { agent: "arastirmaci-1", path: "/api/weather?city=izmir" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /HTTP 200 · ödendi 0\.01 USDC/);
  assert.match(r.text, /arastirmaci-1 kalan pay 0\.02 USDC/);
  assert.match(r.text, /izmir/);
  assert.equal(writer.sent.length, 1);

  const s = await call("check_budget");
  assert.match(s.text, /harcanan 0\.01 USDC/);
  assert.match(s.text, /dağıtılmamış 0\.07 USDC/);
});

test("MCP: pay yetmezse ödeme İMZALANMAZ ve sebebi döner", async () => {
  const { call, writer } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.10" });
  await call("allocate_budget", { agent: "ozetleyici", amount_usdc: "0.005" });
  const r = await call("paid_fetch", { agent: "ozetleyici", path: "/api/weather?city=izmir" }); // 0.01 > 0.005
  assert.equal(r.isError, true);
  assert.match(r.text, /payı yetersiz/);
  assert.equal(writer.sent.length, 0);
});

test("MCP: payı olmayan agent ödeme yapamaz; bütçe aşılamaz; başka siteye istek yok", async () => {
  const { call, writer } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.10" });
  assert.match((await call("paid_fetch", { agent: "kimse", path: "/api/joke" })).text, /pay ayrılmamış/);
  assert.match((await call("allocate_budget", { agent: "a", amount_usdc: "0.11" })).text, /dağıtılmamış bütçe yetersiz/);
  assert.match((await call("start_task", { title: "y", budget_usdc: "5" })).text, /en fazla/);
  assert.equal((await call("paid_fetch", { agent: "a", path: "https://kotu.example/x" })).isError, true);
  assert.equal(writer.sent.length, 0);
});

test("MCP: isteğe bağlı istek başına sınır açıksa pahalı servis reddedilir, pay geri verilir", async () => {
  const { call, writer } = await world({ maxPerRequest: u("0.015") });
  await call("start_task", { title: "x", budget_usdc: "0.10" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.05" });
  const r = await call("paid_fetch", { agent: "a", path: "/api/report" }); // 0.02 > 0.015
  assert.equal(r.isError, true);
  assert.match(r.text, /istek başına sınır/);
  assert.match((await call("check_budget")).text, /harcanan 0 USDC/); // politika imzadan önce reddetti: pay düşülmedi
  assert.equal(writer.sent.length, 0);
});

test("MCP: başarısız ödeme 'beklemede' kalır; süre dolunca zincirde kullanılmadıysa paya geri döner", async () => {
  const { call, writer, chain, clock } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.10" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.03" });
  chain.balance = 0n; // facilitator doğrulaması: insufficient_funds
  const r = await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" });
  assert.match(r.text, /HTTP 402 · ödeme tahsil edilmedi; 0\.01 USDC beklemede/);
  assert.match(r.text, /a kalan pay 0\.02 USDC/);
  assert.equal(writer.sent.length, 0);

  let s = await call("check_budget");
  assert.match(s.text, /harcanan 0 USDC · beklemede 0\.01 USDC/); // süre dolmadı: hâlâ bozdurulabilir

  clock.now += 10 * 60; // çekin süresi doldu
  s = await call("check_budget");
  assert.match(s.text, /uzlaştırma: 0\.01 USDC paya geri döndü/);
  assert.match(s.text, /a: ayrılan 0\.03 USDC, harcanan 0 USDC, kalan 0\.03 USDC/);
});

test("MCP: aynı agent'ın eşzamanlı çağrıları birbirinin payını karıştırmaz", async () => {
  const { call, writer } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.10" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.025" });
  const rs = await Promise.all([1, 2, 3].map(() => call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" })));
  assert.equal(rs.filter((r) => !r.isError).length, 2); // 0.025'lik pay iki 0.01'e yeter, üçüncüye yetmez
  assert.match(rs.find((r) => r.isError)!.text, /payı yetersiz/);
  assert.equal(writer.sent.length, 2);
  assert.match((await call("check_budget")).text, /a: ayrılan 0\.025 USDC, harcanan 0\.02 USDC, kalan 0\.005 USDC/);
});

test("MCP: end_task görevi kapatır; refund istenmezse tampon cüzdanda kalır, istenirse kullanıcıya iade edilir", async () => {
  const { call, wallet } = await world({ walletBalance: u("0.02") });
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  let r = await call("end_task");
  assert.match(r.text, /görev kapandı: "x"/);
  assert.match(r.text, /0\.02 USDC kaldı; sonraki görev için bekler, 1 saat kullanılmazsa/);
  assert.deepEqual(wallet.refunds, []);
  assert.match((await call("check_budget")).text, /aktif görev yok/);

  await call("start_task", { title: "y", budget_usdc: "0.05" });
  r = await call("end_task", { refund: true });
  assert.match(r.text, /0\.02 USDC kullanıcıya iade edildi/);
  assert.deepEqual(wallet.refunds, [u("0.02")]);
});

test("MCP: boşta kalınca iade; uzlaşmamış çek varken ertelenir", async () => {
  const { call, chain, clock, wallet, tools } = await world({ walletBalance: u("0.05") });
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.02" });
  chain.balance = 0n; // facilitator reddeder → çek beklemede
  await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" });

  assert.equal(await tools.idleTick(), null); // henüz boşta değil
  clock.now += 100; // 1 saat dolmadı
  assert.equal(await tools.idleTick(), null);

  // Çekin süresi (120 sn) dolmadan boşta sayılsa bile iade ertelenirdi; burada ikisi birlikte doluyor.
  clock.now += 3600;
  assert.match((await tools.idleTick()) ?? "", /kullanıcıya iade edildi/);
  assert.deepEqual(wallet.refunds, [u("0.05")]);
  assert.equal(await tools.idleTick(), null); // cüzdan boş: tekrar denemez
});

test("MCP: uzlaşmamış çek varken iade ertelenir (o çeke ait para gitmesin diye)", async () => {
  const { call, chain, wallet } = await world({ walletBalance: u("0.05") });
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.02" });
  chain.balance = 0n;
  await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" });
  const r = await call("end_task", { refund: true });
  assert.match(r.text, /beklemede 0\.01 USDC/);
  assert.match(r.text, /iade ertelendi: 1 ödemenin çeki henüz uzlaşmadı/);
  assert.deepEqual(wallet.refunds, []);
});

test("MCP: iade sadece bu izinden gelip harcanmamış tutar kadar (başka kaynaktan gelen para sahibe gitmez)", async () => {
  const credit = new MemoryCredit();
  credit.add(u("0.02")); // izinden 0.02 doldurulmuş; cüzdanda başka kaynaktan gelen 0.03 daha var
  const { call, wallet } = await world({ walletBalance: u("0.05"), credit });
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  const r = await call("end_task", { refund: true });
  assert.match(r.text, /0\.02 USDC kullanıcıya iade edildi/);
  assert.deepEqual(wallet.refunds, [u("0.02")]);
  assert.equal(credit.get(), 0n);
  assert.equal(wallet.balance, u("0.03")); // izinden gelmeyen para cüzdanda kaldı

  await call("start_task", { title: "y", budget_usdc: "0.05" });
  assert.match((await call("end_task", { refund: true })).text, /iade yapılmadı: iade edilecek tutar yok/);
});

test("MCP: başarılı ödeme izin kredisinden düşer", async () => {
  const credit = new MemoryCredit();
  credit.add(u("0.03"));
  const { call } = await world({ credit });
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.02" });
  await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" });
  assert.equal(credit.get(), u("0.02"));
});

// ── Büyük harcama onayı ────────────────────────────────────────────────

test("onay: bütçenin %25'ini aşan ödeme imzalanmaz, pay düşülmez; sahip imzalayınca tekrar çağrı ödenir, onay bir kez kullanılır", async () => {
  const { call, writer, mcp, decide } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.05" }); // eşik 0.0125
  await call("allocate_budget", { agent: "a", amount_usdc: "0.05" });

  let r = await call("paid_fetch", { agent: "a", path: "/api/report" }); // 0.02 > 0.0125
  assert.equal(r.isError, true);
  assert.match(r.text, /ONAY GEREKİYOR \(#1\)/);
  assert.match(r.text, /Onayı sen veremezsin/);
  assert.equal(writer.sent.length, 0);
  assert.match((await call("check_budget")).text, /harcanan 0 USDC/);
  assert.match((await call("check_budget")).text, /#1 a 0\.02 USDC/);

  const list = (await (await mcp.request("/approvals")).json()) as { pending: { id: number; amount: string }[] };
  assert.deepEqual(list.pending.map((a) => [a.id, a.amount]), [[1, "20000"]]);

  assert.equal((await decide(privateKeyToAccount(generatePrivateKey()), "payment", "#1", true)).status, 400); // sahip değil
  assert.equal((await decide(privateKeyToAccount(generatePrivateKey()), "payment", "#1", true)).status, 400);
  const ok = await decide((await world()).owner, "payment", "#1", true); // başka dünyanın sahibi de değil
  assert.equal(ok.status, 400);

  r = await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" }); // eşiğin altında: onaysız geçer
  assert.equal(r.isError, false, r.text);
});

test("onay: sahip onaylar → ödenir; aynı onay ikinci kez kullanılamaz; ret → yeni istek", async () => {
  const { call, writer, decide, owner } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.05" });
  await call("paid_fetch", { agent: "a", path: "/api/report" });

  assert.equal((await decide(owner, "payment", "#1", true)).status, 200);
  const paid = await call("paid_fetch", { agent: "a", path: "/api/report" });
  assert.equal(paid.isError, false, paid.text);
  assert.match(paid.text, /ödendi 0\.02 USDC/);
  assert.equal(writer.sent.length, 1);

  const again = await call("paid_fetch", { agent: "a", path: "/api/report" });
  assert.match(again.text, /ONAY GEREKİYOR \(#2\)/); // onay tek kullanımlık
  assert.equal((await decide(owner, "payment", "#2", false)).status, 200); // ret
  assert.match((await call("paid_fetch", { agent: "a", path: "/api/report" })).text, /ONAY GEREKİYOR \(#3\)/);
  assert.equal((await decide(owner, "payment", "#2", true)).status, 400); // karar verilmiş istek değiştirilemez
  assert.equal(writer.sent.length, 1);
});

test("onay: süresi geçmiş imza reddedilir", async () => {
  const { call, decide, owner, clock } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.05" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.05" });
  await call("paid_fetch", { agent: "a", path: "/api/report" });
  const res = await decide(owner, "payment", "#1", true, clock.now - 1);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /süresi geçmiş/);
});

// ── Olağandışı davranış ───────────────────────────────────────────────

test("anomali: aynı adresi tekrar tekrar satın alan alt agent duraklatılır; diğerleri etkilenmez; sahip 'devam' der", async () => {
  const { call, decide, owner, mcp } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.40" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.10" });
  await call("allocate_budget", { agent: "b", amount_usdc: "0.10" });
  const w = { agent: "a", path: "/api/weather?city=izmir" };
  await call("paid_fetch", w);
  await call("paid_fetch", w);
  const third = await call("paid_fetch", w);
  assert.equal(third.isError, false);
  assert.match(third.text, /⚠ olağandışı davranış \(a, repeat\)/);
  assert.match(third.text, /a duraklatıldı/);

  const fourth = await call("paid_fetch", { agent: "a", path: "/api/joke" });
  assert.match(fourth.text, /ONAY GEREKİYOR \(#1\): a olağandışı davranış nedeniyle duraklatıldı/);
  assert.equal((await call("paid_fetch", { agent: "b", path: "/api/joke" })).isError, false); // b etkilenmez

  const state = (await (await mcp.request("/approvals")).json()) as { paused: { agent: string }[] };
  assert.deepEqual(state.paused.map((p) => p.agent), ["a"]);
  assert.match((await call("check_budget")).text, /duraklatılan alt agent'lar:\n  a:/);

  assert.equal((await decide(privateKeyToAccount(generatePrivateKey()), "resume", "a", true)).status, 400);
  assert.equal((await decide(owner, "resume", "a", true)).status, 200);
  assert.equal((await call("paid_fetch", { agent: "a", path: "/api/joke" })).isError, false);
});

test("anomali: tahsil edilmeyen ödemeler birikirse alt agent duraklatılır", async () => {
  const { call, chain } = await world();
  await call("start_task", { title: "x", budget_usdc: "0.40" });
  await call("allocate_budget", { agent: "a", amount_usdc: "0.10" });
  chain.balance = 0n; // facilitator reddeder: imzalı ama tahsil edilmeyen ödemeler
  await call("paid_fetch", { agent: "a", path: "/api/weather?city=izmir" });
  await call("paid_fetch", { agent: "a", path: "/api/weather?city=ankara" });
  const r = await call("paid_fetch", { agent: "a", path: "/api/weather?city=istanbul" });
  assert.match(r.text, /⚠ olağandışı davranış \(a, unpaid\)/);
});

test("anomali izleyicisi: kurallar (burst, payı aşma, satıcı)", () => {
  let t = 1000;
  const m = new AnomalyMonitor({ now: () => t, burst: { count: 3, windowSec: 60 }, share: { count: 2, windowSec: 600 } });
  assert.equal(m.attempt("a"), null);
  assert.equal(m.attempt("a"), null);
  assert.equal(m.attempt("a")?.kind, "burst");
  assert.ok(m.isPaused("a"));
  t += 61;
  assert.equal(m.attempt("b"), null); // pencere agent başına
  assert.equal(m.shareRejected("c"), null);
  assert.equal(m.shareRejected("c")?.kind, "share");
  assert.equal(m.seller("d", "http://x", 0), null);
  assert.equal(m.seller("d", "http://x", 1)?.kind, "seller");
  assert.deepEqual(m.paused().map((p) => p.agent).sort(), ["a", "c", "d"]);
  assert.ok(m.resume("a"));
  assert.equal(m.isPaused("a"), undefined);
});
