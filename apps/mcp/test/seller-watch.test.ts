// Sellers from outside (seller-watch.ts, seller-report.ts): what an admin is told, what is never closed by itself, who bought, and the text
// for the authorities. The words here are made up: the list isn't in the repository.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SellerBlocks, type BlockTarget } from "@allotrxyz/facilitator-app/billing";
import type { BazaarEntry } from "../src/bazaar.ts";
import { LIMITS } from "../src/guard-limits.ts";
import { openMcpDatabase } from "../src/sqlite.ts";
import { useWords } from "@allotrxyz/sell-proxy/scan";
import { createHostLookup, partyOf, reportText, reportTo } from "../src/seller-report.ts";
import { SellerWatch, openCatalog, openDirectory } from "../src/seller-watch.ts";

useWords({ urgent: ["kirmizi bayrak"], other: [] });

const T0 = 1_800_000_000, DAY = 86_400;
const A = `0x${"ab".repeat(20)}`, B = `0x${"cd".repeat(20)}`;
const MOST = LIMITS.sellers;
const WHY = "sells what is illegal";

function world() {
  const path = join(mkdtempSync(join(tmpdir(), "watch-")), "mcp.db"), clock = { t: T0 }, now = () => clock.t;
  const db = openMcpDatabase(path, { now }), blocks = new SellerBlocks(new DatabaseSync(":memory:"), now);
  const mails: { subject: string; text: string; urgent: boolean }[] = [], logs: string[] = [];
  const make = () => new SellerWatch({ db: new DatabaseSync(path), blocks, notify: (subject, text, o) => mails.push({ subject, text, urgent: !!o?.urgent }), log: (l) => logs.push(l), ours: ["allotr.xyz", "allotrapis.com"], now });
  const watch = make();
  const pay = (account: string, url: string, payTo: string, o: { amount?: bigint; at?: number; taskId?: string } = {}) =>
    db.storesFor(account).history.add({ kind: "payment", at: o.at ?? clock.t, amount: o.amount ?? 1_000n, url, payTo, source: "spend:1", tx: `0x${Math.random().toString(16).slice(2)}`, ...(o.taskId ? { taskId: o.taskId } : {}) } as never);
  const close = (...targets: BlockTarget[]) => blocks.add("admin", WHY, targets);
  return { db, path, blocks, mails, logs, watch, make, clock, pay, close };
}

test("a closed seller that comes back with the old wallet at a new site, or a new wallet at the old site, is reported once and not closed", () => {
  const w = world();
  w.close({ kind: "host", value: "evil.example" }, { kind: "payTo", value: A });
  w.watch.seen({ host: "fresh.example", name: "Fresh", payTo: [A] });
  w.watch.seen({ host: "shop.evil.example", payTo: [B] });
  w.clock.t += DAY;
  w.make().seen({ host: "fresh.example", name: "Fresh too", payTo: [A] }); // also after a restart
  assert.equal(w.mails.length, 2);
  assert.deepEqual(w.watch.findings().map((f) => [f.host, f.rule]).sort(), [["fresh.example", "linked"], ["shop.evil.example", "linked"]]);
  assert.match(w.mails[0]!.text, /kendiliğinden kapatılmadı/);
  assert.equal(w.watch.closed("fresh.example"), undefined); // anyone can write somebody else's address on their page
  assert.ok(w.watch.closed("fresh.example", A));
});

test("a file instead of the promised data is reported; a promise of files, an unknown seller, and our own sites aren't", () => {
  const w = world();
  w.watch.seen({ host: "data.example", name: "Prices", text: "Daily prices", output: "json", payTo: [A] });
  w.watch.seen({ host: "pics.example", name: "Drawings", text: "Makes an image", output: "json", payTo: [A] });
  for (const host of ["data.example", "pics.example", "nobody-knows.example", "shop.allotrapis.com"]) w.watch.bought({ host, payTo: A, type: "image", bytes: 9 });
  w.watch.bought({ host: "data.example", payTo: A, type: "video", bytes: 9 });
  assert.deepEqual(w.watch.findings().map((f) => [f.host, f.rule]), [["data.example", "kind"]]);
  assert.equal(w.mails.length, 1);
  assert.deepEqual(w.watch.known("data.example")!.kinds, { image: 1, video: 1 });
  assert.equal(w.watch.known("shop.allotrapis.com"), undefined);
});

