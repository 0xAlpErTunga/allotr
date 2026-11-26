// Kara liste: ceza puanı, zaman penceresi, kademeli süreli yasak, elle kaldırma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Blocklist, describeBan } from "../src/index.ts";
import { JsonFileBlocklistStore } from "../src/node.ts";

const H = 3600;
const D = 24 * H;
const URL_ = "http://kotu.example/api";
const strike = { reason: "makbuzsuz tahsilat" };

function make(policy = {}) {
  let clock = 1_000_000;
  const bl = new Blocklist({ now: () => clock, policy });
  return { bl, advance: (s: number) => { clock += s; }, now: () => clock };
}

test("eşik altındaki puan yasak getirmez", async () => {
  const { bl } = make();
  const o = await bl.addStrike("host", "kotu.example", strike);
  assert.equal(o.banned, false);
  assert.equal(o.activeStrikes, 1);
  assert.equal(await bl.check(URL_), undefined);
});

test("pencere dışında kalan eski puanlar sayılmaz (hatalar unutulur)", async () => {
  const { bl, advance } = make();
  await bl.addStrike("host", "kotu.example", strike);
  advance(8 * D); // 7 günlük pencere geçti
  const o = await bl.addStrike("host", "kotu.example", strike);
  assert.equal(o.activeStrikes, 1);
  assert.equal(o.banned, false);
});

test("kademeli yasak: 24 saat → 7 gün → süresiz; her yasaktan sonra eşik yeniden dolmalı", async () => {
  const { bl, advance, now } = make();
  const twice = async () => {
    await bl.addStrike("host", "kotu.example", strike);
    return bl.addStrike("host", "kotu.example", strike);
  };

  let o = await twice();
  assert.equal(o.bannedUntil, now() + D);
  assert.ok(await bl.check(URL_));
  advance(D + 1);
  assert.equal(await bl.check(URL_), undefined); // yasak bitti

  // Yasakta tüketilen puanlar tekrar sayılmaz: tek yeni puan yetmez.
  assert.equal((await bl.addStrike("host", "kotu.example", strike)).banned, false);
  o = await bl.addStrike("host", "kotu.example", strike);
  assert.equal(o.bannedUntil, now() + 7 * D);
  advance(7 * D + 1);

  o = await twice();
  assert.equal(o.bannedUntil, -1); // süresiz
  advance(365 * D);
  assert.ok(await bl.check(URL_));
  assert.equal(describeBan(o.bannedUntil), "süresiz");
});

test("yasak sürerken gelen yeni puanlar yasağı uzatmaz, kanıt olarak kaydedilir", async () => {
  const { bl, now } = make({ threshold: 1 });
  const first = await bl.addStrike("host", "kotu.example", strike);
  const again = await bl.addStrike("host", "kotu.example", strike);
  assert.equal(again.banned, false);
  assert.equal(again.bannedUntil, first.bannedUntil);
  assert.equal(again.record.strikes.length, 2);
  assert.equal(first.bannedUntil, now() + D);
});

test("payTo adresi büyük/küçük harften bağımsız eşleşir", async () => {
  const { bl } = make({ threshold: 1 });
  await bl.addStrike("payTo", "0x152e00302964c464f09840c3558284343a17781d", strike);
  assert.ok(await bl.check("http://baska.example/x", "0x152E00302964c464f09840c3558284343a17781D"));
  assert.equal(await bl.check("http://baska.example/x", "0x0000000000000000000000000000000000000001"), undefined);
});

test("elle kaldırma yasağı bitirir ve puanları sıfırlar; geçmiş kanıt olarak kalır", async () => {
  const { bl } = make({ threshold: 1 });
  await bl.addStrike("host", "kotu.example", strike);
  assert.ok(await bl.check(URL_));
  assert.equal(await bl.remove("kotu.example"), true);
  assert.equal(await bl.check(URL_), undefined);
  const [r] = await bl.entries();
  assert.equal(r.strikes.length, 1);
  assert.equal(r.activeStrikes, 0);
  assert.equal(await bl.remove("kotu.example"), false); // zaten temiz
});

test("JSON dosya deposu: yasak yeniden başlatmada hatırlanır", async () => {
  const dir = await mkdtemp(join(tmpdir(), "allotr-bl-"));
  try {
    const path = join(dir, "blocklist.json");
    const a = new Blocklist({ store: new JsonFileBlocklistStore(path), now: () => 100, policy: { threshold: 1 } });
    await a.addStrike("host", "kotu.example", strike);
    const b = new Blocklist({ store: new JsonFileBlocklistStore(path), now: () => 200 });
    assert.ok(await b.check(URL_));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
