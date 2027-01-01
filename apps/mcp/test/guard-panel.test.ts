// The Admin page's Security tab (guard-panel.ts), as somebody without the right to it, or with only a stolen session, would try it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { verifyTypedData, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GUARD_AREAS, guardReader, readGuard } from "@allotrxyz/shared/guard";
import { SellerBlocks, type BlockTarget } from "@allotrxyz/facilitator-app/billing";
import { AccountService } from "../src/accounts.ts";
import { decisionDomain } from "../src/approvals.ts";
import { Guard, type Held } from "../src/guard.ts";
import { targetsText } from "../src/guard-panel.ts";
import { GuardStore } from "../src/guard-store.ts";
import { AesGcmVault } from "../src/keys.ts";
import { Sessions } from "../src/login.ts";
import { OAuthServer } from "../src/oauth.ts";
import { SESSION_COOKIE } from "../src/oauth-http.ts";
import { mountPanel, walletTypes, type WalletAction } from "../src/panel-http.ts";
import { SellerWatch } from "../src/seller-watch.ts";
import { HistorySeal } from "../src/history-seal.ts";
import type { SiweService } from "../src/siwe.ts";
import { openMcpDatabase } from "../src/sqlite.ts";

const ORIGIN = "http://localhost:5174", T0 = 1_800_000_000;
const A = `0x${"ab".repeat(20)}`, WHY = "sells what is illegal";
const domain = decisionDomain(84532);

