// Verified seller directory: domain normalization, allotr.json validation, payTo signatures (real EIP-712),
// ownership conflict, daily recheck (suspension / lifting it), SQLite store, public /directory,
// search and info lines in the MCP tools.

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

/** Fake web: domain → allotr.json content (or HTTP status). */
function web() {
  const files = new Map<string, unknown>();
  const calls: string[] = [];
  const fetch = async (url: string) => {
    calls.push(url);
    const host = new URL(url).hostname;
    if (!files.has(host)) return new Response("missing", { status: 404 });
    const f = files.get(host);
    return typeof f === "number" ? new Response("", { status: f }) : new Response(JSON.stringify(f), { status: 200 });
  };
  return { files, calls, fetch };
}

function setup(o: { store?: DirectoryStore; clock?: { now: number } } = {}) {
  const w = web();
  const clock = o.clock ?? { now: 1_800_000_000 };
  const notes: string[] = [], added: string[] = [];
  const dir = new SellerDirectory({
    store: o.store ?? new MemoryDirectoryStore(),
    fetch: w.fetch,
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: sellerTypes, primaryType: "VerifySeller", message, signature }),
    now: () => clock.now,
    notify: (e, ev) => notes.push(`${e.domain}:${ev}`),
    added: (e) => added.push(`${e.domain}+${e.account}`),
  });
  const proof = async (signer: PrivateKeyAccount, d: string, account = ACC, payTo: Address = signer.address, deadline = BigInt(clock.now + 600)) => ({
    address: payTo, deadline,
    signature: await signer.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: d, account, payTo, deadline } }),
  });
  return { w, dir, clock, notes, added, proof };
}

test("domain: lowercase, punycode; path/port/IP/single label/local names are rejected", () => {
  assert.equal(normalizeDomain(" API.Example.COM. "), "api.example.com");
  assert.equal(normalizeDomain("example.com.."), "example.com"); // any number of trailing dots is the same site
  assert.equal(normalizeDomain("çay.example"), new URL("https://çay.example").hostname); // WHATWG URL punycode
  assert.match(normalizeDomain("çay.example"), /^xn--/);
  for (const bad of ["https://a.com", "a.com/x", "a.com:443", "1.2.3.4", "[::1]", "localhost", "x.localhost", "svc.internal", "a.test", "", 5])
    assert.throws(() => normalizeDomain(bad), DirectoryError, String(bad));
});

test("allotr.json: format checks, redirects aren't accepted", async () => {
  const { w } = setup();
  const a = privateKeyToAccount(generatePrivateKey()).address;
  w.files.set("ok.example", { allotr: 1, account: ACC, payTo: [a.toLowerCase(), a], serviceName: "Weather", description: "City weather" });
  assert.deepEqual(await fetchWellKnown("ok.example", w.fetch), { allotr: 1, account: ACC, payTo: [a], serviceName: "Weather", description: "City weather" });
  assert.equal(w.calls[0], "https://ok.example/.well-known/allotr.json");
  const cases: [unknown, RegExp][] = [
    [301, /HTTP 301/],
    [{ allotr: 2, account: ACC, payTo: [a] }, /"allotr": 1/],
    [{ allotr: 1, payTo: [a] }, /account/],
    [{ allotr: 1, account: ACC, payTo: [] }, /payTo/],
    [{ allotr: 1, account: ACC, payTo: ["0x12"] }, /payTo/],
    [{ allotr: 1, account: ACC, payTo: [a], serviceName: "x".repeat(81) }, /serviceName/],
    [{ allotr: 1, account: ACC, payTo: [a], serviceName: "Lucky", description: "Online casino" }, /gambling, betting/],
  ];
  for (const [f, re] of cases) {
    w.files.set("k.example", f);
    await assert.rejects(fetchWellKnown("k.example", w.fetch), re);
  }
});

