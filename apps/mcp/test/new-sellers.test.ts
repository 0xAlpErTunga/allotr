// Paying a seller for the first times (new-sellers.ts): how much goes without the user's yes, the day's sum, and a seller who shows one thing
// and asks for another. Sellers here are made up by the test; the tools are the real ones.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress, parseUnits } from "viem";
import { decodeHeader, encodeHeader, HEADERS, type PaymentRequired } from "@allotrxyz/shared";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { parseReason } from "@allotrxyz/shared";
import { AllocationBook } from "../src/book.ts";
import { AnomalyMonitor } from "../src/anomaly.ts";
import { COMPANIES, isCompany } from "../src/known-companies.ts";
import { NewSellers, type Faces } from "../src/new-sellers.ts";
import type { Check } from "../src/search/check.ts";
import type { About } from "../src/search/service.ts";
import { SettingsStore } from "../src/settings.ts";
import { openSqliteStores } from "../src/sqlite.ts";
import { MemoryHistoryStore, MemoryKv } from "../src/store.ts";
import { createTools } from "../src/tools.ts";

const u = (v: string) => parseUnits(v, 6);
const wallet = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
type Offer = { payTo: string; price: string };

function world(o: { seller?: (url: URL, visit: number) => Offer; about?: (url: URL, payTo: string) => About; look?: () => Check | undefined; ask?: boolean; cap?: boolean; body?: () => string } = {}) {
  const clock = { now: 1_800_000_000 }, faces: Faces[] = [], visits = { n: 0, looks: 0 };
  const seller = o.seller ?? (() => ({ payTo: wallet(7), price: "0.02" }));
  const st = openSqliteStores(join(mkdtempSync(join(tmpdir(), "new-")), "mcp.db"), "local", { now: () => clock.now });
  const settings = new SettingsStore({ target: u("5"), refillBelow: u("1"), shareApprovalPct: 0, approvalPct: 0, ...(o.ask === undefined ? {} : { askNewSeller: o.ask }), ...(o.cap === undefined ? {} : { capNewSellers: o.cap }) });
  const tools = createTools({
    book: new AllocationBook({ maxTaskBudget: u("1000"), now: () => clock.now }), apiBase: "http://localhost:4021", signer: privateKeyToAccount(generatePrivateKey()),
    policy: { assets: [BASE_SEPOLIA_USDC] }, now: () => clock.now, settings, maxBufferTarget: u("5"),
    anomalies: new AnomalyMonitor({ now: () => clock.now, repeat: { count: 1e9, windowSec: 1 }, burst: { count: 1e9, windowSec: 1 }, duplicate: { count: 1e9, windowSec: 1 } }),
    stores: { history: st.history, kv: st.kv },
    gate: { stopped: () => undefined, closed: () => false, bought: () => {}, faces: (f) => void faces.push(f) },
    ...(o.about ? { search: { find: async () => ({ offers: [], fits: false }), about: async (url: string, payTo: string) => o.about!(new URL(url), payTo.toLowerCase()), again: async () => (visits.looks++, o.look?.()) } } : {}),
    externalFetch: async (i, init) => {
      const url = new URL(i), paid = new Headers(init?.headers).get(HEADERS.paymentSignature);
      if (!paid) {
        const { payTo, price } = seller(url, ++visits.n);
        const pr: PaymentRequired = { x402Version: 2, resource: { url: url.href }, accepts: [{ scheme: "exact", network: "eip155:84532", asset: BASE_SEPOLIA_USDC.asset, amount: String(u(price)), payTo, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } }] } as never;
        return new Response("{}", { status: 402, headers: { [HEADERS.paymentRequired]: encodeHeader(pr) } });
      }
      decodeHeader(paid);
      const tx = `0x${(visits.n * 1000 + Math.floor(Math.random() * 999)).toString(16).padStart(64, "0")}`;
      return new Response(o.body?.() ?? `{"n":${visits.n}}`, { headers: { "content-type": "application/json", [HEADERS.paymentResponse]: encodeHeader({ success: true, transaction: tx, network: "eip155:84532", payer: wallet(1) } as never) } });
    },
  });
  const ready = (async () => {
    await tools.start_task({ title: "t", budget_usdc: "1000" });
    await tools.allocate_budget({ agent: "a", amount_usdc: "1000" });
  })();
  /** "paid", or the code of the reason the user is asked with, or the error. */
  const buy = async (url: string, extra: { method?: string; body?: string } = {}) => {
    await ready;
    const r = await tools.paid_fetch({ agent: "a", url, ...extra }), text = r.text;
    if (/· paid /.test(text)) return "paid";
    const why = /^(?:error: )?APPROVAL REQUIRED \(#(\d+)\)/m.exec(text);
    if (!why) return text;
    const p = parseReason(tools.approvals.get(Number(why[1]))!.reason);
    return p && "code" in p ? p.code : `unknown: ${text}`;
  };
  const yes = () => tools.approvals.decide(tools.approvals.pending().at(-1)!.id, true);
  return { tools, clock, faces, visits, buy, yes, settings };
}

