// Country rule (regions.ts) and the IP country file's failure handling. The file itself is DB-IP's; no test downloads it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import { MemoryKv } from "../src/store.ts";
import { REGION_REASONS, withRegionReason } from "@allotrxyz/shared";
import { BLOCKED_COUNTRIES, RegionGate, SELLER_GRACE_SECONDS } from "../src/regions.ts";
import { FALLBACK_URL, IpCountryFile, dbIpUrl } from "../src/ip-country.ts";

const DAY = 86_400;

test("country rule: the account's last visit decides about payments; sellers get a week", () => {
  let t = 1_800_000_000, country: string | null | undefined = "DE";
  const kv = new MemoryKv();
  const told: [string, number | null][] = [];
  const g = new RegionGate({ ip: { country: () => country }, kv: () => kv, now: () => t, sellerBlock: (a, from) => told.push([a, from]) });
  assert.equal(g.account("a"), "unknown"); // never seen in a browser since the rule exists
  assert.equal(g.seen("a", "x"), "ok");
  assert.equal(g.account("a"), "ok");
  assert.deepEqual(told.at(-1), ["a", null]);

  t += 3 * DAY;
  country = "TR";
  assert.equal(g.seen("a", "x"), "blocked");
  assert.equal(g.account("a"), "blocked");
  assert.deepEqual(told.at(-1), ["a", t - 3 * DAY + SELLER_GRACE_SECONDS]); // a week after the last visit from an allowed country
  t += 2 * DAY;
  g.seen("a", "x");
  assert.equal(told.at(-1)![1], t - 5 * DAY + SELLER_GRACE_SECONDS); // staying doesn't extend it

  country = undefined; // no file for a moment: what's known stays
  assert.equal(g.seen("a", "x"), "blocked");
  assert.throws(() => g.assert("x"), { code: "region_unavailable" });
  country = null; // an address without a country isn't refused
  assert.doesNotThrow(() => g.assert("x"));
  country = "DE";
  assert.equal(g.seen("a", "x"), "ok");
  assert.deepEqual(told.at(-1), ["a", null]);
});

test("country rule: the reason goes with the country, in every language", () => {
  let country: string | null | undefined = "TR";
  const kv = new MemoryKv();
  const g = new RegionGate({ ip: { country: () => country }, kv: () => kv });
  assert.equal(g.why("x"), "payments");
  assert.throws(() => g.assert("x"), { code: "region_blocked", params: { reason: "payments" } });
  g.seen("a", "x");
  country = undefined; // no file for a moment: the account's last country still says why
  assert.equal(g.why("x"), undefined);
  assert.equal(g.why("x", "a"), "payments");
  for (const [c, why] of [["EG", "ban"], ["CU", "sanctions"], ["DE", undefined], [null, undefined]] as const) {
    country = c;
    assert.equal(g.why("x"), why);
  }
  for (const [lang, texts] of Object.entries(REGION_REASONS) as [keyof typeof REGION_REASONS, Record<string, string>][])
    for (const why of new Set(Object.values(BLOCKED_COUNTRIES))) {
      assert.match(texts[why]!, /USDC/, `${lang} ${why}`);
      assert.ok(withRegionReason("No.", lang, "region_blocked", { reason: why }).endsWith(texts[why]!));
    }
  assert.equal(withRegionReason("No", "en", "region_blocked", { reason: "constructor" }), "No"); // a reason this build doesn't know
  assert.equal(withRegionReason("No", "en", "region_blocked"), "No");
  assert.equal(withRegionReason("No", "en", "bad_request", { reason: "payments" }), "No");
});

test("country rule: an exempt account (admin, demo seller) isn't blocked, everyone else still is", () => {
  let t = 1_800_000_000, exempt = false;
  const kvs: Record<string, MemoryKv> = { me: new MemoryKv(), other: new MemoryKv() };
  const told: [string, number | null][] = [];
  const g = new RegionGate({ ip: { country: () => "TR" }, kv: (a) => kvs[a]!, now: () => t, sellerBlock: (a, from) => told.push([a, from]), exempt: (a) => exempt && a === "me" });
  assert.equal(g.seen("me", "x"), "blocked");
  exempt = true; // made an admin: open at once, with the block on its seller keys taken back
  assert.equal(g.account("me"), "ok");
  assert.equal(g.seen("me", "x"), "ok");
  assert.deepEqual(told.at(-1), ["me", null]);
  const n = told.length;
  t += 60;
  g.seen("me", "x");
  assert.equal(told.length, n); // once, not on every request
  assert.doesNotThrow(() => g.assert("x", "me"));
  assert.throws(() => g.assert("x"), { code: "region_blocked" });
  assert.throws(() => g.assert("x", "other"), { code: "region_blocked" });
  assert.equal(g.seen("other", "x"), "blocked");
  exempt = false;
  assert.equal(g.account("me"), "blocked");
});

test("country rule: an unchanged country is written once a day, not on every request", () => {
  let t = 1_800_000_000, writes = 0;
  const kv = new MemoryKv();
  const set = kv.set.bind(kv);
  kv.set = (...a) => (writes++, set(...a));
  const g = new RegionGate({ ip: { country: () => "DE" }, kv: () => kv, now: () => t });
  for (let i = 0; i < 100; i++, t += 15) g.seen("a", "x");
  assert.equal(writes, 1);
  t += DAY;
  g.seen("a", "x");
  assert.equal(writes, 2);
});

test("IP country file: no file means 'can't tell'; a failed or wrong download is reported and retried after an hour", async () => {
  let t = Date.UTC(2026, 11, 5) / 1000, calls: string[] = [];
  const logs: string[] = [];
  const answers = [() => new Response("", { status: 404 }), () => new Response("", { status: 403 }), () => new Response(gzipSync(Buffer.from("not a database"))), () => new Response("nor this")];
  const f = new IpCountryFile({
    path: join(mkdtempSync(join(tmpdir(), "ipc-")), "c.mmdb"), now: () => t, log: (l) => logs.push(l),
    fetch: (async (u: string) => (calls.push(u), answers[calls.length - 1]!())) as unknown as typeof fetch,
  });
  assert.equal(f.country("8.8.8.8"), undefined);
  assert.equal(f.country("127.0.0.1"), null); // our own machine has no country: local work isn't blocked
  assert.equal(f.country("unknown"), null);
  await f.refresh();
  assert.match(logs.at(-1)!, /^!!! no IP country file.*HTTP 404; npm copy: HTTP 403/);
  await f.refresh();
  assert.equal(calls.length, 2); // not hammered
  t += 3601;
  await f.refresh();
  assert.equal(calls.length, 4);
  assert.equal(logs.length, 1); // reported once a day
  assert.equal(f.country("8.8.8.8"), undefined);
  assert.deepEqual([calls[1], calls[3]], [FALLBACK_URL, FALLBACK_URL]);
  assert.equal(calls[0], dbIpUrl(new Date(t * 1000)));
  assert.match(calls[0]!, /dbip-country-lite-2026-12\.mmdb\.gz$/);
});
