// Ortak itibar (T4): hesapların kara listelerinden bildirim, eşik (30 günde 5 farklı hesap), kendiliğinden kalkmama,
// itiraz, yönetici kararı (imzalı), herkese açık bayrak ucu; HTTP'de sahiplik ve yönetici kontrolleri.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BlockRecord } from "@allotr/client";
import { openMcpDatabase, type McpDatabase } from "../src/sqlite.ts";
import { REPORT_WINDOW_SECONDS } from "../src/reputation.ts";
import { MemoryDirectoryStore, SellerDirectory, localDirectorySource } from "../src/directory.ts";
import { mountPublicDirectory, mountReputationPanel } from "../src/directory-panel.ts";

const NOW = 1_800_000_000;
const PAY = privateKeyToAccount(generatePrivateKey()).address;

/** Hesabın kara listesine (host + payTo) kanıtlı makbuzsuz tahsilat puanı ekler (MCP'nin reconcile'ı gibi). */
async function strike(db: McpDatabase, account: string, host: string, at: number, payTo = PAY) {
  const st = db.storesFor(account).blocklist;
  const records = await st.load();
  for (const [kind, value] of [["host", host], ["payTo", payTo]] as const) {
    let r = records.find((x) => x.kind === kind && x.value === value);
    if (!r) records.push((r = { kind, value, strikes: [], countFrom: 0, banCount: 0, bannedUntil: null } satisfies BlockRecord));
    r.strikes.push({ at, reason: "makbuz alınmadı ama zincirde kullanılmış", evidence: { nonce: `0x${at.toString(16)}`, url: `https://${host}/api/x`, amount: "1000" } });
  }
  await st.save(records);
}

function setup() {
  const db = openMcpDatabase(":memory:");
  const clock = { now: NOW };
  const notified: string[] = [];
  const rep = db.reputation({ now: () => clock.now, notify: (f) => notified.push(`${f.kind}:${f.value}`) });
  return { db, rep, clock, notified };
}

test("eşik: 30 günde 5 FARKLI hesap; aynı hesabın puanları tek sayılır; eski puanlar ve yerel mod sayılmaz", async () => {
  const { db, rep, notified } = setup();
  for (let i = 0; i < 4; i++) await strike(db, `acc-${i}`, "kotu.example", NOW - 100);
  for (let i = 0; i < 5; i++) await strike(db, "acc-0", "kotu.example", NOW - 50); // aynı hesap
  await strike(db, "eski", "kotu.example", NOW - REPORT_WINDOW_SECONDS - 10); // pencere dışı
  await strike(db, "local", "kotu.example", NOW - 10); // yerel mod hesabı
  assert.deepEqual(rep.recompute(), []);
  assert.equal(rep.check("kotu.example").length, 0);

  await strike(db, "acc-4", "Kotu.Example", NOW - 10);
  const fresh = rep.recompute();
  assert.deepEqual(fresh.map((f) => `${f.kind}:${f.value}`).sort(), [`host:kotu.example`, `payTo:${PAY}`].sort());
  assert.deepEqual(notified.sort(), [`host:kotu.example`, `payTo:${PAY}`].sort());
  assert.equal(rep.get("host", "kotu.example")!.accounts, 5);
  assert.deepEqual(rep.check("KOTU.example").map((f) => f.kind), ["host"]);
  assert.deepEqual(rep.check("baska.example", PAY.toLowerCase()).map((f) => f.kind), ["payTo"]); // aynı adres başka sitede
  assert.equal(rep.recompute().length, 0); // tekrar bildirilmez
});

test("bildirim kendiliğinden kalkmaz; itiraz + yönetici kararı; kaldırılınca eski puanlar sayılmaz, yenileri yeniden bildirir", async () => {
  const { db, rep, clock } = setup();
  for (let i = 0; i < 5; i++) await strike(db, `acc-${i}`, "s.example", NOW - 10);
  rep.recompute();
  clock.now += REPORT_WINDOW_SECONDS + 100; // puanlar pencereden çıktı
  rep.recompute();
  assert.equal(rep.get("host", "s.example")!.status, "flagged");

  assert.throws(() => rep.appeal("sahip", "host", "s.example", "kısa"), /10–2000/);
  rep.appeal("sahip", "host", "s.example", "Sunucumuz 3 gün kesintideydi, düzelttik.");
  assert.equal(rep.list()[0].appealAccount, "sahip");
  assert.throws(() => rep.appeal("sahip", "host", "yok.example", "x".repeat(20)), /açık bir bildirim yok/);

  rep.decide("admin-1", "host", "s.example", "keep", "kanıtlar güçlü");
  let f = rep.get("host", "s.example")!;
  assert.equal(f.status, "flagged");
  assert.equal(f.note, "kanıtlar güçlü");
  assert.equal(f.appealText, null); // itiraz kapandı

  rep.decide("admin-1", "host", "s.example", "clear", "kesinti doğrulandı");
  f = rep.get("host", "s.example")!;
  assert.equal(f.status, "cleared");
  assert.equal(rep.check("s.example").length, 0);
  assert.throws(() => rep.decide("admin-1", "host", "s.example", "clear", ""), /açık bir bildirim yok/);

  // Kaldırmadan önceki puanlar bir daha sayılmaz (pencere içinde olsalar bile)
  for (let i = 0; i < 5; i++) await strike(db, `old-${i}`, "s.example", clock.now - 10);
  assert.equal(rep.recompute().length, 0);
  clock.now += 100;
  for (let i = 0; i < 5; i++) await strike(db, `new-${i}`, "s.example", clock.now);
  assert.equal(rep.recompute().filter((x) => x.kind === "host").length, 1);
  assert.equal(rep.evidence("host", "s.example").length, 5);
});