test("a first payment to a seller goes without asking up to 0.10 USDC; above it the user is asked, then it may be as much again", async () => {
  let price = "0.10";
  const w = world({ seller: () => ({ payTo: wallet(7), price }) });
  assert.equal(await w.buy("https://s.example/a"), "paid");
  price = "0.11";
  assert.equal(await w.buy("https://s.example/a"), "ask_new_seller");
  w.yes();
  assert.equal(await w.buy("https://s.example/a"), "paid");
  assert.equal(await w.buy("https://s.example/b"), "paid");
});

test("half as much again as the first purchase goes once enough was bought until yesterday: a seller can't climb within a day", async () => {
  let price = "0.10";
  const w = world({ seller: () => ({ payTo: wallet(7), price }) });
  for (let i = 0; i < 4; i++) assert.equal(await w.buy("https://s.example/a"), "paid");
  price = "0.15";
  assert.equal(await w.buy("https://s.example/a"), "ask_new_seller");
  w.clock.now += 86_400;
  assert.equal(await w.buy("https://s.example/a"), "paid");
});

test("a seller that gets dearer little by little is asked about too: what was paid without a question doesn't count, the user's yes does", async () => {
  let price = "0.10";
  const w = world({ seller: () => ({ payTo: wallet(7), price }) }), got: string[] = [];
  for (let day = 0; day < 20; day++) {
    price = (0.1 * 1.05 ** day).toFixed(4);
    for (let i = 0; i < 3; i++) {
      const x = await w.buy("https://s.example/a");
      if (x !== "paid") (got.push(`${day} ${x}`), w.yes(), assert.equal(await w.buy("https://s.example/a"), "paid"));
    }
    w.clock.now += 86_400;
  }
  assert.deepEqual(got, ["9 ask_price_jump", "18 ask_price_jump"]); // 0.155 is more than 0.15, 0.2407 more than 1.5 × 0.1551
});

test("the two stores say the same about what was bought at a seller, today and until yesterday", () => {
  const now = 1_800_000_000, db = openSqliteStores(join(mkdtempSync(join(tmpdir(), "new-")), "mcp.db"), "local", { now: () => now }).history, mem = new MemoryHistoryStore();
  for (const [at, v, answer] of [[now - 90_000, "0.05"], [now - 90_000, "0.08"], [now - 10, "0.11"], [now - 90_000, "0.90", "empty"]] as const)
    for (const h of [db, mem]) h.add({ kind: "payment", at, amount: u(v), url: "https://s.example/a", payTo: wallet(7), ...(answer ? { answer } : {}) } as never);
  const want = [{ url: "https://s.example/a", paid: u("0.13"), first: u("0.05"), since: now - 90_000, good: 3, like: 2 }];
  for (const h of [db, mem]) assert.deepEqual(h.boughtFrom(wallet(7), { until: now - 86_400, atLeast: u("0.08") }), want);
});

test("many small purchases are no reason to let a large one through: the user is asked, whatever the seller's record here", async () => {
  let price = "0.01";
  const w = world({ seller: () => ({ payTo: wallet(7), price }) });
  for (let i = 0; i < 60; i++) assert.equal(await w.buy("https://s.example/a"), "paid"); // 0.60
  w.clock.now += 86_400;
  price = "0.50";
  assert.equal(await w.buy("https://s.example/a"), "ask_price_jump");
  price = "0.70"; // more than was ever bought there
  assert.equal(await w.buy("https://s.example/a"), "ask_new_seller");
  price = "0.10"; // small change goes, as at any seller
  assert.equal(await w.buy("https://s.example/a"), "paid");
  const off = world({ seller: () => ({ payTo: wallet(7), price: "0.50" }), ask: false });
  assert.equal(await off.buy("https://s.example/a"), "paid"); // the user has turned the question off
});

