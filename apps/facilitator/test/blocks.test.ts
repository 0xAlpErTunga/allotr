// Sellers Allotr is closed to (billing/blocks.ts), and the stop switch at the facilitator.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { ERR } from "@allotrxyz/shared";
import { createApp } from "../src/app.ts";
import { BillingStore, SellerBlocks, blockTarget, createBilling, ethUsdSource } from "../src/billing/index.ts";
import { NOT_BLOCKED, siteOf } from "../src/billing/blocks.ts";
import { resourceKey } from "../src/discovery/index.ts";
import { ASSET, FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const WHY = "sells what is illegal";
const A = `0x${"Ab".repeat(20)}`, B = `0x${"cd".repeat(20)}`;

test("a closed site takes everything under it along, and nothing that only looks like it", () => {
  const b = new SellerBlocks(new DatabaseSync(":memory:"));
  b.add("admin", WHY, [blockTarget("host", "Evil.Example.")]);
  for (const host of ["evil.example", "www.evil.example", "a.b.evil.example", "EVIL.example", "evil.example."]) assert.ok(b.blocked({ host }), host);
  for (const host of ["notevil.example", "evil.example.com", "example", "evil-example.com"]) assert.equal(b.blocked({ host }), undefined, host);
});

test("a closed payment address stays closed at another site, however it is written", () => {
  const b = new SellerBlocks(new DatabaseSync(":memory:"));
  b.add("admin", WHY, [blockTarget("payTo", A)]);
  assert.ok(b.blocked({ host: "new-name.example", payTo: A.toLowerCase() }));
  assert.ok(b.blocked({ payTo: A.toUpperCase().replace("0X", "0x") }));
  assert.equal(b.blocked({ payTo: B }), undefined);
});

test("opening again undoes one decision only, and says who did both", () => {
  const b = new SellerBlocks(new DatabaseSync(":memory:"), () => 5);
  const one = b.add("ann", WHY, [blockTarget("host", "evil.example"), blockTarget("payTo", A)]);
  const two = b.add("bob", WHY, [blockTarget("payTo", A)]);
  b.lift(one.id, "cem", "a mistake");
  assert.equal(b.blocked({ host: "evil.example" }), undefined);
  assert.ok(b.blocked({ payTo: A }));
  assert.throws(() => b.lift(one.id, "cem", ""), /not_found|not found/i);
  b.lift(two.id, "cem", "");
  assert.equal(b.blocked({ payTo: A }), undefined);
  assert.deepEqual([b.get(one.id)!.by, b.get(one.id)!.liftedBy, b.get(one.id)!.liftNote], ["ann", "cem", "a mistake"]);
  assert.equal(b.list({ open: true }).length, 0);
  assert.equal(b.list().length, 2);
});

test("what would close more than one seller, or us, isn't a target", () => {
  const ours = ["allotr.xyz", "app.allotr.xyz", "allotrapis.com"];
  for (const [kind, value] of [
    ["host", "workers.dev"], ["host", "vercel.app"], ["host", "co.uk"], ["host", "xyz"], ["host", "allotr.xyz"], ["host", "allotrapis.com"], ["host", "https://evil.example"], ["host", "evil.example/x"],
    ["host", ""], ["host", 7], ["payTo", "0x12"], ["payTo", ""], ["account", "a b"], ["account", "a'; DROP"], ["name", "x"],
  ] as const) assert.throws(() => blockTarget(kind, value, ours), (e: { code?: string }) => e.code === "bad_request", `${kind} ${value}`);
  assert.deepEqual(blockTarget("host", "bad.workers.dev", ours), { kind: "host", value: "bad.workers.dev" });
  assert.deepEqual(blockTarget("host", "someone.allotrapis.com", ours), { kind: "host", value: "someone.allotrapis.com" });
});

test("a reason and a target are needed", () => {
  const b = new SellerBlocks(new DatabaseSync(":memory:"));
  assert.throws(() => b.add("a", "short", [blockTarget("payTo", A)]));
  assert.throws(() => b.add("a", WHY, []));
  assert.equal(b.list().length, 0);
});

test("the catalog query leaves closed sellers out by address, account and site", () => {
  const db = new DatabaseSync(":memory:"), b = new SellerBlocks(db);
  db.exec("CREATE TABLE d (account TEXT, pay_to TEXT, origin TEXT)");
  for (const r of [["a", A, "https://one.example"], ["b", B, "https://evil.example"], ["b2", B, "https://x.evil.example:8443"], ["b3", B, "https://notevil.example"], ["c", B, "https://three.example"]])
    db.prepare("INSERT INTO d VALUES (?, ?, ?)").run(...r);
  const shown = () => db.prepare(`SELECT origin FROM d WHERE ${NOT_BLOCKED} ORDER BY origin`).all().map((r) => r.origin);
  assert.equal(shown().length, 5);
  b.add("admin", WHY, [blockTarget("payTo", A), blockTarget("host", "evil.example"), blockTarget("account", "c")]);
  assert.deepEqual(shown(), ["https://notevil.example"]);
});

function service(stopped?: () => { at: number } | undefined) {
  const chain = new FakeChain(), writer = new FakeWriter(chain), store = new BillingStore(":memory:", { now }), f = fixture();
  const billing = createBilling({ store, log: () => {}, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), receipt: async () => ({ status: "success", gasUsed: 85_684n, effectiveGasPrice: 1_000_000n, l1Fee: 0n }) });
  store.addPayTo("acc1", f.payTo);
  const { secret } = store.createKey("acc1", "test");
  const app = createApp(createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now }), { billing, ...(stopped ? { stopped } : {}) });
  const post = async (path: string, body: unknown, key: string | null = secret) => {
    const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return { store, writer, post, f };
}