test("registration: file + a signature for each payTo → verified; file/signature/account mismatches are rejected", async () => {
  const { w, dir, proof } = setup();
  const pay = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  w.files.set("api.example.com", { allotr: 1, account: ACC, payTo: [pay.address], serviceName: "Example" });

  // payTo signed by someone else
  await assert.rejects(dir.register(ACC, "api.example.com", [{ ...(await proof(other, "api.example.com", ACC, pay.address)) }]), /couldn't verify the signature/);
  // signature for another domain
  await assert.rejects(dir.register(ACC, "api.example.com", [await proof(pay, "other.com")]), /couldn't verify the signature/);
  // the account in the file differs
  await assert.rejects(dir.register("acc-2", "api.example.com", [await proof(pay, "api.example.com", "acc-2")]), /isn't this account/);
  // payTo not in the file
  await assert.rejects(dir.register(ACC, "api.example.com", [await proof(other, "api.example.com")]), /not in the payTo list/);
  // expired signature
  await assert.rejects(dir.register(ACC, "api.example.com", [await proof(pay, "api.example.com", ACC, pay.address, 1n)]), /invalid signature deadline/);
  // no file
  await assert.rejects(dir.register(ACC, "missing.example", [await proof(pay, "missing.example")]), /HTTP 404/);

  const e = await dir.register(ACC, "API.example.com", [await proof(pay, "api.example.com")]);
  assert.equal(e.status, "verified");
  assert.deepEqual(e.payTo, [pay.address]);
  assert.equal(e.serviceName, "Example");
  assert.equal(dir.store.get("api.example.com")?.account, ACC);
});

test("registration: a domain belongs to one account (409); per-account limit; the payTo set changes with an update", async () => {
  const { w, dir, proof } = setup();
  const p1 = privateKeyToAccount(generatePrivateKey());
  const p2 = privateKeyToAccount(generatePrivateKey());
  w.files.set("a.example", { allotr: 1, account: ACC, payTo: [p1.address, p2.address] });
  await dir.register(ACC, "a.example", [await proof(p1, "a.example")]);
  // Another account can't take the same domain (not even with its own file)
  w.files.set("a.example", { allotr: 1, account: "acc-2", payTo: [p1.address] });
  await assert.rejects(dir.register("acc-2", "a.example", [await proof(p1, "a.example", "acc-2")]), (e: DirectoryError) => e.status === 409);
  // The owner updates with two addresses
  w.files.set("a.example", { allotr: 1, account: ACC, payTo: [p1.address, p2.address] });
  const e = await dir.register(ACC, "a.example", [await proof(p1, "a.example"), await proof(p2, "a.example")]);
  assert.equal(e.payTo.length, 2);
  await assert.rejects(dir.register(ACC, "a.example", [await proof(p1, "a.example"), await proof(p1, "a.example")]), /twice/);

  for (let i = 0; i < 9; i++) {
    w.files.set(`s${i}.example`, { allotr: 1, account: ACC, payTo: [p1.address] });
    await dir.register(ACC, `s${i}.example`, [await proof(p1, `s${i}.example`)]);
  }
  w.files.set("extra.example", { allotr: 1, account: ACC, payTo: [p1.address] });
  await assert.rejects(dir.register(ACC, "extra.example", [await proof(p1, "extra.example")]), /at most 10/);
  dir.remove(ACC, "s0.example");
  assert.throws(() => dir.remove("acc-2", "a.example"), /isn't registered to your account/);
});

test("a new domain is handed on once; an update isn't new, a new owner is", async () => {
  const { w, dir, added, proof, clock } = setup();
  const signer = privateKeyToAccount(generatePrivateKey());
  const join = async (account: string) => {
    w.files.set("weatherly.io", { allotr: 1, account, payTo: [signer.address] });
    await dir.register(account, "weatherly.io", [await proof(signer, "weatherly.io", account)]);
  };
  await join(ACC);
  await join(ACC);
  assert.deepEqual(added, [`weatherly.io+${ACC}`]);
  w.files.delete("weatherly.io"); // the first owner's proof is gone
  for (let i = 0; i < 3; i++) (clock.now += 24 * 3600, await dir.recheck(dir.store.get("weatherly.io")!));
  await join("acc-2");
  assert.equal(added.at(-1), "weatherly.io+acc-2");
});

test("a domain changes hands: free for its new owner once the old one's proof is gone, not while an admin holds it", async () => {
  const { w, dir, proof, clock } = setup();
  const [p1, p2] = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
  w.files.set("r.example", { allotr: 1, account: ACC, payTo: [p1.address] });
  await dir.register(ACC, "r.example", [await proof(p1, "r.example")]);
  w.files.set("r.example", { allotr: 1, account: "acc-2", payTo: [p2.address] });
  const take = async () => dir.register("acc-2", "r.example", [await proof(p2, "r.example", "acc-2")]);
  await assert.rejects(take(), (e: DirectoryError) => e.status === 409); // still the first one's
  for (let i = 0; i < 3; i++) {
    clock.now += 24 * 3600;
    await dir.recheckDue();
  }
  const e = await take();
  assert.deepEqual([e.account, e.status, e.payTo], ["acc-2", "verified", [p2.address]]);
  dir.store.put({ ...e, status: "suspended", suspendedReason: "admin: fraud" });
  w.files.set("r.example", { allotr: 1, account: ACC, payTo: [p1.address] });
  await assert.rejects(dir.register(ACC, "r.example", [await proof(p1, "r.example")]), (x: DirectoryError) => x.status === 409);
});

test("recheck: 3 consecutive errors → suspension (notification); fixing the file lifts it; error if the payTo is removed from the file", async () => {
  const { w, dir, proof, clock, notes } = setup();
  const p = privateKeyToAccount(generatePrivateKey());
  const file = { allotr: 1, account: ACC, payTo: [p.address], serviceName: "v1" };
  w.files.set("r.example", file);
  await dir.register(ACC, "r.example", [await proof(p, "r.example")]);

  // Not checked before it's due
  assert.equal((await dir.recheckDue()).length, 0);
  w.files.set("r.example", { ...file, serviceName: "v2" });
  clock.now += 24 * 3600;
  assert.equal((await dir.recheckDue())[0].serviceName, "v2"); // a successful check refreshes the details

  w.files.set("r.example", { ...file, payTo: [privateKeyToAccount(generatePrivateKey()).address] }); // the registered address isn't in the file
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

test("recheck races: overlapping rechecks count once; a re-registration or removal during the fetch drops the stale result", async () => {
  const { w, dir, proof, clock } = setup();
  const p = privateKeyToAccount(generatePrivateKey());
  // Register while the file is valid, then break it.
  w.files.set("race.example", { allotr: 1, account: ACC, payTo: [p.address] });
  await dir.register(ACC, "race.example", [await proof(p, "race.example")]);
  w.files.set("race.example", 500);
  clock.now += 24 * 3600;

  // Two rechecks at once (panel + minute job): one failure counted.
  const e = dir.store.get("race.example")!;
  await Promise.all([dir.recheck(e), dir.recheck({ ...e })]);
  assert.equal(dir.store.get("race.example")!.failCount, 1);

  // A re-registration lands while a recheck's fetch is in flight: the recheck doesn't overwrite it.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow = new SellerDirectory({
    store: dir.store,
    fetch: async (url) => { await gate; return w.fetch(url); },
    verify: async () => true,
    now: () => clock.now,
  });
  clock.now += 24 * 3600;
  const pending = slow.recheck(dir.store.get("race.example")!);
  w.files.set("race.example", { allotr: 1, account: ACC, payTo: [p.address], serviceName: "fresh" });
  clock.now += 5;
  await dir.register(ACC, "race.example", [await proof(p, "race.example")]);
  w.files.set("race.example", 500);
  release();
  await pending;
  const after = dir.store.get("race.example")!;
  assert.equal(after.failCount, 0);
  assert.equal(after.serviceName, "fresh");

  // Removed during the fetch: not written back.
  let release2!: () => void;
  const gate2 = new Promise<void>((r) => (release2 = r));
  const slow2 = new SellerDirectory({ store: dir.store, fetch: async (url) => { await gate2; return w.fetch(url); }, verify: async () => true, now: () => clock.now });
  const pending2 = slow2.recheck(dir.store.get("race.example")!);
  dir.remove(ACC, "race.example");
  release2();
  await pending2;
  assert.equal(dir.store.get("race.example"), undefined);
});

test("SQLite store: write/read, payTo set, search (LIKE escaping), suspended ones not in search, deleting removes the payTo too", async () => {
  const db = openMcpDatabase(":memory:");
  const s = db.directory;
  const a = privateKeyToAccount(generatePrivateKey()).address;
  const b = privateKeyToAccount(generatePrivateKey()).address;
  const base: SellerEntry = { domain: "hava.example", account: ACC, serviceName: "Weather 100%", description: "İzmir weather", payTo: [a, b], status: "verified", verifiedAt: 10, checkedAt: 10, failCount: 0, suspendedReason: null };
  assert.equal(s.put(base), true);
  assert.equal(s.put({ ...base, account: "acc-2" }), false); // another account can't overwrite
  s.put({ ...base, domain: "kur.example", serviceName: "Döviz", description: "exchange rates", payTo: [a], verifiedAt: 20 });
  s.put({ ...base, domain: "askida.example", serviceName: "Weather suspended", status: "suspended", suspendedReason: "x", payTo: [b] });
  assert.deepEqual(s.get("hava.example")!.payTo.sort(), [a, b].sort());
  assert.deepEqual(s.search({ query: "hava", limit: 10 }).map((e) => e.domain), ["hava.example"]);
  assert.deepEqual(s.search({ query: "izmir", limit: 10 }).map((e) => e.domain), ["hava.example"]); // İ → i (Turkish folding)
  assert.deepEqual(s.search({ query: "DOVIZ", limit: 10 }).map((e) => e.domain), ["kur.example"]); // ö → o (Turkish folding)
  assert.deepEqual(s.search({ query: "100%", limit: 10 }).map((e) => e.domain), ["hava.example"]);
  assert.deepEqual(s.search({ query: "a%z", limit: 10 }).map((e) => e.domain), []); // % isn't a wildcard (it would match "Weather … İzmir" if it were)
  assert.deepEqual(s.search({ limit: 10 }).map((e) => e.domain), ["kur.example", "hava.example"]); // newest first, no suspended one
  s.put({ ...base, payTo: [b] });
  assert.deepEqual(s.get("hava.example")!.payTo, [b]);
  assert.equal(s.remove(ACC, "hava.example"), true);
  assert.equal(s.get("hava.example"), undefined);
  assert.equal(s.byAccount(ACC).length, 2);
});

test("public /directory: search, single domain (suspended too), the account id doesn't leak, rate limit", async () => {
  const store = new MemoryDirectoryStore();
  const a = privateKeyToAccount(generatePrivateKey()).address;
  store.put({ domain: "hava.example", account: ACC, serviceName: "Hava", description: "d", payTo: [a], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  store.put({ domain: "bad.example", account: ACC, serviceName: "K", description: "", payTo: [a], status: "suspended", verifiedAt: 1, checkedAt: 1, failCount: 3, suspendedReason: "x" });
  const { dir } = setup({ store });
  const app = new Hono();
  mountPublicDirectory(app, dir, { clientIp: () => "1.2.3.4", perMinute: 3, now: () => 100 });
  const list = (await (await app.request("/directory")).json()) as { sellers: Record<string, unknown>[] };
  assert.deepEqual(list.sellers.map((x) => x.domain), ["hava.example"]);
  assert.equal("account" in list.sellers[0], false);
  const one = (await (await app.request("/directory?domain=BAD.example")).json()) as { sellers: { status: string }[] };
  assert.equal(one.sellers[0].status, "suspended");
  assert.equal((await app.request("/directory?query=hava")).status, 200);
  assert.equal((await app.request("/directory")).status, 429);
  const six = new Hono();
  let n = 0;
  mountPublicDirectory(six, dir, { clientIp: () => `2001:db8::${++n}`, perMinute: 3, now: () => 100 });
  for (let i = 0; i < 3; i++) assert.equal((await six.request("/directory")).status, 200);
  assert.equal((await six.request("/directory")).status, 429); // the fourth address of one IPv6 network
});

test("local MCP: the directory is read remotely, domain lookups cached; when the service is down a stale copy, an error if there's none", async () => {
  let up = true;
  let hits = 0;
  const clock = { now: 0 };
  const src = remoteDirectorySource({
    url: "https://app.allotr.example/directory",
    now: () => clock.now,
    fetch: (async (u: URL) => {
      hits++;
      if (!up) throw new Error("no connection");
      const d = u.searchParams.get("domain");
      return Response.json({ sellers: d === "hava.example" ? [{ domain: d, serviceName: "Hava", description: "", payTo: [], status: "verified", verifiedAt: 1 }] : [] });
    }) as typeof fetch,
  });
  assert.equal((await src.lookup("Hava.example"))?.domain, "hava.example");
  assert.equal(await src.lookup("missing.example"), undefined);
  await src.lookup("hava.example");
  assert.equal(hits, 2); // from the cache
  up = false;
  clock.now += 7200;
  assert.equal((await src.lookup("hava.example"))?.domain, "hava.example"); // expired but a stale copy
  await assert.rejects(src.lookup("none.example"), /no connection/);
});

test("localDirectorySource: only verified ones in search, lookup is case-insensitive", async () => {
  const store = new MemoryDirectoryStore();
  store.put({ domain: "a.example", account: ACC, serviceName: "A", description: "", payTo: [], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  const src = localDirectorySource(store);
  assert.equal((await src.search(undefined, 10)).length, 1);
  assert.equal((await src.lookup("A.EXAMPLE"))?.domain, "a.example");
});

test("allotr.json that is valid JSON but not an object (null, a list, a string) is a file_json error", async () => {
  const { w, dir, proof } = setup();
  const seller = privateKeyToAccount(generatePrivateKey());
  for (const body of [null, [], "x", true]) {
    w.files.set("null.example", body);
    await assert.rejects(fetchWellKnown("null.example", w.fetch), (e: unknown) => e instanceof DirectoryError && e.code === "file_json", JSON.stringify(body));
  }
  await assert.rejects(dir.register(ACC, "null.example", [await proof(seller, "null.example")]), (e: unknown) => e instanceof DirectoryError && e.code === "file_json");
});

test("lookups treat a trailing dot and capitals as the same domain", async () => {
  const store = new MemoryDirectoryStore();
  store.put({ domain: "dot.example", account: ACC, serviceName: "Dot", description: "", payTo: [], status: "suspended", verifiedAt: 1, checkedAt: 1, failCount: 3, suspendedReason: "verification: x" });
  const local = localDirectorySource(store);
  assert.equal((await local.lookup("Dot.Example."))?.status, "suspended");
  const asked: string[] = [];
  const remote = remoteDirectorySource({
    url: "https://dir.test/directory",
    fetch: (async (u: URL | string) => {
      asked.push(String(u));
      return Response.json({ sellers: [], flags: [] });
    }) as typeof fetch,
  });
  await remote.lookup("Dot.Example.");
  await remote.flags("Dot.Example.");
  assert.ok(asked.every((u) => /dot\.example(&|$)/.test(u)), asked.join(" "));
});

test("the daily recheck runs one round at a time with a few fetches in parallel", async () => {
  const store = new MemoryDirectoryStore();
  const clock = { now: 1_800_000_000 };
  for (let i = 0; i < 12; i++)
    store.put({ domain: `s${i}.example`, account: ACC, serviceName: "", description: "", payTo: [], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  let open = 0, most = 0, fetches = 0;
  const waiting: (() => void)[] = [];
  const dir = new SellerDirectory({
    store,
    fetch: async () => {
      fetches++;
      most = Math.max(most, ++open);
      await new Promise<void>((r) => waiting.push(r));
      open--;
      return Response.json({ allotr: 1, account: ACC, payTo: ["0x152E00302964c464f09840c3558284343a17781D"] });
    },
    verify: async () => true,
    now: () => clock.now,
  });
  const first = dir.recheckDue();
  const second = dir.recheckDue(); // joins the running round instead of fetching the same sites again
  assert.equal(first, second);
  while (fetches < 12 || waiting.length) {
    await new Promise((r) => setTimeout(r, 1));
    waiting.splice(0).forEach((r) => r());
  }
  const out = await first;
  assert.equal(out.length, 12);
  assert.equal(fetches, 12);
  assert.ok(most > 1 && most <= 5, `parallel fetches: ${most}`);
  assert.ok(out.every((e) => e.checkedAt === clock.now));
});

test("a seller Allotr is closed to can't register again, with a new name or a new address", async () => {
  const asked: unknown[] = [], s = setup(), pay = privateKeyToAccount(generatePrivateKey());
  const dir = new SellerDirectory({ store: new MemoryDirectoryStore(), fetch: s.w.fetch, verify: async () => true, now: () => s.clock.now, closed: (e) => (asked.push(e), e.account === ACC) });
  for (const account of [ACC, "acc-2"]) s.w.files.set(`${account.toLowerCase()}.example`, { allotr: 1, account, payTo: [pay.address], serviceName: "New name", description: "" });
  await assert.rejects(dir.register(ACC, `${ACC.toLowerCase()}.example`, [await s.proof(pay, "x")]), (e: { code?: string }) => e.code === "seller_refused");
  assert.equal(dir.store.search({ limit: 10 }).length, 0);
  assert.deepEqual(asked, [{ domain: `${ACC.toLowerCase()}.example`, account: ACC, payTo: [pay.address] }]);
  assert.equal((await dir.register("acc-2", "acc-2.example", [await s.proof(pay, "x")])).status, "verified");
});