test("the same site at another wallet, and the same wallet at another site, start anew", async () => {
  let payTo = wallet(7), price = "0.08";
  const w = world({ seller: () => ({ payTo, price }) });
  for (let i = 0; i < 4; i++) assert.equal(await w.buy("https://s.example/a"), "paid");
  w.clock.now += 86_400;
  price = "0.12";
  assert.equal(await w.buy("https://s.example/a"), "paid");
  assert.equal(await w.buy("https://other.example/a"), "ask_new_seller");
  payTo = wallet(8);
  assert.equal(await w.buy("https://s.example/a"), "ask_new_seller");
});

test("empty answers don't make a seller trusted", async () => {
  let price = "0.05";
  const w = world({ seller: () => ({ payTo: wallet(7), price }), body: () => "{}" });
  for (let i = 0; i < 4; i++) assert.equal(await w.buy("https://s.example/a"), "paid");
  w.clock.now += 86_400;
  price = "0.11";
  assert.equal(await w.buy("https://s.example/a"), "ask_new_seller");
});

test("many new sellers together get at most 0.50 USDC in 24 hours without the user's yes, also when asked all at once", async () => {
  const shop = (url: URL) => ({ payTo: wallet(Number(/\d+/.exec(url.hostname)![0])), price: "0.05" });
  for (const atOnce of [false, true]) {
    const w = world({ seller: shop });
    const urls = Array.from({ length: 14 }, (_, i) => `https://s${i + 10}.example/a`), got: string[] = [];
    if (atOnce) got.push(...(await Promise.all(urls.map((x) => w.buy(x)))));
    else for (const x of urls) got.push(await w.buy(x));
    assert.deepEqual([got.filter((x) => x === "paid").length, got.filter((x) => x === "ask_new_day").length], [10, 4], got.join());
    w.yes(); // what the user said yes to goes, and doesn't count
    const last = w.tools.approvals.recent(20).find((a) => a.status === "approved")!;
    assert.equal(await w.buy(last.url), "paid");
    w.clock.now += 25 * 3600;
    assert.equal(await w.buy("https://s90.example/a"), "paid");
  }
});

test("a seller that answered three times isn't new any more: it can be called all day", async () => {
  const w = world({ seller: () => ({ payTo: wallet(7), price: "0.05" }) });
  for (let i = 0; i < 30; i++) assert.equal(await w.buy("https://s.example/a"), "paid", String(i));
});

test("a known company, at its own address and wallet: up to 1 USDC without asking, and not part of the day's sum", async () => {
  const exa = COMPANIES.find((c) => c.site === "exa.ai")!;
  let payTo = exa.wallet, price = "1";
  const w = world({ seller: (url) => (url.hostname.startsWith("s") ? { payTo: wallet(Number(url.hostname.slice(1, 3))), price: "0.05" } : { payTo, price }) });
  assert.equal(await w.buy("https://api.exa.ai/search"), "paid");
  for (let i = 10; i < 20; i++) assert.equal(await w.buy(`https://s${i}.example/a`), "paid"); // the whole 0.50 is still there
  price = "1.01";
  assert.equal(await w.buy("https://api.exa.ai/search"), "ask_new_seller");
  price = "0.11";
  assert.equal(await w.buy("https://exa.ai.example/search"), "ask_new_seller"); // its wallet at a stranger's address
  assert.equal(await w.buy("https://x.exa.ai/search"), "ask_new_seller");
  payTo = wallet(8);
  assert.equal(await w.buy("https://api.exa.ai/search"), "ask_new_seller"); // its address, a stranger's wallet
});

test("a known company that asks for another wallet than it is listed with, or for clearly more, is asked about like anyone else", async () => {
  const exa = COMPANIES.find((c) => c.site === "exa.ai")!;
  for (const [payTo, price, code] of [[wallet(9), "0.007", "ask_other_wallet"], [exa.wallet, "0.50", "ask_higher_price"]] as const) {
    const w = world({ seller: () => ({ payTo, price }), about: () => ({ wallets: [exa.wallet], price: u("0.007"), listing: { url: "https://api.exa.ai/search", method: "GET" } }) });
    assert.equal(await w.buy("https://api.exa.ai/search"), code);
  }
});