test("nobody is paid through us at a closed address: neither verified nor settled", async () => {
  const w = service(), { f } = w, req = await f.request();
  assert.equal((await w.post("/verify", req)).body.isValid, true);
  w.store.blocks.add("admin", WHY, [blockTarget("payTo", f.payTo)]);
  for (const key of [undefined, null]) {
    const v = await w.post("/verify", req, key);
    assert.deepEqual([v.body.isValid, v.body.invalidReason], [false, ERR.sellerClosed]);
  }
  const s = await w.post("/settle", req);
  assert.equal(s.body.success, false);
  assert.equal(s.body.errorReason, ERR.sellerClosed);
  assert.equal(w.writer.sent.length, 0);
});

test("a closed account's keys stop, whatever address it has added since", async () => {
  const w = service(), req = await w.f.request();
  w.store.blocks.add("admin", WHY, [blockTarget("account", "acc1")]);
  assert.equal((await w.post("/settle", req)).body.success, false);
  assert.equal((await w.post("/verify", req)).body.isValid, false);
  assert.equal(w.writer.sent.length, 0);
});

test("stopped: no new payment is accepted, but one verified just before is still settled for two minutes", async () => {
  const stop: { s?: { at: number } } = {};
  const w = service(() => stop.s), { f } = w;
  stop.s = { at: Math.floor(Date.now() / 1000) - 5 };
  const v = await w.post("/verify", await f.request());
  assert.deepEqual([v.status, v.body.error], [503, "paused"]);
  assert.equal((await w.post("/settle", await f.request())).body.success, true);
  const had = w.writer.sent.length;
  stop.s = { at: Math.floor(Date.now() / 1000) - 121 };
  assert.equal((await w.post("/settle", await f.request())).status, 503);
  assert.equal(w.writer.sent.length, had);
  stop.s = undefined;
  assert.equal((await w.post("/verify", await f.request())).status, 200);
});