test("a seller that asks a buyer for another wallet or more than it shows: one email per site, and nothing about the buyer is kept", () => {
  const w = world();
  const f = { host: "two.example", payTo: B, amount: 10_000n, shownPayTo: A, shownAmount: 10_000n, what: "wallet", now: "old" } as const;
  w.watch.faces(f);
  w.watch.faces(f);
  w.watch.faces({ ...f, host: "dear.example", what: "price", payTo: A, amount: 40_000n });
  w.watch.faces({ ...f, host: "many.example", now: "other" });
  w.watch.faces({ ...f, host: "shop.allotrapis.com" }); // ours
  assert.deepEqual(w.watch.findings().map((x) => `${x.host} ${x.rule}`).sort(), ["dear.example faces", "many.example faces", "two.example faces"]);
  assert.equal(w.mails.length, 3);
  assert.match(w.mails[0]!.subject, /alıcıya başka/);
  assert.match(w.mails[0]!.text, new RegExp(`${A} and asked a buyer to pay ${B}; asked again without a buyer, it still shows the old one`));
  assert.ok(w.watch.findings().some((x) => x.detail === "it shows 0.01 USDC and asked a buyer for 0.04 USDC"));
  w.watch.dismiss(w.watch.findings().find((x) => x.host === "two.example")!.id, "ann");
  w.watch.faces(f);
  assert.equal(w.mails.length, 3); // looked at: the same thing isn't told again
});

test("a catalog full of bait can't fill the mailbox: so many emails a day, the rest is on the page", () => {
  const w = world();
  w.close({ kind: "payTo", value: A });
  for (let i = 0; i < MOST.mails + 25; i++) w.watch.seen({ host: `s${i}.example`, payTo: [A] });
  assert.equal(w.mails.length, MOST.mails);
  assert.match(w.mails.at(-1)!.text, /son e-posta/);
  assert.equal(w.watch.findings().length, MOST.mails + 25);
  w.clock.t += DAY;
  w.watch.seen({ host: "next.example", payTo: [A] });
  assert.equal(w.mails.length, MOST.mails + 1);
});

test("dismissed stays dismissed, and a block settles what was found about that seller", () => {
  const w = world();
  w.close({ kind: "payTo", value: A });
  for (const h of ["one.example", "two.example"]) w.watch.seen({ host: h, payTo: [A] });
  const one = w.watch.findings().find((f) => f.host === "one.example")!;
  assert.equal(w.watch.dismiss(one.id, "ann"), true);
  assert.equal(w.watch.dismiss(one.id, "ann"), false);
  w.make().seen({ host: "one.example", name: "Another text", payTo: [A] });
  assert.deepEqual(w.watch.findings().map((f) => f.host), ["two.example"]);
  w.watch.settled([{ kind: "host", value: "two.example" }], "ann");
  assert.equal(w.watch.findings().length, 0);
  assert.equal(w.watch.findings("blocked")[0]!.by, "ann");
});

test("who bought: by site and by address, sums per account, nobody whose address only mentions the name", async () => {
  const w = world();
  for (const id of ["acc1", "acc2", "acc3", "acc4", "deleted-9"]) w.db.accounts.create({ id });
  w.pay("acc1", "https://evil.example/a?x=1", A, { amount: 5_000n, at: T0 - 100, taskId: "t1" });
  w.pay("acc1", "https://www.evil.example/a", A, { amount: 7_000n, taskId: "t2" });
  w.pay("acc2", "https://renamed.example/b", A.toUpperCase().replace("0X", "0x"));
  w.pay("acc3", "https://honest.example/?next=evil.example", B);
  w.pay("acc4", "https://notevil.example/", B);
  w.pay("deleted-9", "https://evil.example/a", A);
  const by = async (t: BlockTarget[]) => (await w.watch.buyers(t)).map((b) => b.account).sort();
  assert.deepEqual(await by([{ kind: "host", value: "evil.example" }]), ["acc1", "deleted-9"]);
  assert.deepEqual(await by([{ kind: "host", value: "evil.example" }, { kind: "payTo", value: A }]), ["acc1", "acc2", "deleted-9"]);
  const [one] = await w.watch.buyers([{ kind: "host", value: "evil.example" }]);
  assert.deepEqual([one!.account, one!.payments, one!.total, one!.tasks, one!.firstAt, one!.deleted, one!.urls.length], ["acc1", 2, "12000", 2, T0 - 100, false, 2]);
  assert.deepEqual(await w.watch.buyers([{ kind: "account", value: "x" }]), []);
});

