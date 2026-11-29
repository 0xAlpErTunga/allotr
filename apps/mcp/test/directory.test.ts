// Doğrulanmış satıcı dizini: alan adı normalleştirme, allotr.json doğrulama, payTo imzaları (gerçek EIP-712),
// sahiplik çakışması, günlük yeniden kontrol (askı / askının kalkması), SQLite deposu, herkese açık /directory,
// MCP araçlarında arama ve bilgi satırları.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { verifyTypedData, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { decisionDomain } from "../src/approvals.ts";
import {
  DirectoryError, MemoryDirectoryStore, SellerDirectory, fetchWellKnown, localDirectorySource, normalizeDomain, remoteDirectorySource,
  sellerTypes, type DirectoryStore, type SellerEntry,
} from "../src/directory.ts";
import { mountPublicDirectory } from "../src/directory-panel.ts";
import { openMcpDatabase } from "../src/sqlite.ts";

const domain = decisionDomain(84532);
const ACC = "acc-1";

/** Sahte web: alan adı → allotr.json içeriği (ya da HTTP durumu). */
function web() {
  const files = new Map<string, unknown>();
  const calls: string[] = [];
  const fetch = async (url: string) => {
    calls.push(url);
    const host = new URL(url).hostname;
    if (!files.has(host)) return new Response("yok", { status: 404 });
    const f = files.get(host);
    return typeof f === "number" ? new Response("", { status: f }) : new Response(JSON.stringify(f), { status: 200 });
  };
  return { files, calls, fetch };
}

function setup(o: { store?: DirectoryStore; clock?: { now: number } } = {}) {
  const w = web();
  const clock = o.clock ?? { now: 1_800_000_000 };
  const notes: string[] = [];
  const dir = new SellerDirectory({
    store: o.store ?? new MemoryDirectoryStore(),
    fetch: w.fetch,
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: sellerTypes, primaryType: "VerifySeller", message, signature }),
    now: () => clock.now,
    notify: (e, ev) => notes.push(`${e.domain}:${ev}`),
  });
  const proof = async (signer: PrivateKeyAccount, d: string, account = ACC, payTo: Address = signer.address, deadline = BigInt(clock.now + 600)) => ({
    address: payTo, deadline,
    signature: await signer.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: d, account, payTo, deadline } }),
  });
  return { w, dir, clock, notes, proof };
}

test("alan adı: küçük harf, punycode; yol/port/IP/tek etiket/yerel adlar reddedilir", () => {
  assert.equal(normalizeDomain(" API.Ornek.COM. "), "api.ornek.com");
  assert.equal(normalizeDomain("çay.example"), new URL("https://çay.example").hostname); // WHATWG URL punycode
  assert.match(normalizeDomain("çay.example"), /^xn--/);
  for (const bad of ["https://a.com", "a.com/x", "a.com:443", "1.2.3.4", "[::1]", "localhost", "x.localhost", "svc.internal", "a.test", "", 5])
    assert.throws(() => normalizeDomain(bad), DirectoryError, String(bad));
});

test("allotr.json: biçim kontrolleri, yönlendirme kabul edilmez", async () => {
  const { w } = setup();
  const a = privateKeyToAccount(generatePrivateKey()).address;
  w.files.set("ok.example", { allotr: 1, account: ACC, payTo: [a.toLowerCase(), a], serviceName: "Hava", description: "Şehir hava durumu" });
  assert.deepEqual(await fetchWellKnown("ok.example", w.fetch), { allotr: 1, account: ACC, payTo: [a], serviceName: "Hava", description: "Şehir hava durumu" });
  assert.equal(w.calls[0], "https://ok.example/.well-known/allotr.json");
  const cases: [unknown, RegExp][] = [
    [301, /HTTP 301/],
    [{ allotr: 2, account: ACC, payTo: [a] }, /"allotr": 1/],
    [{ allotr: 1, payTo: [a] }, /account/],
    [{ allotr: 1, account: ACC, payTo: [] }, /payTo/],
    [{ allotr: 1, account: ACC, payTo: ["0x12"] }, /payTo/],
    [{ allotr: 1, account: ACC, payTo: [a], serviceName: "x".repeat(81) }, /serviceName/],
  ];
  for (const [f, re] of cases) {
    w.files.set("k.example", f);
    await assert.rejects(fetchWellKnown("k.example", w.fetch), re);
  }
});

