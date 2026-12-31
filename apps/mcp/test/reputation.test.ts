// Shared reputation (T4): flags from the accounts' blocklists, threshold (10 different accounts in 30 days by default; 5 in these tests), not clearing by itself,
// appeal, admin decision (signed), public flags endpoint; ownership and admin checks over HTTP.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BlockRecord } from "@allotrxyz/client";
import { openMcpDatabase, type McpDatabase } from "../src/sqlite.ts";
import { REPORT_WINDOW_SECONDS } from "../src/reputation.ts";
import { MemoryDirectoryStore, SellerDirectory, localDirectorySource } from "../src/directory.ts";
import { mountPublicDirectory, mountReputationPanel } from "../src/directory-panel.ts";
import { ApiError, type ApiErrorCode, type ApiErrorParams } from "@allotrxyz/shared";

const NOW = 1_800_000_000;
const PAY = privateKeyToAccount(generatePrivateKey()).address;

/** Adds a proven settlement-without-receipt strike to the account's blocklist (host + payTo) (like MCP's reconcile). */
async function strike(db: McpDatabase, account: string, host: string, at: number, payTo = PAY) {
  const st = db.storesFor(account).blocklist;
  const records = await st.load();
  for (const [kind, value] of [["host", host], ["payTo", payTo]] as const) {
    let r = records.find((x) => x.kind === kind && x.value === value);
    if (!r) records.push((r = { kind, value, strikes: [], countFrom: 0, banCount: 0, bannedUntil: null } satisfies BlockRecord));
    r.strikes.push({ at, reason: "no receipt received but used on-chain", evidence: { nonce: `0x${at.toString(16)}`, url: `https://${host}/api/x`, amount: "1000" } });
  }
  await st.save(records);
}

// The directory says which domains are verified for which payTo (only those strikes can flag a payTo).
const VERIFIED: Record<string, string[]> = { "bad.example": [PAY], "seller.example": [PAY] };
const verifiedPair = (host: string, payTo: string) => (VERIFIED[host] ?? []).some((a) => a.toLowerCase() === payTo.toLowerCase());

function setup() {
  const db = openMcpDatabase(":memory:");
  const clock = { now: NOW };
  const notified: string[] = [];
  const rep = db.reputation({ now: () => clock.now, notify: (f) => notified.push(`${f.kind}:${f.value}`), verifiedPair, threshold: 5 });
  return { db, rep, clock, notified };
}

test("threshold: 5 DIFFERENT accounts in 30 days; one account's strikes count once; old strikes and local mode don't count", async () => {
  const { db, rep, notified } = setup();
  for (let i = 0; i < 4; i++) await strike(db, `acc-${i}`, "bad.example", NOW - 100);
  for (let i = 0; i < 5; i++) await strike(db, "acc-0", "bad.example", NOW - 50); // same account
  await strike(db, "old", "bad.example", NOW - REPORT_WINDOW_SECONDS - 10); // outside the window
  await strike(db, "local", "bad.example", NOW - 10); // local mode account
  assert.deepEqual(rep.recompute(), []);
  assert.equal(rep.check("bad.example").length, 0);

  await strike(db, "acc-4", "Bad.Example", NOW - 10);
  const fresh = rep.recompute();
  assert.deepEqual(fresh.map((f) => `${f.kind}:${f.value}`).sort(), [`host:bad.example`, `payTo:${PAY}`].sort());
  assert.deepEqual(notified.sort(), [`host:bad.example`, `payTo:${PAY}`].sort());
  assert.equal(rep.get("host", "bad.example")!.accounts, 5);
  assert.deepEqual(rep.check("BAD.example").map((f) => f.kind), ["host"]);
  assert.deepEqual(rep.check("other.example", PAY.toLowerCase()).map((f) => f.kind), ["payTo"]); // same address on another site
  assert.equal(rep.recompute().length, 0); // not flagged again
});

test("an admin can flag by hand, with a reason; it says so until proven strikes alone would do, and is appealed and cleared like any other", async () => {
  const { db, rep, notified } = setup();
  assert.throws(() => rep.flag("admin-1", "host", "bad.example", "short"), /at least 10/);
  assert.throws(() => rep.flag("admin-1", "host", "not a host", "sells made-up data"), /not a host/);
  assert.throws(() => rep.flag("admin-1", "payTo", "0x12", "sells made-up data"));
  rep.flag("admin-1", "host", "Bad.Example.", "Its weather is the same for every city.");
  assert.deepEqual(notified, ["host:bad.example"]);
  assert.deepEqual(rep.check("bad.example"), [{ kind: "host", value: "bad.example", since: NOW, admin: true }]);
  assert.throws(() => rep.flag("admin-1", "host", "bad.example", "once more, the same"), /already/);
  await strike(db, "acc-0", "bad.example", NOW - 10);
  rep.recompute();
  assert.equal(rep.check("bad.example")[0]!.admin, true); // one account's trouble proves nothing yet
  for (let i = 1; i < 5; i++) await strike(db, `acc-${i}`, "bad.example", NOW - 10);
  rep.recompute();
  assert.equal(rep.check("bad.example")[0]!.admin, undefined);
  rep.appeal("owner", "host", "bad.example", "We fixed the data source yesterday.");
  assert.equal(rep.decide("admin-1", "host", "bad.example", "clear", "fixed").status, "cleared");
  assert.equal(rep.check("bad.example").length, 0);
});