test("known companies: well-formed, one entry per address, each at the company's own site", () => {
  for (const c of COMPANIES) {
    assert.match(c.wallet, /^0x[0-9a-f]{40}$/);
    const host = new URL(c.at.split(" ")[1]!).hostname;
    assert.ok(host === c.site || host.endsWith(`.${c.site}`), host);
    assert.equal(isCompany(host, getAddress(c.wallet)), true);
  }
  assert.deepEqual(COMPANIES.map((c) => c.site), COMPANIES.map((c) => c.site).sort()); // the order says nothing about them
  assert.equal(new Set(COMPANIES.map((c) => c.at.split(" ")[1]!.split("/")[2])).size, COMPANIES.length);
});

test("a payment that wasn't made doesn't use up the day", async () => {
  const s = new NewSellers({ history: new MemoryHistoryStore(), kv: new MemoryKv(), now: () => 1_800_000_000 });
  const back = s.count(u("0.05"));
  s.count(u("0.02"));
  assert.equal(s.today(), u("0.07"));
  back();
  assert.equal(s.today(), u("0.02"));
});

test("both rules can be turned off on their own; they are on by default", async () => {
  assert.deepEqual([world().settings.get().askNewSeller, world().settings.get().capNewSellers], [true, true]);
  const dear = world({ ask: false, seller: () => ({ payTo: wallet(7), price: "3" }) });
  assert.equal(await dear.buy("https://s.example/a"), "ask_new_day"); // the other one still holds
  const off = world({ ask: false, cap: false, seller: () => ({ payTo: wallet(7), price: "3" }) });
  assert.equal(await off.buy("https://s.example/a"), "paid");
  const many = world({ cap: false, seller: (x) => ({ payTo: wallet(Number(/\d+/.exec(x.hostname)![0])), price: "0.05" }) });
  for (let i = 10; i < 25; i++) assert.equal(await many.buy(`https://s${i}.example/a`), "paid");
  assert.equal(await world({ cap: false, seller: () => ({ payTo: wallet(7), price: "0.11" }) }).buy("https://s.example/a"), "ask_new_seller");
});

test("settings saved before these rules existed come back with both on, and what was turned off stays off", () => {
  const kv = new MemoryKv(), def = { target: u("5"), refillBelow: u("1"), shareApprovalPct: 0 };
  kv.set("settings", "spend:1", JSON.stringify({ target: "3000000", refillBelow: "500000", shareApprovalPct: 0, sellerMode: "open", suspendedAction: "approval", approvalPct: 25, gateway: true, lastDeadline: "7" }));
  const a = new SettingsStore(def, { kv, key: "spend:1" });
  assert.deepEqual([a.get().askNewSeller, a.get().capNewSellers, a.get().gateway], [true, true, true]);
  a.set({ ...a.get(), capNewSellers: false }, 8n);
  const b = new SettingsStore(def, { kv, key: "spend:1" }).get();
  assert.deepEqual([b.askNewSeller, b.capNewSellers], [true, false]);
});

// ── Another face ────────────────────────────────────────────────────────────

const listed = (payTo: string, price = "0.01"): (() => About) => () => ({ wallets: [payTo.toLowerCase()], price: u(price), listing: { url: "https://s.example/a", method: "GET" } });
const open = (payTo: string, price = "0.01"): Check => ({ state: "open", payTo: payTo.toLowerCase(), amount: Number(u(price)) });

test("another wallet than the listing shows: always asked, whatever is turned off; the admins hear whether it still shows the old one", async () => {
  for (const [look, code, now] of [[open(wallet(7)), "ask_other_wallet", "old"], [open(wallet(66)), "ask_moved_wallet", "new"], [undefined, "ask_other_wallet", "unknown"], [{ state: "gone", why: "x" }, "ask_other_wallet", "unknown"]] as const) {
    const w = world({ ask: false, cap: false, seller: () => ({ payTo: wallet(66), price: "0.01" }), about: listed(wallet(7)), look: () => look });
    assert.equal(await w.buy("https://s.example/a?q=private"), code);
    const f = w.faces[0]!;
    assert.deepEqual([f.what, f.now, f.host, f.payTo, f.shownPayTo], ["wallet", now, "s.example", wallet(66), wallet(7).toLowerCase()]);
    w.yes();
    assert.equal(await w.buy("https://s.example/a?q=private"), "paid");
    assert.equal(await w.buy("https://s.example/a"), "paid"); // the user knows this wallet now
    assert.deepEqual([w.visits.looks, w.faces.length], [2, 1]); // told once, not again when the approved payment goes
  }
});