function world() {
  const dir = mkdtempSync(join(tmpdir(), "guardp-")), path = join(dir, "mcp.db"), file = join(dir, "guard.json"), clock = { t: T0 }, now = () => clock.t;
  const seal = new HistorySeal({ key: "11".repeat(32) }), db = openMcpDatabase(path, { now, history: seal }), own = new DatabaseSync(path);
  const accounts = new AccountService(db.accounts, new AesGcmVault("55".repeat(32))), sessions = new Sessions({ store: db.auth, now });
  const blocks = new SellerBlocks(new DatabaseSync(":memory:"), now), held: [string, Held][] = [];
  const guard = new Guard({ file, reader: guardReader(file, { everyMs: 0 }), kv: db.storesFor("_global").kv, store: new GuardStore(own, now, seal), now, log: () => {}, notify: () => {}, onHold: (a, h) => held.push([a, h]) });
  const watch = new SellerWatch({ db: own, seal, blocks, notify: () => {}, log: () => {}, ours: ["allotr.xyz"], now });
  const admins: string[] = [], deleted: string[] = [], owners = new Map([["ours.example", ["acc-7"]]]), app = new Hono(), looked: string[] = [], seen: string[] = [];
  mountPanel(app, {
    sessions, accounts, oauth: new OAuthServer({ store: db.auth, issuer: ORIGIN, resource: `${ORIGIN}/mcp` }), siwe: {} as SiweService, chainId: 84532, origins: [ORIGIN],
    globalKv: db.storesFor("_global").kv, grants: async () => [], now, admins: () => admins, log: () => {},
    verifyWallet: (address, action, message, signature) => verifyTypedData({ address, domain, types: walletTypes, primaryType: action, message: message as never, signature }),
    deleteAccount: async (id) => void deleted.push(id),
    guard: {
      guard, watch, blocks, ours: ["allotr.xyz", `0x${"0a".repeat(20)}`], network: "Base", exists: (a) => !!accounts.get(a), accountsOf: (t) => owners.get(t.value) ?? [], seen: (by, what, why) => seen.push(`${by === admins[0]} ${what}: ${why}`),
      hosting: async (host) => (looked.push(host), { host, ip: "203.0.113.9", hoster: null, registrar: null, registeredAt: null, cloudflare: true, errors: [] }),
    },
  });
  const user = (admin = false) => {
    const w = privateKeyToAccount(generatePrivateKey()), id = accounts.signInWithWallet(w.address).account.id, s = sessions.create(id);
    if (admin) admins.push(id);
    const req = async (p: string, json?: unknown, headers: Record<string, string> = {}) => {
      const r = await app.request(p, {
        method: json === undefined ? "GET" : "POST", headers: { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${s.token}`, "x-csrf-token": s.csrf, "content-type": "application/json", ...headers },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, any>, cache: r.headers.get("cache-control") };
    };
    const act = async (p: string, action: WalletAction, message: Record<string, unknown>, body: Record<string, unknown>, by: PrivateKeyAccount | ReturnType<typeof privateKeyToAccount> = w) => {
      const deadline = BigInt(clock.t + 600), m = { account: id, ...message, deadline };
      const signature = await by.signTypedData!({ domain, types: walletTypes, primaryType: action, message: m as never });
      return req(p, { ...body, signer: by.address, signature, deadline: String(deadline) });
    };
    return { id, w, req, act };
  };
  const ann = user(true);
  const block = (targets: BlockTarget[], signed = targets, reason = WHY) =>
    ann.act("/api/admin/sellers/block", "BlockSeller", { action: "block", targets: targetsText(signed), reason }, { targets, reason });
  const account = (target: string, action: string, note = "bought it knowingly", signed = target) =>
    ann.act("/api/admin/guard/account", "GuardDecision", { action: `${action} account`, target: signed, note }, { account: target, action, note });
  const open = (areas: string[], signed = areas) => ann.act("/api/admin/guard/open", "GuardDecision", { action: "open", target: [...signed].sort().join(" "), note: "" }, { areas, note: "" });
  return { seen, db, accounts, owners, clock, file, guard, watch, blocks, held, looked, deleted, user, ann, block, account, open, stopped: () => Object.keys(readGuard(file).stops) };
}
const why = (r: { status: number; body: Record<string, any> }) => `${r.status} ${r.body.code}`;

test("for anybody who isn't an admin none of it exists, and a request from another site doesn't pass", async () => {
  const w = world(), bob = w.user();
  for (const p of ["/api/admin/guard", "/api/admin/sellers/look?q=evil.example", "/api/admin/sellers/bought?block=1", "/api/admin/sellers/report?host=evil.example&kind=child"]) assert.equal((await bob.req(p)).status, 404, p);
  for (const p of ["guard/stop", "guard/open", "guard/account", "sellers/block", "sellers/lift", "sellers/dismiss"]) {
    assert.equal((await bob.req(`/api/admin/${p}`, { areas: ["purchases"], id: 1 })).status, 404, p);
    assert.ok((await w.ann.req(`/api/admin/${p}`, { areas: ["purchases"], id: 1 }, { "x-csrf-token": "x" })).status >= 400, p);
    assert.ok((await w.ann.req(`/api/admin/${p}`, { areas: ["purchases"], id: 1 }, { origin: "https://evil.example" })).status >= 400, p);
  }
  assert.deepEqual([w.stopped(), w.looked], [[], []]);
  assert.equal((await w.ann.req("/api/admin/guard")).cache, "no-store");
  assert.deepEqual([(await w.ann.req("/api/me")).body.guard, (await bob.req("/api/me")).body.guard], [true, undefined]);
});

test("stopping takes one click, opening an admin's wallet: a stolen session can't open", async () => {
  const w = world(), eve = w.user();
  assert.equal(why(await w.ann.req("/api/admin/guard/stop", { areas: ["everything"], why: "" })), "400 bad_request");
  const s = await w.ann.req("/api/admin/guard/stop", { areas: [...GUARD_AREAS], why: "looks odd" });
  assert.equal(s.status, 200);
  assert.deepEqual([w.stopped().length, s.body.stops.funding.by, s.body.stops.funding.why], [5, `admin ${w.ann.id}`, "looks odd"]);

  assert.ok((await w.ann.req("/api/admin/guard/open", { areas: ["purchases"], note: "" })).status >= 400); // no signature
  const other = await w.ann.act("/api/admin/guard/open", "GuardDecision", { action: "open", target: "purchases", note: "" }, { areas: ["purchases"], note: "" }, eve.w);
  assert.ok(other.status >= 400); // a wallet that isn't the admin's
  assert.ok((await w.open(["purchases", "funding"], ["purchases"])).status >= 400); // more than was signed
  assert.equal(w.stopped().length, 5);
  assert.equal((await w.open(["purchases"])).status, 200);
  assert.equal(w.stopped().length, 4);
  const again = await w.open([...GUARD_AREAS]);
  assert.deepEqual([again.status, w.stopped()], [200, []]);
});

test("a signature works once: a lock can't be lifted later with an old one", async () => {
  const w = world(), deadline = BigInt(T0 + 600), m = { account: w.ann.id, action: "open", target: "purchases", note: "", deadline };
  const signature = await w.ann.w.signTypedData({ domain, types: walletTypes, primaryType: "GuardDecision", message: m });
  const body = { areas: ["purchases"], note: "", signer: w.ann.w.address, signature, deadline: String(deadline) };
  w.guard.stop(["purchases"], "admin x", "");
  assert.equal((await w.ann.req("/api/admin/guard/open", body)).status, 200);
  w.guard.stop(["purchases"], "engine", "proof");
  assert.ok((await w.ann.req("/api/admin/guard/open", body)).status >= 400);
  assert.deepEqual(w.stopped(), ["purchases"]);
});

test("closing an account: signed for that account, with a reason, never an admin's; its owner sees it, and nobody else is touched", async () => {
  const w = world(), bob = w.user(), eve = w.user();
  assert.equal(why(await w.account(bob.id, "close", "short")), "400 bad_request");
  assert.equal(why(await w.account("nobody", "close")), "400 bad_request");
  assert.equal(why(await w.account(w.ann.id, "close")), "400 bad_request");
  assert.ok((await w.account(bob.id, "close", undefined, eve.id)).status >= 400); // signed for somebody else
  assert.equal(w.held.length, 0);
  const r = await w.account(bob.id, "close");
  assert.deepEqual([r.status, r.body.held.map((h: { account: string }) => h.account)], [200, [bob.id]]);
  assert.equal((await bob.req("/api/me")).body.paused, "closed");
  assert.equal((await eve.req("/api/me")).body.paused, undefined);
  assert.match(w.guard.stopped(bob.id)!, /closed/);
  w.guard.stop(["purchases"], "admin x", "");
  assert.equal((await eve.req("/api/me")).body.paused, "all");
  // It can't get rid of its records by deleting itself; everybody else still can
  assert.equal(why(await bob.act("/api/account/delete", "DeleteAccount", {}, {})), "409 account_closed");
  assert.equal((await eve.act("/api/account/delete", "DeleteAccount", {}, {})).status, 200);
  assert.deepEqual(w.deleted, [eve.id]);
  assert.equal((await w.account(bob.id, "open", "")).status, 200);
  assert.equal(w.guard.held(bob.id), undefined);
});

test("blocking a seller: exactly what was signed, never one of ours or a name many share; it settles what was found and can be lifted", async () => {
  const w = world(), evil: BlockTarget = { kind: "host", value: "evil.example" }, wallet: BlockTarget = { kind: "payTo", value: A };
  for (const value of ["allotr.xyz", "vercel.app", "https://evil.example/x"]) assert.equal(why(await w.block([{ kind: "host", value }])), "400 bad_request", value);
  assert.equal(why(await w.block([{ kind: "account", value: w.ann.id }])), "400 bad_request");
  assert.equal(why(await w.block([])), "400 bad_request");
  assert.equal(why(await w.block([evil], [evil], "short")), "400 bad_request");
  assert.ok((await w.block([evil, wallet], [evil])).status >= 400); // one more than was signed
  assert.equal(w.blocks.list().length, 0);

  const bob = w.user();
  w.db.storesFor(bob.id).history.add({ kind: "payment", at: T0, amount: 1_000n, url: "https://evil.example/a", payTo: A, source: "spend:1", tx: "0x1" } as never);
  const r = await w.block([wallet, evil, evil], [evil, wallet]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.block.targets.length, 2);
  assert.deepEqual(r.body.buyers.map((b: { account: string; held: boolean }) => [b.account, b.held]), [[bob.id, false]]); // shown, not closed
  assert.equal(w.guard.held(bob.id), undefined);
  assert.ok(w.watch.closed("evil.example"));
  await w.account(bob.id, "close");
  assert.equal((await w.ann.req(`/api/admin/sellers/bought?block=${r.body.block.id}`)).body.buyers[0].held, true);
  // Each time an admin is shown buyers it is handed on to be written down; without buyers there is nothing to write
  assert.equal(w.seen.at(-1), `true 1 accounts that bought from host:evil.example payTo:${A}: looking at closed seller #${r.body.block.id} on the Admin page`);
  const before = w.seen.length;
  await w.ann.req("/api/admin/sellers/look?q=nobody-bought.example");
  assert.equal(w.seen.length, before);

  assert.equal((await w.ann.act("/api/admin/sellers/lift", "BlockSeller", { action: "lift", targets: "host:other.example", reason: "a mistake" }, { id: r.body.block.id, note: "a mistake" })).status >= 400, true);
  assert.equal((await w.ann.act("/api/admin/sellers/lift", "BlockSeller", { action: "lift", targets: targetsText([evil, wallet]), reason: "a mistake" }, { id: r.body.block.id, note: "a mistake" })).status, 200);
  assert.equal(w.watch.closed("evil.example"), undefined);
});

test("looking: what is typed is the target, what only could belong to it is offered, with who else would be hit", async () => {
  const w = world();
  w.watch.seen({ host: "evil.example", name: "Evil", payTo: [A] });
  w.watch.seen({ host: "honest.example", name: "Honest", payTo: [A] });
  for (const q of ["evil.example", "https://EVIL.example/a?b=1", "evil.example:443"]) {
    const { body } = await w.ann.req(`/api/admin/sellers/look?q=${encodeURIComponent(q)}`);
    assert.deepEqual([body.main, body.targets.length], [{ kind: "host", value: "evil.example" }, 1], q);
    assert.deepEqual(body.linked.map((l: { kind: string; value: string; sites: number }) => [l.kind, l.value, l.sites]), [["payTo", A, 2], ["host", "honest.example", 1]]);
  }
  const by = (await w.ann.req(`/api/admin/sellers/look?q=${A}`)).body;
  assert.deepEqual([by.main.kind, by.sellers.length], ["payTo", 2]);
  assert.equal((await w.ann.req("/api/admin/sellers/look?q=ours.example")).body.targets[0].account, "acc-7");
  for (const q of ["", "x", "javascript:alert(1)", "'; DROP TABLE accounts"]) assert.equal((await w.ann.req(`/api/admin/sellers/look?q=${encodeURIComponent(q)}`)).status, 400, q);
});

test("the report names where to send it and asks the registers at most ten times a minute", async () => {
  const w = world();
  assert.equal((await w.ann.req("/api/admin/sellers/report?host=evil.example&kind=x")).status, 400);
  const r = (await w.ann.req("/api/admin/sellers/report?host=evil.example&kind=child")).body;
  assert.deepEqual(r.to.map((t: { for: string }) => t.for), ["tr", "us", "host"]);
  assert.match(r.text.tr, /evil\.example/);
  let refused = 0;
  for (let i = 0; i < 12; i++) if ((await w.ann.req("/api/admin/sellers/report?host=evil.example&kind=crime")).status === 429) refused++;
  assert.ok(refused >= 2);
  assert.ok(w.looked.length <= 10);
});

test("a seller with an account here: the account is offered too, or a new address of its would settle on; no admin's ever is", async () => {
  const w = world();
  const { body } = await w.ann.req("/api/admin/sellers/look?q=ours.example");
  assert.deepEqual(body.linked.filter((l: { kind: string }) => l.kind === "account").map((l: { value: string; sure: boolean }) => [l.value, l.sure]), [["acc-7", true]]);
  // Two accounts name the address: which of them it is, isn't certain
  w.owners.set(A, ["acc-1", "acc-2", w.ann.id]);
  const by = (await w.ann.req(`/api/admin/sellers/look?q=${A}`)).body;
  assert.deepEqual(by.linked.map((l: { value: string; sure: boolean }) => [l.value, l.sure]), [["acc-1", false], ["acc-2", false]]);
});

test("looking at one that is closed already shows its closing, and what turned up since can still be added", async () => {
  const w = world(), evil: BlockTarget = { kind: "host", value: "evil.example" };
  await w.block([evil]);
  w.watch.seen({ host: "evil.example", name: "Evil", payTo: [A] });
  const { body } = await w.ann.req("/api/admin/sellers/look?q=shop.evil.example");
  assert.equal(body.targets[0].closed, true);
  assert.deepEqual(body.block.targets, [evil]);
  const { body: it } = await w.ann.req("/api/admin/sellers/look?q=evil.example");
  assert.deepEqual(it.linked.map((l: { value: string; closed: boolean }) => [l.value, l.closed]), [[A, false]]);
  assert.equal((await w.ann.req("/api/admin/sellers/look?q=other.example")).body.block, null);
});

test("the sites under a name are shown before all of them are closed with it; our own payment address can't be closed", async () => {
  const w = world();
  for (const host of ["one.platform.example", "two.platform.example", "notplatform.example"]) w.watch.seen({ host, payTo: [A] });
  const { body } = await w.ann.req("/api/admin/sellers/look?q=platform.example");
  assert.deepEqual([body.under.count, body.under.hosts.sort()], [2, ["one.platform.example", "two.platform.example"]]);
  assert.equal(why(await w.block([{ kind: "payTo", value: `0x${"0A".repeat(20)}` }])), "400 bad_request");
});

test("the report says payments are closed only when they are, and never what a buyer asked for", async () => {
  const w = world(), bob = w.user();
  for (const url of ["https://evil.example/lookup/jane.doe@mail.example?x=1", "https://api.evil.example/b"]) w.db.storesFor(bob.id).history.add({ kind: "payment", at: T0, amount: 1_000n, url, payTo: A, source: "spend:1", tx: "0x1" } as never);
  const text = async () => (await w.ann.req("/api/admin/sellers/report?host=evil.example&kind=crime")).body.text as { tr: string; en: string };
  let t = await text();
  assert.ok(!/jane|lookup/.test(t.tr + t.en));
  assert.ok(t.en.includes("- https://evil.example\n") && t.en.includes("https://api.evil.example"));
  assert.ok(!t.tr.includes("kapattık") && !t.en.includes("closed payments"));
  await w.block([{ kind: "host", value: "evil.example" }]);
  t = await text();
  assert.ok(t.tr.includes("Bu siteye ödemeleri kapattık.") && t.en.includes("We have closed payments to this site."));
});

test("a closed account keeps its wallets: one taken off could open a new account the next minute", async () => {
  const w = world(), bob = w.user(), second = privateKeyToAccount(generatePrivateKey());
  w.accounts.linkWallet(bob.id, second.address, bob.w.address);
  await w.account(bob.id, "close");
  const off = () => bob.act("/api/wallets/remove", "UnlinkWallet", { wallet: second.address }, { wallet: second.address });
  assert.equal(why(await off()), "409 account_closed");
  await w.account(bob.id, "open", "");
  assert.equal((await off()).status, 200);
});