test("a server can't frame another seller's payTo: strikes count for the payTo only from a domain verified for it", async () => {
  const { db, rep } = setup();
  // Five accounts pay attacker.example, whose 402 names the real seller's payTo; the check is settled, no receipt is given.
  for (let i = 0; i < 5; i++) await strike(db, `acc-${i}`, "attacker.example", NOW - 10, PAY);
  const fresh = rep.recompute();
  assert.deepEqual(fresh.map((f) => `${f.kind}:${f.value}`), ["host:attacker.example"]); // the attacker's own host only
  assert.equal(rep.check("seller.example", PAY).length, 0);
  assert.deepEqual(rep.evidence("payTo", PAY), []);
});

test("a flag doesn't clear by itself; appeal + admin decision; once cleared old strikes don't count, new ones flag again", async () => {
  const { db, rep, clock } = setup();
  for (let i = 0; i < 5; i++) await strike(db, `acc-${i}`, "s.example", NOW - 10);
  rep.recompute();
  clock.now += REPORT_WINDOW_SECONDS + 100; // the strikes left the window
  rep.recompute();
  assert.equal(rep.get("host", "s.example")!.status, "flagged");

  assert.throws(() => rep.appeal("owner", "host", "s.example", "short"), /10–2000/);
  rep.appeal("owner", "host", "s.example", "Our server was down for 3 days, we fixed it.");
  assert.equal(rep.list()[0].appealAccount, "owner");
  assert.throws(() => rep.appeal("owner", "host", "missing.example", "x".repeat(20)), /no open flag/);

  rep.decide("admin-1", "host", "s.example", "keep", "strong evidence");
  let f = rep.get("host", "s.example")!;
  assert.equal(f.status, "flagged");
  assert.equal(f.note, "strong evidence");
  assert.equal(f.appealText, null); // the appeal is closed

  rep.decide("admin-1", "host", "s.example", "clear", "outage confirmed");
  f = rep.get("host", "s.example")!;
  assert.equal(f.status, "cleared");
  assert.equal(rep.check("s.example").length, 0);
  assert.throws(() => rep.decide("admin-1", "host", "s.example", "clear", ""), /no open flag/);

  // Strikes from before clearing never count again (even if they're within the window)
  for (let i = 0; i < 5; i++) await strike(db, `old-${i}`, "s.example", clock.now - 10);
  assert.equal(rep.recompute().length, 0);
  clock.now += 100;
  for (let i = 0; i < 5; i++) await strike(db, `new-${i}`, "s.example", clock.now);
  assert.equal(rep.recompute().filter((x) => x.kind === "host").length, 1);
  assert.equal(rep.evidence("host", "s.example").length, 5);
});

test("list of those near the threshold; a flagged one isn't in the list", async () => {
  const { db, rep } = setup();
  for (let i = 0; i < 3; i++) await strike(db, `a-${i}`, "yaklasan.example", NOW - 10, privateKeyToAccount(generatePrivateKey()).address);
  for (let i = 0; i < 5; i++) await strike(db, `b-${i}`, "bildirilen.example", NOW - 10, privateKeyToAccount(generatePrivateKey()).address);
  rep.recompute();
  const w = rep.watchlist();
  assert.equal(w[0].value, "yaklasan.example");
  assert.equal(w[0].accounts, 3);
  assert.ok(!w.some((x) => x.value === "bildirilen.example"));
});