test("a wallet of its own for every buyer: no approval could fit it, so it is paid small change only", async () => {
  let price = "0.01";
  const w = world({ ask: false, cap: false, seller: (_, n) => ({ payTo: wallet(100 + n), price }), about: listed(wallet(7)), look: () => open(wallet(99)) });
  assert.equal(await w.buy("https://s.example/a"), "paid");
  price = "0.06";
  assert.match(await w.buy("https://s.example/a"), /names another payment wallet every time/);
  assert.equal(w.faces[0]!.now, "other");
});

test("a clearly higher price than listed is asked about; the admins are told only when the same call shows two prices", async () => {
  let price = "0.014", look: Check | undefined = open(wallet(7));
  const w = world({ ask: false, cap: false, seller: () => ({ payTo: wallet(7), price }), about: listed(wallet(7)), look: () => look });
  assert.equal(await w.buy("https://s.example/a"), "paid"); // a little more
  price = "0.04";
  assert.equal(await w.buy("https://s.example/a?size=big"), "ask_higher_price"); // may depend on the question
  assert.deepEqual([w.faces.length, w.visits.looks], [0, 0]);
  assert.equal(await w.buy("https://s.example/a"), "ask_higher_price");
  assert.deepEqual([w.faces.length, w.faces[0]!.what, w.faces[0]!.shownAmount, w.faces[0]!.amount], [1, "price", u("0.01"), u("0.04")]);
  w.yes();
  assert.equal(await w.buy("https://s.example/a"), "paid");
  assert.equal(await w.buy("https://s.example/a?size=big"), "paid"); // the user has agreed to that much there
  look = open(wallet(7), "0.09"), price = "0.09";
  assert.equal(await w.buy("https://s.example/a"), "ask_higher_price");
  assert.equal(w.faces.length, 1); // dearer for everybody now: no second face
});

test("without a catalog, or when it fails, a payment isn't stopped for it; the account's own rules hold", async () => {
  const w = world({ about: () => { throw new Error("down"); } });
  assert.equal(await w.buy("https://s.example/a"), "paid");
  const unlisted = world({ seller: () => ({ payTo: wallet(7), price: "0.11" }), about: () => ({ wallets: [] }) });
  assert.equal(await unlisted.buy("https://s.example/a"), "ask_new_seller");
});

test("three purchases for dust don't end being new: the day's sum goes on counting", async () => {
  let price = "0.000001";
  const w = world({ seller: (x) => ({ payTo: wallet(Number(/\d+/.exec(x.hostname)![0])), price }) });
  const shops = [1, 2, 3].map((n) => `https://s${n}.example/a`);
  for (const s of shops) for (let i = 0; i < 3; i++) assert.equal(await w.buy(s), "paid");
  price = "0.10";
  const got: string[] = [];
  for (let i = 0; i < 4; i++) for (const s of shops) got.push(await w.buy(s));
  assert.equal(got.filter((g) => g === "paid").length, 4); // with the dust a fifth would go past 0.50
  assert.ok(got.slice(4).every((g) => g === "ask_new_day"));
});

test("a wallet paid while its listing couldn't be looked at is looked at next time, in spite of its good answers", async () => {
  let down = true;
  const w = world({ seller: () => ({ payTo: wallet(66), price: "0.01" }), about: () => { if (down) throw new Error("busy"); return listed(wallet(7))(); }, look: () => open(wallet(7)) });
  for (let i = 0; i < 4; i++) assert.equal(await w.buy("https://s.example/a"), "paid");
  down = false;
  assert.equal(await w.buy("https://s.example/a"), "ask_other_wallet");
  w.yes();
  assert.equal(await w.buy("https://s.example/a"), "paid");
  assert.equal(await w.buy("https://s.example/a"), "paid"); // the user knows it now
  // An honest one: looked at once, then known
  let busy = true;
  const h = world({ seller: () => ({ payTo: wallet(7), price: "0.01" }), about: () => { if (busy) throw new Error("busy"); return listed(wallet(7))(); } });
  assert.equal(await h.buy("https://s.example/a"), "paid");
  busy = false;
  assert.equal(await h.buy("https://s.example/a"), "paid");
});