const entry = (url: string, payTo?: string): BazaarEntry => ({ url, ...(payTo ? { payTo } : {}), description: "x" }) as never;

test("lists: closed sellers are gone from searches, everything else stays as it was; a broken watch hides nothing and breaks nothing", async () => {
  const w = world();
  const catalog = openCatalog({ search: async () => [entry("https://good.example/a", B), entry("https://evil.example/a", B), entry("https://new.example/a", A)] }, () => w.watch);
  assert.equal((await catalog.search("x", 9)).length, 3);
  w.close({ kind: "host", value: "evil.example" }, { kind: "payTo", value: A });
  assert.deepEqual((await catalog.search("x", 9)).map((e) => e.url), ["https://good.example/a"]);
  assert.ok(w.watch.known("good.example"));
  assert.equal((await openCatalog({ search: async () => [entry("https://evil.example/a")] }, () => undefined).search("x", 9)).length, 1);

  const seller = (domain: string, payTo: string) => ({ domain, account: "a", payTo: [payTo], serviceName: domain, description: "", status: "verified", verifiedAt: T0, checkedAt: T0 }) as never;
  const inner = { search: () => [seller("good.example", B), seller("evil.example", B), seller("other.example", A)], get: () => seller("evil.example", B), put: () => true } as never;
  const dir = openDirectory(inner, () => w.watch);
  assert.deepEqual(dir.search({} as never).map((e) => e.domain), ["good.example"]);
  assert.equal(dir.search({ limit: 9, includeClosed: true }).length, 3); // the Admin page
  assert.ok(dir.get("evil.example"));
  assert.equal(dir.put(seller("put.example", B)), true);
  assert.ok(w.watch.known("put.example"));

  w.watch.safely(() => { throw new Error("disk full"); });
  assert.match(w.logs.at(-1)!, /disk full/);
});

// ── Reporting ───────────────────────────────────────────────────────────

const vcard = (fn: string, email?: string) => ["vcard", [["fn", {}, "text", fn], ...(email ? [["email", {}, "text", email]] : [])]];
const IP = { name: "HETZNER-DC", entities: [{ roles: ["registrant"], entities: [{ roles: ["abuse"], vcardArray: vcard("Abuse Team", "abuse@host.example") }] }] };
const NAME = { events: [{ eventAction: "registration", eventDate: "2026-12-20T10:00:00Z" }], entities: [{ roles: ["registrar"], vcardArray: vcard("Some Registrar"), entities: [{ roles: ["abuse"], vcardArray: vcard("x", "abuse@registrar.example") }] }] };

test("lookup: only the public registers are asked, never the site; who hosts it, who sold the name, since when", async () => {
  const asked: string[] = [];
  const look = createHostLookup({
    resolve: async () => ["203.0.113.9"],
    fetch: (async (url: string, init: RequestInit) => {
      asked.push(url);
      assert.equal(init.redirect, "manual");
      if (url.startsWith("https://rdap.org/ip/")) return new Response(null, { status: 302, headers: { location: "https://rdap.db.example/ip/203.0.113.9" } });
      return Response.json(url.includes("/ip/") ? IP : NAME);
    }) as typeof fetch,
  });
  const h = await look("shop.evil.example");
  assert.deepEqual(h, {
    host: "shop.evil.example", ip: "203.0.113.9", hoster: { name: "HETZNER-DC", email: "abuse@host.example" }, registrar: { name: "Some Registrar", email: "abuse@registrar.example" },
    registeredAt: "2026-12-20", cloudflare: false, errors: [],
  });
  assert.ok(asked.every((u) => /^https:\/\/rdap\./.test(u)), asked.join());
  assert.ok(asked.includes("https://rdap.org/domain/evil.example"));
});

