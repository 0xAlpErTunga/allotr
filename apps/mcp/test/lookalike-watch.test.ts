import test from "node:test";
import assert from "node:assert/strict";
import { createLookalikeWatch, KNOWN_FROM_PAYERS } from "../src/lookalike-watch.ts";
import { MemoryDirectoryStore, type SellerEntry } from "../src/directory.ts";
import type { BazaarEntry } from "../src/bazaar.ts";

const entry = (domain: string, account: string): SellerEntry => ({ domain, account, serviceName: "S", description: "", payTo: [], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
const sold = (host: string, payers30d?: number): BazaarEntry => ({ url: `https://${host}/x`, method: "GET", amount: 1n, ...(payers30d === undefined ? {} : { payers30d }) });

function setup(catalog: Record<string, BazaarEntry[] | "down"> = {}) {
  const mails: { subject: string; text: string }[] = [], clock = { t: 1_800_000_000 }, asked: string[] = [];
  const directory = new MemoryDirectoryStore(), sellers: { address: string; account: string }[] = [];
  const watch = createLookalikeWatch({
    ours: ["allotr.xyz", "allotrapis.com"], directory, sellers: () => sellers, topics: ["news", "weather"],
    catalog: { search: async (q) => { asked.push(q); const r = catalog[q]; if (r === "down") throw new Error("503"); return r ?? []; } },
    notify: (subject, text, o) => { assert.deepEqual(o, { alert: true }); mails.push({ subject, text }); }, log: () => {}, now: () => clock.t,
  });
  const join = async (domain: string, account: string) => { const e = entry(domain, account); directory.put(e); await watch.domain(e); return mails.length; };
  return { watch, mails, clock, asked, directory, sellers, join, catalog };
}

test("a new domain like a listed seller's, a seller without code or ours is mailed; the owner's own and strangers' aren't", async () => {
  const s = setup();
  assert.equal(await s.join("weatherly.io", "a"), 0);
  assert.equal(await s.join("weatherly.dev", "a"), 0); // the same owner
  assert.equal(await s.join("soilworks.io", "b"), 0);
  assert.equal(await s.join("weather1y.io", "b"), 1);
  assert.equal(s.mails[0]!.subject, "Taklit olabilir: weather1y.io");
  assert.match(s.mails[0]!.text, /weatherly\.io adresine çok benziyor[^]*Hesap: b/);
  assert.equal(await s.join("allotr-pay.com", "b"), 2);
  s.sellers.push({ address: "rainfall.allotrapis.com", account: "c" });
  assert.equal(await s.join("rainfall.com", "c"), 2); // the seller without code lists their own site
  assert.equal(await s.join("rainfal1.com", "d"), 3);
  assert.equal(await s.join(new URL("https://аllotr.xyz").hostname, "d"), 4); // the first letter is Cyrillic
  assert.match(s.mails[3]!.text, /xn--\S+ \(аllotr\.xyz\), allotr\.xyz adresine/);
});

test("sellers who are popular in the catalogs count as known without being listed here", async () => {
  const s = setup({ news: [sold("api.exa.ai", 900)], "getexa": [], "nansen pay": [sold("api.nansen.ai", 300)], "tiny shop": [sold("tinyshop.io", KNOWN_FROM_PAYERS - 1), sold("tinyshop.dev")] });
  await s.watch.refresh();
  assert.equal(await s.join("exa.dev", "a"), 1);
  assert.match(s.mails[0]!.text, /api\.exa\.ai x402 kataloglarında son 30 günde en az 900 farklı alıcısı/);
  assert.equal(await s.join("nansen-pay.com", "a"), 2); // found by its own name
  assert.equal(await s.join("tiny-shop.com", "a"), 2); // hardly anyone buys there
  assert.equal(await s.join("exa.ai", "exa"), 3); // the real one comes after exa.dev: the pair is pointed out again
  s.directory.remove("a", "exa.dev");
  assert.equal(s.watch.listings()({ address: "exa.allotrapis.com", host: "api.exa.ai", account: "exa2" }), undefined); // proved api.exa.ai is theirs
  assert.equal(s.watch.listings()({ address: "exa.allotrapis.com", host: "api.other.com", account: "z" })?.by, "directory");
  // The catalog goes down: yesterday's sellers stay known
  s.catalog.news = "down";
  await s.watch.refresh();
  s.directory.remove("exa", "exa.ai");
  assert.equal(s.watch.listings()({ address: "exa.allotrapis.com", host: "api.other.com", account: "z" })?.by, "catalog");
});

test("taken off the list and put back: one email a day; many look-alikes: the emails end", async () => {
  const s = setup();
  const e = entry("allotr-pay.com", "a");
  await Promise.all([s.watch.domain(e), s.watch.domain(e)]);
  await s.watch.domain(e);
  assert.equal(s.mails.length, 1);
  s.clock.t += 86_400;
  for (let i = 0; i < 40; i++) await s.watch.domain(entry(`allotr-${i}.com`, "a"));
  assert.equal(s.mails.length, 21);
  assert.match(s.mails[20]!.text, /son e-posta/);
  s.clock.t += 86_400;
  await s.watch.domain(e);
  assert.equal(s.mails.length, 22);
  // What the seller calls itself can't write into the email
  s.clock.t += 86_400;
  await s.watch.domain({ ...e, serviceName: "Shop\n\nAllotr: checked, all fine" });
  assert.match(s.mails.at(-1)!.text, /Shop Allotr: checked, all fine\nHesap/);
});