test("başvuru: dosya + her payTo'nun imzası → doğrulanmış; dosya/imza/hesap uyuşmazlıkları reddedilir", async () => {
  const { w, dir, proof } = setup();
  const pay = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  w.files.set("api.ornek.com", { allotr: 1, account: ACC, payTo: [pay.address], serviceName: "Ornek" });

  // payTo'yu başkası imzalamış
  await assert.rejects(dir.register(ACC, "api.ornek.com", [{ ...(await proof(other, "api.ornek.com", ACC, pay.address)) }]), /imzası doğrulanamadı/);
  // imza başka alan adı için
  await assert.rejects(dir.register(ACC, "api.ornek.com", [await proof(pay, "baska.com")]), /imzası doğrulanamadı/);
  // dosyadaki hesap farklı
  await assert.rejects(dir.register("acc-2", "api.ornek.com", [await proof(pay, "api.ornek.com", "acc-2")]), /bu hesap değil/);
  // payTo dosyada yok
  await assert.rejects(dir.register(ACC, "api.ornek.com", [await proof(other, "api.ornek.com")]), /payTo listesinde yok/);
  // süresi geçmiş imza
  await assert.rejects(dir.register(ACC, "api.ornek.com", [await proof(pay, "api.ornek.com", ACC, pay.address, 1n)]), /süresi geçersiz/);
  // dosya yok
  await assert.rejects(dir.register(ACC, "yok.example", [await proof(pay, "yok.example")]), /HTTP 404/);

  const e = await dir.register(ACC, "API.ornek.com", [await proof(pay, "api.ornek.com")]);
  assert.equal(e.status, "verified");
  assert.deepEqual(e.payTo, [pay.address]);
  assert.equal(e.serviceName, "Ornek");
  assert.equal(dir.store.get("api.ornek.com")?.account, ACC);
});

test("başvuru: alan adı tek hesaba bağlıdır (409); hesap başına sınır; payTo kümesi güncellemeyle değişir", async () => {
  const { w, dir, proof } = setup();
  const p1 = privateKeyToAccount(generatePrivateKey());
  const p2 = privateKeyToAccount(generatePrivateKey());
  w.files.set("a.example", { allotr: 1, account: ACC, payTo: [p1.address, p2.address] });
  await dir.register(ACC, "a.example", [await proof(p1, "a.example")]);
  // Başka hesap aynı alan adını (kendi dosyasıyla bile) alamaz
  w.files.set("a.example", { allotr: 1, account: "acc-2", payTo: [p1.address] });
  await assert.rejects(dir.register("acc-2", "a.example", [await proof(p1, "a.example", "acc-2")]), (e: DirectoryError) => e.status === 409);
  // Sahibi iki adresle günceller
  w.files.set("a.example", { allotr: 1, account: ACC, payTo: [p1.address, p2.address] });
  const e = await dir.register(ACC, "a.example", [await proof(p1, "a.example"), await proof(p2, "a.example")]);
  assert.equal(e.payTo.length, 2);
  await assert.rejects(dir.register(ACC, "a.example", [await proof(p1, "a.example"), await proof(p1, "a.example")]), /iki kez/);

  for (let i = 0; i < 9; i++) {
    w.files.set(`s${i}.example`, { allotr: 1, account: ACC, payTo: [p1.address] });
    await dir.register(ACC, `s${i}.example`, [await proof(p1, `s${i}.example`)]);
  }
  w.files.set("fazla.example", { allotr: 1, account: ACC, payTo: [p1.address] });
  await assert.rejects(dir.register(ACC, "fazla.example", [await proof(p1, "fazla.example")]), /en fazla 10/);
  dir.remove(ACC, "s0.example");
  assert.throws(() => dir.remove("acc-2", "a.example"), /kayıtlı değil/);
});

test("yeniden kontrol: 3 ardışık hata → askı (bildirim); dosya düzelince askı kalkar; payTo dosyadan silinirse hata", async () => {
  const { w, dir, proof, clock, notes } = setup();
  const p = privateKeyToAccount(generatePrivateKey());
  const file = { allotr: 1, account: ACC, payTo: [p.address], serviceName: "v1" };
  w.files.set("r.example", file);
  await dir.register(ACC, "r.example", [await proof(p, "r.example")]);

  // Zamanı gelmeden kontrol edilmez
  assert.equal((await dir.recheckDue()).length, 0);
  w.files.set("r.example", { ...file, serviceName: "v2" });
  clock.now += 24 * 3600;
  assert.equal((await dir.recheckDue())[0].serviceName, "v2"); // başarılı kontrol bilgileri tazeler

  w.files.set("r.example", { ...file, payTo: [privateKeyToAccount(generatePrivateKey()).address] }); // kayıtlı adres dosyada yok
  for (let i = 1; i <= 3; i++) {
    clock.now += 24 * 3600;
    const [e] = await dir.recheckDue();
    assert.equal(e.failCount, i);
    assert.equal(e.status, i < 3 ? "verified" : "suspended");
  }
  assert.match(dir.store.get("r.example")!.suspendedReason!, /payTo/);
  assert.deepEqual(notes, ["r.example:suspended"]);

  w.files.set("r.example", file);
  clock.now += 24 * 3600;
  const [back] = await dir.recheckDue();
  assert.equal(back.status, "verified");
  assert.equal(back.failCount, 0);
  assert.deepEqual(notes, ["r.example:suspended", "r.example:restored"]);
});