test("eşiğe yaklaşanlar listesi; bildirilmiş olan listede yok", async () => {
  const { db, rep } = setup();
  for (let i = 0; i < 3; i++) await strike(db, `a-${i}`, "yaklasan.example", NOW - 10, privateKeyToAccount(generatePrivateKey()).address);
  for (let i = 0; i < 5; i++) await strike(db, `b-${i}`, "bildirilen.example", NOW - 10, privateKeyToAccount(generatePrivateKey()).address);
  rep.recompute();
  const w = rep.watchlist();
  assert.equal(w[0].value, "yaklasan.example");
  assert.equal(w[0].accounts, 3);
  assert.ok(!w.some((x) => x.value === "bildirilen.example"));
});

test("HTTP: itiraz sadece dizinde kanıtlanmış alan adı için; yönetim uçları yönetici olmayana 404; karar imza ister; /directory/flags herkese açık", async () => {
  const { db, rep } = setup();
  for (let i = 0; i < 5; i++) await strike(db, `acc-${i}`, "satici.example", NOW - 10);
  rep.recompute();
  const store = new MemoryDirectoryStore();
  store.put({ domain: "satici.example", account: "sahip", serviceName: "S", description: "", payTo: [PAY], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  const dir = new SellerDirectory({ store, fetch: async () => new Response("", { status: 404 }), verify: async () => false });

  let who = "sahip";
  let signed: { action: string; message: Record<string, unknown> } | null = null;
  const app = new Hono();
  class E extends Error {
    status: number;
    constructor(m: string, s = 400) {
      super(m);
      this.status = s;
    }
  }
  const h = {
    session: () => ({ account: who }),
    body: async (c: { req: { json: () => Promise<unknown> } }) => (await c.req.json()) as Record<string, unknown>,
    fail: (c: { json: (b: unknown, s: number) => Response }, e: unknown) => c.json({ error: (e as Error).message }, (e as E).status ?? 500),
    error: (m: string, s?: number) => new E(m, s),
    deadlineOf: (v: unknown) => BigInt(v as string),
    linkedSigner: async (_a: string, action: string, message: Record<string, unknown>, signer: unknown) => {
      if (signer !== "0xadmin") throw new E("imzalayan cüzdan bu hesaba bağlı değil");
      signed = { action, message };
      return "0xadmin" as `0x${string}`;
    },
    wallets: () => [],
    log: () => {},
    now: () => NOW,
    chainDomain: {},
    isAdmin: (a: string) => a === "admin-1",
  };
  mountReputationPanel(app, h as never, dir, rep);
  mountPublicDirectory(app, dir, { clientIp: () => "1.1.1.1", reputation: rep, now: () => NOW });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // Başkası itiraz edemez
  who = "rakip";
  assert.equal((await post("/api/sellers/appeal", { kind: "host", value: "satici.example", text: "benim sitem değil ama itiraz" })).status, 403);
  who = "sahip";
  assert.equal((await post("/api/sellers/appeal", { kind: "host", value: "satici.example", text: "kesinti oldu, düzelttik" })).status, 200);
  assert.equal((await post("/api/sellers/appeal", { kind: "payTo", value: PAY, text: "aynı kesinti, adres bizim" })).status, 200);

  // Yönetim: sahip yönetici değil → 404
  assert.equal((await app.request("/api/admin/reputation")).status, 404);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "satici.example", decision: "clear", deadline: "1", signer: "0xadmin", signature: "0x" })).status, 404);
  who = "admin-1";
  const list = (await (await app.request("/api/admin/reputation")).json()) as { flagged: { value: string; appealText: string | null; evidence: unknown[]; seller: unknown }[] };
  const host = list.flagged.find((f) => f.value === "satici.example")!;
  assert.equal(host.appealText, "kesinti oldu, düzelttik");
  assert.equal(host.evidence.length, 5);
  assert.ok(host.seller);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "satici.example", decision: "clear", note: "ok", deadline: "1", signer: "0xbaska", signature: "0x" })).status, 400);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "satici.example", decision: "clear", note: "ok", deadline: "1", signer: "0xadmin", signature: "0x" })).status, 200);
  assert.deepEqual(signed, { action: "ReviewReport", message: { account: "admin-1", kind: "host", value: "satici.example", decision: "clear", note: "ok", deadline: 1n } });

  // Herkese açık bayraklar: host kalktı, payTo hâlâ bildirilmiş
  const flags = (await (await app.request(`/directory/flags?host=satici.example&payTo=${PAY}`)).json()) as { flags: { kind: string }[] };
  assert.deepEqual(flags.flags.map((f) => f.kind), ["payTo"]);
  assert.deepEqual(await localDirectorySource(store, rep).flags("satici.example", PAY).then((f) => f.map((x) => x.kind)), ["payTo"]);
});