test("HTTP: appeal only for a domain proven in the directory; admin endpoints 404 for non-admins; the decision needs a signature; /directory/flags is public", async () => {
  const { db, rep } = setup();
  for (let i = 0; i < 5; i++) await strike(db, `acc-${i}`, "seller.example", NOW - 10);
  rep.recompute();
  const store = new MemoryDirectoryStore();
  store.put({ domain: "seller.example", account: "owner", serviceName: "S", description: "", payTo: [PAY], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  const dir = new SellerDirectory({ store, fetch: async () => new Response("", { status: 404 }), verify: async () => false });

  let who = "owner";
  const mails: { subject: string; text: string }[] = [];
  let signed: { action: string; message: Record<string, unknown> } | null = null;
  const app = new Hono();
  class E extends ApiError {}
  const h = {
    session: () => ({ account: who }),
    body: async (c: { req: { json: () => Promise<unknown> } }) => (await c.req.json()) as Record<string, unknown>,
    fail: (c: { json: (b: unknown, s: number) => Response }, e: unknown) => c.json({ error: (e as Error).message }, (e as E).status ?? 500),
    error: (code: ApiErrorCode, params?: ApiErrorParams, s?: number) => new E(code, params, s),
    deadlineOf: (v: unknown) => BigInt(v as string),
    linkedSigner: async (_a: string, action: string, message: Record<string, unknown>, signer: unknown) => {
      if (signer !== "0xadmin") throw new E("signer_not_linked");
      signed = { action, message };
      return "0xadmin" as `0x${string}`;
    },
    wallets: () => [],
    log: () => {},
    now: () => NOW,
    chainDomain: {},
    isAdmin: (a: string) => a === "admin-1",
    notifyAdmins: (subject: string, text: string) => void mails.push({ subject, text }),
  };
  mountReputationPanel(app, h as never, dir, rep);
  mountPublicDirectory(app, dir, { clientIp: () => "1.1.1.1", reputation: rep, now: () => NOW });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // Someone else can't appeal
  who = "rakip";
  assert.equal((await post("/api/sellers/appeal", { kind: "host", value: "seller.example", text: "not my site but appealing" })).status, 403);
  who = "owner";
  assert.equal((await post("/api/sellers/appeal", { kind: "host", value: "seller.example", text: "there was an outage, we fixed it" })).status, 200);
  assert.equal((await post("/api/sellers/appeal", { kind: "payTo", value: PAY, text: "same outage, the address is ours" })).status, 200);
  // One email per open appeal, however often its text is changed
  assert.equal((await post("/api/sellers/appeal", { kind: "host", value: "seller.example", text: "there was an outage, we fixed it" })).status, 200);
  assert.deepEqual(mails.map((m) => m.subject), ["Allotr: appeal (seller.example)", `Allotr: appeal (${PAY})`]);

  // Admin: the owner isn't an admin → 404
  assert.equal((await app.request("/api/admin/reputation")).status, 404);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "seller.example", decision: "clear", deadline: "1", signer: "0xadmin", signature: "0x" })).status, 404);
  who = "admin-1";
  const list = (await (await app.request("/api/admin/reputation")).json()) as { flagged: { value: string; appealText: string | null; evidence: unknown[]; seller: unknown }[] };
  const host = list.flagged.find((f) => f.value === "seller.example")!;
  assert.equal(host.appealText, "there was an outage, we fixed it");
  assert.equal(host.evidence.length, 5);
  assert.ok(host.seller);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "seller.example", decision: "clear", note: "ok", deadline: "1", signer: "0xbaska", signature: "0x" })).status, 400);
  assert.equal((await post("/api/admin/reputation/decide", { kind: "host", value: "seller.example", decision: "clear", note: "ok", deadline: "1", signer: "0xadmin", signature: "0x" })).status, 200);
  assert.deepEqual(signed, { action: "ReviewReport", message: { account: "admin-1", kind: "host", value: "seller.example", decision: "clear", note: "ok", deadline: 1n } });
  const flag = (note: string) => post("/api/admin/reputation/decide", { kind: "host", value: "made-up.example", decision: "flag", note, deadline: "1", signer: "0xadmin", signature: "0x" });
  assert.equal((await flag("short")).status, 400);
  assert.equal((await flag("The same weather for every city.")).status, 200);
  assert.equal(rep.check("made-up.example")[0]!.admin, true);

  // Public flags: the host is cleared, the payTo is still flagged
  const flags = (await (await app.request(`/directory/flags?host=seller.example&payTo=${PAY}`)).json()) as { flags: { kind: string }[] };
  assert.deepEqual(flags.flags.map((f) => f.kind), ["payTo"]);
  assert.deepEqual(await localDirectorySource(store, rep).flags("seller.example", PAY).then((f) => f.map((x) => x.kind)), ["payTo"]);
});

test("a trailing dot names the same host: the flag is found, and strikes recorded with one count for the plain name", async () => {
  const { db, rep } = setup();
  for (let i = 0; i < 4; i++) await strike(db, `acc-${i}`, "bad.example", NOW - 100);
  await strike(db, "acc-4", "bad.example.", NOW - 10);
  assert.ok(rep.recompute().some((f) => f.kind === "host" && f.value === "bad.example"));
  assert.deepEqual(rep.check("bad.example.").map((f) => f.value), ["bad.example"]);
  assert.deepEqual(rep.check("BAD.example..").map((f) => f.value), ["bad.example"]);
  assert.equal(rep.get("host", "bad.example.")?.status, "flagged");
});