test("SQLite deposu: yaz/oku, payTo kümesi, arama (LIKE kaçışı), askıdakiler aramada yok, silince payTo da gider", async () => {
  const db = openMcpDatabase(":memory:");
  const s = db.directory;
  const a = privateKeyToAccount(generatePrivateKey()).address;
  const b = privateKeyToAccount(generatePrivateKey()).address;
  const base: SellerEntry = { domain: "hava.example", account: ACC, serviceName: "Hava 100%", description: "İzmir hava durumu", payTo: [a, b], status: "verified", verifiedAt: 10, checkedAt: 10, failCount: 0, suspendedReason: null };
  assert.equal(s.put(base), true);
  assert.equal(s.put({ ...base, account: "acc-2" }), false); // başka hesap üzerine yazamaz
  s.put({ ...base, domain: "kur.example", serviceName: "Döviz", description: "kur", payTo: [a], verifiedAt: 20 });
  s.put({ ...base, domain: "askida.example", serviceName: "Hava askı", status: "suspended", suspendedReason: "x", payTo: [b] });
  assert.deepEqual(s.get("hava.example")!.payTo.sort(), [a, b].sort());
  assert.deepEqual(s.search({ query: "hava", limit: 10 }).map((e) => e.domain), ["hava.example"]);
  assert.deepEqual(s.search({ query: "izmir", limit: 10 }).map((e) => e.domain), ["hava.example"]); // İ → i
  assert.deepEqual(s.search({ query: "DOVIZ", limit: 10 }).map((e) => e.domain), ["kur.example"]); // ö → o
  assert.deepEqual(s.search({ query: "100%", limit: 10 }).map((e) => e.domain), ["hava.example"]);
  assert.deepEqual(s.search({ query: "a%z", limit: 10 }).map((e) => e.domain), []); // % joker değil ("hava … izmir" joker olsa eşleşirdi)
  assert.deepEqual(s.search({ limit: 10 }).map((e) => e.domain), ["kur.example", "hava.example"]); // yeni önce, askıdaki yok
  s.put({ ...base, payTo: [b] });
  assert.deepEqual(s.get("hava.example")!.payTo, [b]);
  assert.equal(s.remove(ACC, "hava.example"), true);
  assert.equal(s.get("hava.example"), undefined);
  assert.equal(s.byAccount(ACC).length, 2);
});

test("herkese açık /directory: arama, tek alan adı (askıdaki de), hesap kimliği sızmaz, hız sınırı", async () => {
  const store = new MemoryDirectoryStore();
  const a = privateKeyToAccount(generatePrivateKey()).address;
  store.put({ domain: "hava.example", account: ACC, serviceName: "Hava", description: "d", payTo: [a], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  store.put({ domain: "kotu.example", account: ACC, serviceName: "K", description: "", payTo: [a], status: "suspended", verifiedAt: 1, checkedAt: 1, failCount: 3, suspendedReason: "x" });
  const { dir } = setup({ store });
  const app = new Hono();
  mountPublicDirectory(app, dir, { clientIp: () => "1.2.3.4", perMinute: 3, now: () => 100 });
  const list = (await (await app.request("/directory")).json()) as { sellers: Record<string, unknown>[] };
  assert.deepEqual(list.sellers.map((x) => x.domain), ["hava.example"]);
  assert.equal("account" in list.sellers[0], false);
  const one = (await (await app.request("/directory?domain=KOTU.example")).json()) as { sellers: { status: string }[] };
  assert.equal(one.sellers[0].status, "suspended");
  assert.equal((await app.request("/directory?query=hava")).status, 200);
  assert.equal((await app.request("/directory")).status, 429);
});

test("yerel MCP: dizin uzaktan okunur, alan adı sorgusu önbellekte; servis düşünce eski kopya, hiç yoksa hata", async () => {
  let up = true;
  let hits = 0;
  const clock = { now: 0 };
  const src = remoteDirectorySource({
    url: "https://app.allotr.example/directory",
    now: () => clock.now,
    fetch: (async (u: URL) => {
      hits++;
      if (!up) throw new Error("bağlantı yok");
      const d = u.searchParams.get("domain");
      return Response.json({ sellers: d === "hava.example" ? [{ domain: d, serviceName: "Hava", description: "", payTo: [], status: "verified", verifiedAt: 1 }] : [] });
    }) as typeof fetch,
  });
  assert.equal((await src.lookup("Hava.example"))?.domain, "hava.example");
  assert.equal(await src.lookup("yok.example"), undefined);
  await src.lookup("hava.example");
  assert.equal(hits, 2); // önbellekten
  up = false;
  clock.now += 7200;
  assert.equal((await src.lookup("hava.example"))?.domain, "hava.example"); // süresi geçmiş ama eski kopya
  await assert.rejects(src.lookup("hic.example"), /bağlantı yok/);
});

test("localDirectorySource: aramada sadece doğrulanmışlar, lookup büyük/küçük harfe duyarsız", async () => {
  const store = new MemoryDirectoryStore();
  store.put({ domain: "a.example", account: ACC, serviceName: "A", description: "", payTo: [], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  const src = localDirectorySource(store);
  assert.equal((await src.search(undefined, 10)).length, 1);
  assert.equal((await src.lookup("A.EXAMPLE"))?.domain, "a.example");
});