test("a name many share is refused whatever cloud it is, and one site there isn't", () => {
  for (const host of ["a.run.app", "us-east-1.on.aws", "execute-api.us-east-1.amazonaws.com", "modal.run", "replit.dev", "azurecontainerapps.io", "r2.dev", "ngrok.dev", "org.uk", "com.mx", "co.nz", "azure.com", "run.app", "eastus.azurecontainerapps.io", "westeurope.cloudapp.azure.com", "s3-website-us-east-1.amazonaws.com", "s3.amazonaws.com", "uk.com", "pythonanywhere.com", "gen.tr", "us-central1.run.app", "eastus-01.azurewebsites.net", "us-east-1.elasticbeanstalk.com", "r.appspot.com", "fra1.digitaloceanspaces.com", "dualstack.us-east-1.amazonaws.com", "newzealandnorth.cloudapp.azure.com", "web.id", "hstgr.cloud", "azure.com", "kawasaki.jp"])
    assert.throws(() => blockTarget("host", host), /shared by many|bad_request/, host);
  for (const host of ["evil-1.a.run.app", "abc123.execute-api.us-east-1.amazonaws.com", "evil.r2.dev", "evil.com.mx", "evil.io", "evil.co", "me.com", "x.lambda-url.us-east-1.on.aws", "evil.westeurope.cloudapp.azure.com", "abc.us-east-1.awsapprunner.com", "bucket.s3.amazonaws.com", "name.eastus2.azurestaticapps.net", "web.de", "info.ai", "go.ai", "svc-123.us-central1.run.app", "svc-abc.a.run.app", "x-1a2b.eastus-01.azurewebsites.net", "shop.us-east-1.elasticbeanstalk.com", "p.uc.r.appspot.com", "vps1.hstgr.cloud", "evil.web.id", "city.kawasaki.jp"]) assert.equal(blockTarget("host", host).value, host);
  assert.deepEqual(["api.shop.com", "x.y.name.workers.dev", "www.shop.com.tr", "shop.com", "abc.execute-api.eu-west-1.amazonaws.com"].map(siteOf), ["shop.com", "name.workers.dev", "shop.com.tr", "shop.com", "abc.execute-api.eu-west-1.amazonaws.com"]);
  assert.throws(() => blockTarget("payTo", A.toUpperCase().replace("0X", "0x"), [A.toLowerCase()]));
});

test("a closed site is refused at the facilitator too when the payment names it, whatever address is paid", async () => {
  const w = service(), base = await w.f.request(), at = (url: string) => ({ ...base, paymentPayload: { ...base.paymentPayload, resource: { url } } });
  w.store.blocks.add("admin", WHY, [blockTarget("host", "evil.example")]);
  assert.equal((await w.post("/verify", at("https://api.evil.example./x"))).body.invalidReason, ERR.sellerClosed);
  assert.equal((await w.post("/settle", at("https://evil.example/x"))).body.errorReason, ERR.sellerClosed);
  assert.equal((await w.post("/verify", at("https://good.example/x"))).body.isValid, true);
  assert.equal((await w.post("/verify", at("nonsense"))).body.isValid, true);
  // the seller reads why, and it isn't called sanctioned
  assert.equal(w.store.listRejections("acc1")[0]!.detail, "seller_closed");
  assert.equal(w.writer.sent.length, 0);
});

test("a listing can't dodge its closing with a dot at the end of the name", () => {
  assert.deepEqual(resourceKey("https://evil.example./a"), { resource: "https://evil.example/a", origin: "https://evil.example", path: "/a" });
});

test("every address that can be paid can be closed: IPv6, a name with _, in its own letters, with many parts", () => {
  const long = "a.b.c.d.e.f.g.h.i.j.k.example.com";
  for (const [typed, value, paid] of [
    ["[2606:4700:0::1111]", "[2606:4700::1111]", "https://[2606:4700:0:0::1111]:8443/x"], ["my_api.example.com", "my_api.example.com", "https://my_api.example.com/x"],
    ["bücher.example", "xn--bcher-kva.example", "https://bücher.example/"], [long, long, `https://${long}/`], ["1.2.3.4", "1.2.3.4", "https://1.2.3.4/"],
  ] as const) {
    const b = new SellerBlocks(new DatabaseSync(":memory:")), t = blockTarget("host", typed);
    assert.equal(t.value, value);
    b.add("admin", WHY, [t]);
    assert.ok(b.blocked({ host: new URL(paid).hostname }), typed);
    assert.equal(b.blocked({ host: "other.example" }), undefined);
  }
  for (const no of ["[::1", "a b.example", "evil.example/path", "x@evil.example", "evil.example:8443", "my_api.workers.dev/x", "%65vil.example"]) assert.throws(() => blockTarget("host", no), (e: { code?: string }) => e.code === "bad_request", no);
  assert.throws(() => blockTarget("host", "workers.dev"));
});