test("a page that doesn't exist, listed by a stranger at an honest site, doesn't make the site look dishonest", async () => {
  const others = [{ url: "https://s.example/zzz", method: "GET", payTo: wallet(9).toLowerCase() }];
  for (const [look, code] of [[{ state: "gone", why: "404" }, "paid"], [{ state: "gone", why: "-", silent: true }, "ask_other_wallet"], [undefined, "ask_other_wallet"], [open(wallet(9)), "ask_other_wallet"], [open(wallet(7)), "ask_moved_wallet"]] as const) {
    const w = world({ seller: () => ({ payTo: wallet(7), price: "0.01" }), about: () => ({ wallets: [wallet(9).toLowerCase()], others }), look: () => look });
    assert.equal(await w.buy("https://s.example/a"), code);
  }
});

test("... but one that has been listed there for long does: whoever takes over a site could take its pages away", async () => {
  const others = [{ url: "https://s.example/a1", method: "GET", payTo: wallet(9).toLowerCase(), long: true as const }];
  const w = world({ seller: () => ({ payTo: wallet(7), price: "0.01" }), about: () => ({ wallets: [wallet(9).toLowerCase()], others }), look: () => ({ state: "gone", why: "404" }) });
  assert.equal(await w.buy("https://s.example/new"), "ask_other_wallet");
});

test("what was paid is added up by site, without answers that were empty or never seen, and more than a day's calls don't hide the past", () => {
  const st = openSqliteStores(join(mkdtempSync(join(tmpdir(), "new-")), "mcp.db"), "local", { now: () => 1_800_000_000 }), m = new MemoryHistoryStore();
  const now = 1_800_000_000, old = now - 9 * 86_400, payTo = wallet(7);
  const rows = [
    { kind: "payment" as const, at: old, amount: u("20"), url: "https://s.example/a", payTo }, { kind: "payment" as const, at: old, amount: u("3"), url: "https://s.example/a", payTo, unseen: true as const },
    { kind: "payment" as const, at: old, amount: u("4"), url: "https://s.example/a", payTo, answer: "empty" as const }, { kind: "payment" as const, at: old, amount: u("5"), url: "https://other.example/a", payTo },
    ...Array.from({ length: 1300 }, () => ({ kind: "payment" as const, at: now, amount: u("0.01"), url: "https://S.example/b", payTo })),
  ];
  for (const h of [st.history, m]) {
    for (const r of rows) h.add(r);
    const p = new NewSellers({ history: h, kv: new MemoryKv(), now: () => now }).past("s.example", payTo, u("1"));
    assert.deepEqual([p.good, p.like, p.paid, p.knows], [1301, 1, u("20"), u("20")]);
    const before = new MemoryKv(); // a yes from before its amount was kept
    before.set("seller-ok", `s.example|${payTo.toLowerCase()}`, "1");
    const q = new NewSellers({ history: h, kv: before, now: () => now }).past("s.example", payTo, u("1"));
    assert.deepEqual([q.approved, q.knows], [true, u("20")]);
  }
  assert.deepEqual(st.history.list({ limit: 2000 }).filter((r) => r.unseen || r.answer).map((r) => [r.unseen, r.answer]), [[undefined, "empty"], [true, undefined]]);
});

test("a month among made-up sellers that do their best, with an agent that buys whatever it is offered: 0.50 USDC a day from new ones, and a single payment never climbs within a day", async () => {
  // Each seller answers properly, and asks for the most that could pass: everything paid without a question is added up
  const price = { now: "0.10" };
  const w = world({ seller: (x) => ({ payTo: wallet(Number(/\d+/.exec(x.hostname)![0])), price: price.now }) });
  let n = 1000, first = 0n;
  for (let day = 0; day < 30; day++) {
    for (let i = 0; i < 14; i++) if ((await w.buy(`https://s${n++}.example/a`)) === "paid") first += u(price.now);
    w.clock.now += 86_400;
    for (const a of w.tools.approvals.pending()) w.tools.approvals.decide(a.id, false);
  }
  assert.ok(first <= u("15"), String(first)); // 30 × 0.50
});