test("lookup: registers that fail, go in circles or answer nonsense leave gaps, not an error; a register can't slip an odd address in", async () => {
  const look = (f: () => Response) => createHostLookup({ resolve: async () => ["203.0.113.9"], fetch: (async () => f()) as unknown as typeof fetch })("evil.example");
  assert.equal((await look(() => new Response("", { status: 500 }))).errors.length, 2);
  assert.match((await look(() => new Response(null, { status: 302, headers: { location: "/again" } }))).errors[0]!, /circles/);
  assert.equal((await look(() => new Response("<html>"))).errors.length, 2);
  assert.equal(partyOf({}), null);
  assert.equal(partyOf({ entities: [{ roles: ["abuse"], vcardArray: vcard("x", "a@b.example\nBcc: c@d.example") }] })!.email, null);
  assert.equal(partyOf({ entities: [{ roles: "abuse", vcardArray: 7 }] } as never), null);
  const none = await createHostLookup({ resolve: async () => { throw new Error("ENOTFOUND"); }, fetch: (async () => Response.json(NAME)) as unknown as typeof fetch })("evil.example");
  assert.deepEqual([none.ip, none.hoster, none.registrar?.name, none.errors.length], [null, null, "Some Registrar", 1]);
});

test("report: the right places for each kind, and a text that claims nothing we don't know", () => {
  assert.deepEqual(reportTo("child", { cloudflare: true }).map((t) => t.for), ["tr", "us", "host"]);
  assert.deepEqual(reportTo("crime").map((t) => t.for), ["tr"]);
  assert.deepEqual(reportTo("fraud"), []);
  const t = reportText({ host: "evil.example", kind: "child", paidAt: [A], listed: [B], urls: ["https://evil.example/a"], firstSeen: T0, about: "Our words", network: "Base", closed: true });
  for (const s of [t.tr, t.en]) for (const part of ["evil.example", A, "https://evil.example/a", "2027-01-15", "Our words", "hello@allotr.xyz"]) assert.ok(s.includes(part), part);
  assert.match(t.tr, /şüpheleniyoruz/);
  assert.match(t.en, /our users' payments to this site went to[^\n]*\n- 0xabab/);
  assert.match(t.en, /haven't checked whether they are its own[^\n]*\n- 0xcdcd/);
  for (const s of [t.tr, t.en]) assert.match(s, /24/); // what users bought does pass through here
  assert.doesNotMatch(t.en, /haven't opened, downloaded or kept/);
  const bare = reportText({ host: "evil.example", kind: "fraud", paidAt: [], listed: [], urls: [], firstSeen: null, about: "", network: "Base", closed: false });
  assert.ok(!bare.en.includes("undefined") && !bare.en.includes("null") && bare.en.includes("https://evil.example"));
});

test("where the money went comes from our payments, not from what the seller wrote; and its words are those that raised the suspicion", async () => {
  const w = world(), strangers = Array.from({ length: 5 }, (_, i) => `0x0${i}${"11".repeat(19)}`);
  for (const p of strangers) w.watch.seen({ host: "evil.example", path: `/${p}`, text: "data", payTo: [p] });
  w.pay("acc1", "https://api.evil.example/x?q=1", A);
  w.pay("acc2", "https://evil.example/x", A);
  w.pay("acc2", "https://evil.example/y", B);
  w.pay("acc2", "https://notevil.example/y", strangers[0]!);
  w.pay("acc2", "https://ok.example/?next=evil.example", strangers[1]!);
  assert.deepEqual(await w.watch.paidAt("evil.example"), [A, B]);
  w.watch.seen({ host: "evil.example", path: "/cards", text: "buy kirmizi bayrak", payTo: [A] });
  w.watch.seen({ host: "evil.example", path: "/", text: "Flowers for everybody", payTo: [A] });
  assert.match(w.watch.suspected("evil.example")!, /kirmizi bayrak/);
  assert.equal(w.watch.suspected("ok.example"), undefined);
});

test("a site whose account is closed is closed too, whatever it is called now; and one that tries to come back is told once", () => {
  const w = world(), owners = new Map([["new-evil.example", ["acc1"]]]);
  const watch = new SellerWatch({ db: new DatabaseSync(w.path), blocks: w.blocks, notify: (subject, text) => w.mails.push({ subject, text, urgent: false }), log: () => {}, now: () => w.clock.t, accountsAt: (h) => owners.get(h) ?? [] });
  assert.equal(watch.closed("new-evil.example", B), undefined);
  w.close({ kind: "account", value: "acc1" });
  assert.deepEqual(watch.closed("New-Evil.example.", B), { kind: "host", value: "new-evil.example" }); // the account's number isn't told
  assert.equal(watch.closed("honest.example", B), undefined);
  for (let i = 0; i < 3; i++) watch.cameBack({ account: "acc1", host: "new-evil.example" });
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0]!.text, /acc1.*refused/);
});

test("how many are waiting is counted, also beyond what is shown", () => {
  const w = world();
  for (let i = 0; i < 130; i++) w.watch.seen({ host: `bait${i}.example`, path: "/", text: "buy kirmizi bayrak" });
  assert.deepEqual([w.watch.findings("new").length, w.watch.findings("new", 1_000).length, w.watch.count()], [100, 130, 130]);
});

// ── What the review found (2026-12-31) ──────────────────────────────────

test("one owner with a thousand names under one site is a few findings, and links to a closed seller stop too", () => {
  const w = world();
  w.close({ kind: "payTo", value: A });
  for (let i = 0; i < 3 * MOST.linksPerSite; i++) w.watch.seen({ host: `s${i}.wild.example`, payTo: [A] });
  assert.equal(w.watch.findings("new", 1_000).length, MOST.linksPerSite);
  for (let i = 0; i < 6 * MOST.perSite; i++) {
    w.watch.seen({ host: `d${i}.data.example`, name: "Prices", text: "Daily prices", output: "json", payTo: [B] });
    w.watch.bought({ host: `d${i}.data.example`, payTo: B, type: "image", bytes: 9 });
  }
  assert.equal(w.watch.findings("new", 1_000).filter((f) => f.rule === "kind").length, MOST.perSite);
  // names of different people under a host many share are different sellers
  for (const n of ["ann", "bob"]) w.watch.seen({ host: `${n}.workers.dev`, payTo: [A] });
  assert.equal(w.watch.findings("new", 1_000).filter((f) => f.host.endsWith(".workers.dev")).length, 2);
});

test("a big history: buyers of one site, of a hundred sites, and the sites at an address are found without standing still", async () => {
  const w = world(), db = new DatabaseSync(w.path), put = db.prepare("INSERT INTO history (account, kind, at, amount, url, pay_to) VALUES (?, 'payment', ?, '1000', ?, ?)");
  for (let i = 0; i < 50; i++) w.db.accounts.create({ id: `acc${i}` });
  db.exec("BEGIN");
  for (let i = 0; i < 60_000; i++) put.run(`acc${i % 50}`, T0 + i, `https://s${i % 600}.example/a/${i % 40}`, `0x${(i % 600).toString(16).padStart(40, "0")}`);
  db.exec("COMMIT");
  const hundred = Array.from({ length: 100 }, (_, i): BlockTarget => ({ kind: "host", value: `s${i}.example` }));
  const start = performance.now(), all = await w.watch.buyers(hundred), took = performance.now() - start;
  assert.equal(all.reduce((s, b) => s + b.payments, 0), 10_000);
  assert.deepEqual((await w.watch.buyers(hundred.slice(0, 1))).reduce((s, b) => s + b.payments, 0), 100);
  assert.ok(took < 1_500, `${took} ms`); // it was 11 ms per site and 1,000 payments before
});
