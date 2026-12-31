// The hosted facilitator's fee layer: fee calculation, price source, ledger and keyed /settle.
// No chain access: fake chain + real signatures; receipt and price readers are fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { ERR, NETWORKS } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import { KeyLimit, Regulars } from "../src/limits.ts";
import {
  BillingStore, keyPrefixFor, createBilling, ethUsdSource, formatUsd, gasCostMicroUsdc, gasCostWei, parseUsd, settlementFee,
  type GasReceipt,
} from "../src/billing/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

// Receipt of a real settlement on Base Sepolia (2026-11-27): 85 684 gas × 0.006 gwei + L1 data fee.
const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
const ETH_USD = 166_810_000_000n; // $1668.10 (Chainlink format, 8 decimals)

// ── Fee calculation ──────────────────────────────────────────────────────

test("fee: cost × 1.25 with a real receipt, rounded up", () => {
  const cost = gasCostWei(REAL);
  assert.equal(cost, 525_686_101_205n);
  assert.equal(gasCostMicroUsdc(cost, ETH_USD), 877n); // ≈ 0.000877 $
  assert.equal(settlementFee(cost, ETH_USD), 1097n); // ≈ 0.001097 USDC (above the minimum fee)
});

test("fee: at least 0.001 USDC with cheap gas, grows proportionally with expensive gas", () => {
  assert.equal(settlementFee(gasCostWei({ ...REAL, effectiveGasPrice: 1_000_000n, l1Fee: 0n }), ETH_USD), 1000n);
  // 10× gas price: cost ~$0.00858 → fee ~0.0107
  const fee = settlementFee(gasCostWei({ ...REAL, effectiveGasPrice: 60_000_000n }), ETH_USD);
  assert.equal(fee, 10_744n);
  // custom tariff
  assert.equal(settlementFee(0n, ETH_USD, { multiplierBps: 10_000, min: 5n }), 5n);
  assert.throws(() => settlementFee(1n, 0n), /invalid/);
});

test("price: parseUsd / formatUsd", () => {
  assert.equal(parseUsd("1668.10"), ETH_USD);
  assert.equal(parseUsd("1700"), 170_000_000_000n);
  assert.equal(formatUsd(ETH_USD), "1668.10");
  for (const bad of ["", "-1", "0", "1,5", "abc", "1.123456789"]) assert.throws(() => parseUsd(bad), /price/, bad);
});

// ── Price source ─────────────────────────────────────────────────────────

test("price source: Chainlink is used and cached when fresh; decimals converted to 8", async () => {
  let t = 1_800_000_000_000;
  let reads = 0;
  const src = ethUsdSource({
    read: async () => (reads++, { answer: 1668_100_000_000_000_000_000n, decimals: 18, updatedAt: t / 1000 - 60 }),
    now: () => t,
  });
  assert.deepEqual(await src.get(), { price: ETH_USD, source: "chainlink", updatedAt: t / 1000 - 60 });
  await src.get();
  assert.equal(reads, 1); // cache
  t += 61_000;
  await src.get();
  assert.equal(reads, 2);
});

test("price source: stale or unreadable Chainlink → fallback; error without a fallback", async () => {
  const t = 1_800_000_000_000;
  const reasons: string[] = [];
  const stale = ethUsdSource({ read: async () => ({ answer: ETH_USD, decimals: 8, updatedAt: t / 1000 - 7200 }), fixed: 170_000_000_000n, now: () => t, onFallback: (r) => reasons.push(r) });
  assert.equal((await stale.get()).source, "fixed");
  assert.match(reasons[0]!, /stale/);

  const broken = ethUsdSource({ read: async () => { throw new Error("RPC down"); }, fixed: 170_000_000_000n, now: () => t });
  assert.deepEqual(await broken.get(), { price: 170_000_000_000n, source: "fixed", updatedAt: t / 1000 });

  const none = ethUsdSource({ read: async () => { throw new Error("RPC down"); }, now: () => t });
  await assert.rejects(none.get(), /fallback price/);
  await assert.rejects(ethUsdSource({ read: async () => ({ answer: 0n, decimals: 8, updatedAt: t / 1000 }), now: () => t }).get(), /invalid/);
});

// ── Ledger ───────────────────────────────────────────────────────────────

test("API key prefix follows the network: alk_live_ only on a mainnet", () => {
  assert.equal(keyPrefixFor(NETWORKS["base-sepolia"]), "alk_test_");
  assert.equal(keyPrefixFor(NETWORKS.base), "alk_live_");
  assert.equal(keyPrefixFor(undefined), "alk_test_");
});

test("ledger: the key is shown once, only its hash is stored, it stops working once revoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-billing-"));
  try {
    const path = join(dir, "b.db");
    const store = new BillingStore(path);
    const { key, secret } = store.createKey("acc1", "production");
    assert.match(secret, /^alk_test_[A-Za-z0-9_-]{43}$/);
    assert.equal(key.prefix, secret.slice(0, 16));
    assert.equal(store.findActiveKey(secret)?.id, key.id);
    assert.equal(store.findActiveKey(secret + "x"), undefined);
    store.close();
    // The key itself isn't in the file (only SHA-256)
    for (const f of [path, `${path}-wal`]) {
      try {
        assert.equal(readFileSync(f).includes(secret.slice(9)), false, f);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const again = new BillingStore(path);
    assert.equal(again.revokeKey("other-account", key.id), false); // someone else's key can't be revoked
    assert.equal(again.revokeKey("acc1", key.id), true);
    assert.equal(again.findActiveKey(secret), undefined);
    assert.equal(again.listKeys("acc1")[0]?.revokedAt !== undefined, true);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger: payTo is case-insensitive and per account; a fee row isn't written twice", () => {
  const store = new BillingStore(":memory:");
  const to = "0x00000000000000000000000000000000000000Ab";
  store.addPayTo("acc1", to);
  store.addPayTo("acc1", to); // adding again is fine
  assert.equal(store.isPayToAllowed("acc1", to.toLowerCase()), true);
  assert.equal(store.isPayToAllowed("acc2", to), false);
  assert.equal(store.listPayTo("acc1").length, 1);

  const c = { txHash: `0x${"aa".repeat(32)}` as Hex, account: "acc1", keyId: "k", payer: to, payTo: to, amount: "1000" } as const;
  assert.equal(store.insertCharge(c), true);
  assert.equal(store.insertCharge({ ...c, txHash: c.txHash.toUpperCase().replace("0X", "0x") as Hex }), false);
  assert.equal(store.pendingCharges().length, 1);
  store.setChargeFee(c.txHash, { gasUsed: 1n, gasPrice: 2n, l1Fee: 3n, ethUsd: ETH_USD, priceSource: "chainlink", fee: 1097n });
  store.setChargeFee(c.txHash, { gasUsed: 9n, gasPrice: 9n, l1Fee: 9n, ethUsd: 9n, priceSource: "x", fee: 9n }); // a computed fee doesn't change
  assert.equal(store.getCharge(c.txHash)?.fee, "1097");
  assert.equal(store.pendingCharges().length, 0);
  assert.deepEqual(store.feeStats(0), { count: 1, total: 1097n });
  assert.equal(store.removePayTo("acc1", to), true);
  assert.equal(store.isPayToAllowed("acc1", to), false);
  store.close();
});

test("ledger: works in the same file as the MCP database, doesn't touch user_version; old code doesn't open a newer schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-billing-"));
  try {
    const path = join(dir, "shared.db");
    const mcp = new DatabaseSync(path);
    mcp.exec("PRAGMA user_version = 4; CREATE TABLE accounts (id TEXT PRIMARY KEY)");
    mcp.close();

    new BillingStore(path).close();
    const db = new DatabaseSync(path);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'accounts'").get());
    db.prepare("UPDATE fac_meta SET value = '99' WHERE key = 'schema_version'").run();
    db.close();
    assert.throws(() => new BillingStore(path), /schema version 99/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Keyed /settle ────────────────────────────────────────────────────────

const post = (body: unknown, key?: string) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
  body: JSON.stringify(body),
});

function hosted(opts: { receipt?: (h: Hex) => Promise<GasReceipt | null>; store?: BillingStore; sanctioned?: (a: string) => Promise<boolean> } = {}) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = opts.store ?? new BillingStore(":memory:");
  const logs: string[] = [];
  const billing = createBilling({
    store,
    receipt: opts.receipt ?? (async () => REAL),
    ethUsd: ethUsdSource({ fixed: ETH_USD }),
    log: (m) => logs.push(m),
  });
  const { secret, key } = store.createKey("acc1", "test");
  return { app: createApp(facilitator, { billing, ...(opts.sanctioned ? { sanctioned: opts.sanctioned } : {}) }), writer, store, billing, secret, key, logs };
}

test("keyed mode: /settle without a key or with an invalid one is 401, nothing is sent; /verify is open", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();

  const noKey = await h.app.request("/settle", post(req));
  assert.equal(noKey.status, 401);
  assert.match(noKey.headers.get("www-authenticate") ?? "", /^Bearer/);
  assert.equal(((await noKey.json()) as { error: string }).error, "api_key_required");
  assert.equal((await h.app.request("/settle", post(req, "alk_test_yanlisanahtaryanlisanahtar"))).status, 401);
  assert.equal((await h.app.request("/settle", { ...post(req), headers: { authorization: `Basic ${h.secret}` } })).status, 401);

  h.store.revokeKey("acc1", h.key.id);
  assert.equal((await h.app.request("/settle", post(req, h.secret))).status, 401);
  assert.equal(h.writer.sent.length, 0);

  const v = await h.app.request("/verify", post(req));
  assert.equal(v.status, 200);
  assert.equal(((await v.json()) as { isValid: boolean }).isValid, true);
});

test("keyed mode: a payTo that isn't allowed is 403, nothing is sent", async () => {
  const h = hosted();
  const req = await fixture().request(); // payTo not on the list
  const res = await h.app.request("/settle", post(req, h.secret));
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { error: string }).error, "pay_to_not_allowed");
  assert.equal(h.writer.sent.length, 0);
  // recorded for the seller's panel (before this they only saw it in their own server's logs)
  const [r] = h.store.listRejections("acc1");
  assert.equal(r!.code, "pay_to_not_allowed");
  assert.equal(r!.payTo.toLowerCase(), req.paymentRequirements.payTo.toLowerCase());
});

test("keyed mode: /verify with a key checks payTo (403 before the seller runs its handler); without a key it stays open", async () => {
  const h = hosted();
  const req = await fixture().request(); // payTo not on the list
  const keyed = await h.app.request("/verify", post(req, h.secret));
  assert.equal(keyed.status, 403);
  assert.equal(((await keyed.json()) as { error: string }).error, "pay_to_not_allowed");
  assert.equal(h.store.listRejections("acc1")[0]!.code, "pay_to_not_allowed");
  assert.equal((await h.app.request("/verify", post(req))).status, 200); // keyless: public verify
  assert.equal((await h.app.request("/verify", post(req, "alk_test_yanlisanahtaryanlisanahtar"))).status, 200); // invalid key = keyless
});

test("keyed mode: settlement_pending isn't reported as a failed settlement", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  h.writer.receiptMode = "timeout";
  const res = (await (await h.app.request("/settle", post(await f.request(), h.secret))).json()) as { errorReason: string };
  assert.equal(res.errorReason, ERR.settlementPending);
  assert.equal(h.store.listRejections("acc1").length, 0);
});

test("keyed mode: a successful settlement is written to the ledger, the fee computed from the receipt; a repeated request writes no second fee", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();

  const res = await h.app.request("/settle", post(req, h.secret));
  assert.equal(res.status, 200);
  const s = (await res.json()) as { success: boolean; transaction: Hex };
  assert.equal(s.success, true);
  await new Promise((r) => setImmediate(r)); // the background fee calculation

  const charge = h.store.getCharge(s.transaction)!;
  assert.equal(charge.account, "acc1");
  assert.equal(charge.keyId, h.key.id);
  assert.equal(charge.amount, "10000");
  assert.equal(charge.fee, "1097");
  assert.equal(charge.priceSource, "fixed");
  assert.equal(charge.gasUsed, "85684");
  assert.ok(h.store.listKeys("acc1")[0]?.lastUsedAt);

  // Same check again: the core answers from its record (duplicate, no second delivery), no new transaction and no new fee
  const again = (await (await h.app.request("/settle", post(req, h.secret))).json()) as { success: boolean; errorReason: string; transaction: Hex };
  assert.equal(again.success, false);
  assert.equal(again.errorReason, ERR.duplicateSettlement);
  assert.equal(again.transaction, s.transaction);
  assert.equal(h.writer.sent.length, 1);
  assert.equal(h.store.listCharges("acc1").length, 1);
});

test("keyed mode: if the receipt is late the fee waits and is computed later", async () => {
  let ready = false;
  const h = hosted({ receipt: async () => (ready ? REAL : null) });
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const s = (await (await h.app.request("/settle", post(await f.request(), h.secret))).json()) as { transaction: Hex };
  await new Promise((r) => setImmediate(r));
  assert.equal(h.store.getCharge(s.transaction)?.fee, undefined);
  assert.equal(h.store.getCharge(s.transaction)?.feeError, "no receipt yet");

  ready = true;
  assert.equal(await h.billing.processPending(), 1);
  assert.equal(h.store.getCharge(s.transaction)?.fee, "1097");
  assert.equal(h.store.getCharge(s.transaction)?.feeError, undefined);
});

test("keyed mode: if the ledger can't be written the settlement response is still successful (the money moved)", async () => {
  class BrokenStore extends BillingStore {
    override insertCharge(): boolean {
      throw new Error("database is locked");
    }
  }
  const h = hosted({ store: new BrokenStore(":memory:") });
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const res = await h.app.request("/settle", post(await f.request(), h.secret));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { success: boolean }).success, true);
  assert.match(h.logs.join("\n"), /could NOT be written/);
});

test("keyed mode: GET /pricing announces the tariff and the last 24 hours; no /pricing in keyless mode", async () => {
  const h = hosted();
  const p = (await (await h.app.request("/pricing")).json()) as Record<string, unknown>;
  assert.equal(p.multiplier, 1.25);
  assert.equal(p.minFee, "1000");
  assert.equal(p.ethUsd, "1668.10");
  assert.deepEqual(p.last24h, { settlements: 0, averageFee: null });

  const open = createApp(createFacilitator({ chain: new FakeChain(), writer: new FakeWriter(), store: new MemorySettlementStore(), networks, now }));
  assert.equal((await open.request("/pricing")).status, 404);
});

// ── Rate limits, body limit, internal key (F4) ───────────────────────────

test("rate limits: /verify per IP; invalid key attempts per IP; /settle per key; 429 + Retry-After", async () => {
  let t = 1_800_000_000_000;
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const billing = createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) });
  const app = createApp(facilitator, {
    billing,
    limits: { clientIp: (r) => r.headers.get("x-allotr-client-ip") ?? "?", perIpPerMinute: 2, badAuthPerIpPerMinute: 2, settlePerKeyPerSecond: 1, settlePerKeyPerMinute: 5, settleMaxWaitMs: 0, now: () => t },
  });
  const ip = (a: string) => ({ "x-allotr-client-ip": a });
  const f = fixture();
  const req = await f.request();
  const v = (a: string) => app.request("/verify", { method: "POST", headers: { "content-type": "application/json", ...ip(a) }, body: JSON.stringify(req) });
  assert.equal((await v("1.1.1.1")).status, 200);
  assert.equal((await v("1.1.1.1")).status, 200);
  const limited = await v("1.1.1.1");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await v("2.2.2.2")).status, 200); // another IP isn't affected
  // One IPv6 network is one client, however many of its addresses it uses
  assert.deepEqual([(await v("2001:db8:1:1::1")).status, (await v("2001:db8:1:1::2")).status, (await v("2001:db8:1:1::3")).status, (await v("2001:db8:1:2::3")).status], [200, 200, 429, 200]);

  const bad = () => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alk_test_yanlisyanlisyanlisyanlis", ...ip("3.3.3.3") }, body: JSON.stringify(req) });
  assert.equal((await bad()).status, 401);
  assert.equal((await bad()).status, 401);
  assert.equal((await bad()).status, 429); // key guessing is slowed down
  // A valid key from the same address isn't caught by someone else's guessing (shared egress, NAT)
  const neighbour = store.createKey("acc-neighbour", "k");
  store.addPayTo("acc-neighbour", f.payTo);
  const fromBlockedIp = await app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${neighbour.secret}`, ...ip("3.3.3.3") }, body: JSON.stringify(await f.request()) });
  assert.equal(fromBlockedIp.status, 200);
  assert.equal((await fromBlockedIp.json()).success, true);
  assert.equal((await bad()).status, 429); // the guesser stays blocked

  const { secret } = store.createKey("acc", "k");
  store.addPayTo("acc", f.payTo);
  const settle = async () => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...ip("4.4.4.4") }, body: JSON.stringify(await f.request()) });
  assert.equal((await settle()).status, 200);
  assert.equal((await settle()).status, 429); // saniyede 1
  t += 1_000;
  assert.equal((await settle()).status, 200);
  t += 61_000;
  assert.equal((await v("1.1.1.1")).status, 200); // the window expired

  // keyed /verify: per key (its own bucket), not per IP
  t += 61_000;
  const kv = (a: string) => app.request("/verify", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...ip(a) }, body: JSON.stringify(req) });
  assert.equal((await kv("5.5.5.5")).status, 200);
  assert.equal((await kv("6.6.6.6")).status, 429); // another IP, same key: 1 per second
  assert.equal((await settle()).status, 200); // settle's bucket is separate
  for (const a of ["7.7.7.7", "7.7.7.7"]) assert.equal((await v(a)).status, 200); // keyless per IP unaffected
});

test("/verify without a key: from however many addresses, all together get a small part of the chain reads; keys don't notice", async () => {
  let t = 1_800_000_000_000;
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const app = createApp(facilitator, {
    billing: createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) }),
    limits: { clientIp: (r) => r.headers.get("x-allotr-client-ip") ?? "?", now: () => t },
  });
  const f = fixture(), body = JSON.stringify(await f.request()), { secret } = store.createKey("acc", "k");
  store.addPayTo("acc", f.payTo);
  const ask = async (ip: string, more: Record<string, string> = {}) => (await app.request("/verify", { method: "POST", headers: { "content-type": "application/json", "x-allotr-client-ip": ip, ...more }, body })).status;
  const crowd: number[] = [];
  for (let i = 0; i < 40; i++) crowd.push(await ask(`10.0.${i}.1`));
  assert.deepEqual([crowd.filter((s) => s === 200).length, crowd.filter((s) => s === 429).length], [20, 20]);
  assert.equal(await ask("10.0.1.1", { authorization: `Bearer ${secret}` }), 200);
  t += 1_000;
  // A few addresses that ask without end don't take the place of one that asks now and then.
  const few: number[] = [];
  for (let i = 0; i < 100; i++) few.push(await ask(`10.1.${i % 2}.1`));
  assert.equal(few.at(-1), 429);
  t += 1_000;
  for (let i = 0; i < 40; i++) few.push(await ask(`10.1.${i % 2}.1`));
  assert.equal(few.at(-1), 429);
  assert.equal(await ask("10.9.9.9"), 200);
});

test("over a key's per-second limit a settlement waits for its turn; only past the longest wait is it refused", async () => {
  const run = async (settleMaxWaitMs: number, n: number) => {
    const chain = new FakeChain();
    const store = new BillingStore(":memory:");
    const app = createApp(createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now }), {
      billing: createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) }),
      limits: { clientIp: () => "1.1.1.1", settlePerKeyPerSecond: 2, settleMaxWaitMs },
    });
    const f = fixture();
    const { secret } = store.createKey("acc", "k");
    store.addPayTo("acc", f.payTo);
    const reqs = await Promise.all(Array.from({ length: n }, () => f.request()));
    const out = await Promise.all(reqs.map((b) => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(b) })));
    return out.map((r) => r.status).sort();
  };
  const [patient, hurried] = await Promise.all([run(5_000, 5), run(1_100, 6)]);
  assert.deepEqual(patient, [200, 200, 200, 200, 200]);
  assert.deepEqual(hurried, [200, 200, 200, 200, 429, 429]);
});

test("body limit: a request larger than 16 KB is 413", async () => {
  const h = hosted();
  const big = JSON.stringify({ x: "a".repeat(17 * 1024) });
  const r = await h.app.request("/verify", { method: "POST", headers: { "content-type": "application/json" }, body: big });
  assert.equal(r.status, 413);
});

test("internal key: only to our own seller address, without credit and free; another payTo is 403", async () => {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const f = fixture();
  const key = `alk_internal_${"x".repeat(43)}`;
  // There's a credit layer but no fee grant: a normal key would get 402.
  const credit = { reserve: async () => ({ ok: false as const, reason: "no fee grant", limit: 0n, exposure: 0n }) } as unknown as Parameters<typeof createBilling>[0]["credit"];
  const billing = createBilling({ store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }), internal: { key, payTo: [f.payTo] } });
  const app = createApp(facilitator, { billing });
  const post = (body: unknown, k: string) => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${k}` }, body: JSON.stringify(body) });

  const ok = await post(await f.request(), key);
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { success: boolean }).success, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.listCharges("_internal").length, 0); // no fee written
  assert.equal((await post(await fixture().request(), key)).status, 403); // another seller address
  assert.equal((await post(await f.request(), key.slice(0, -1) + "y")).status, 401); // similar but wrong
  assert.equal(writer.sent.length, 1);
});

test("a settlement left pending is billed once its receipt succeeds; a reverted one isn't", async () => {
  const store = new BillingStore(":memory:");
  let receipt: GasReceipt | null = null;
  const billing = createBilling({ store, receipt: async () => receipt, ethUsd: ethUsdSource({ fixed: ETH_USD }) });
  const caller = { account: "acc", keyId: "k1" };
  const tx = `0x${"ab".repeat(32)}` as Hex;
  const s = { txHash: tx, payer: "0x0000000000000000000000000000000000000001", payTo: "0x0000000000000000000000000000000000000002", amount: "10000" };
  const watching = billing.watchPending(caller, s, { everyMs: 5, forMs: 1000 });
  assert.equal(billing.watchPending(caller, { ...s, txHash: s.txHash.toUpperCase().replace("0X", "0x") as Hex }, { everyMs: 5, forMs: 1000 }), watching); // a repeat joins the same watch
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getCharge(tx), undefined); // no receipt yet: nothing billed
  receipt = REAL;
  await watching;
  assert.ok(store.getCharge(tx)?.fee);

  const tx2 = `0x${"cd".repeat(32)}` as Hex;
  receipt = { ...REAL, status: "reverted" };
  await billing.watchPending(caller, { ...s, txHash: tx2 }, { everyMs: 5, forMs: 1000 });
  assert.equal(store.getCharge(tx2), undefined);
});

test("a seller whose owner is in a blocked country can't settle once the week is over; coming back opens it again", async () => {
  const h = hosted();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const at = Math.floor(Date.now() / 1000);
  h.store.setRegionBlock("acc1", at + 3600); // still within the week
  assert.equal((await h.app.request("/verify", post(await f.request(), h.secret))).status, 200);
  h.store.setRegionBlock("acc1", at - 1);
  for (const path of ["/verify", "/settle"]) {
    const res = await h.app.request(path, post(await f.request(), h.secret));
    assert.equal(res.status, 403, path);
    assert.equal(((await res.json()) as { error: string }).error, "region_blocked");
  }
  assert.equal(h.writer.sent.length, 0);
  h.store.setRegionBlock("acc1", null);
  assert.equal(((await (await h.app.request("/settle", post(await f.request(), h.secret))).json()) as { success: boolean }).success, true);
});

test("sanctions list: neither side of a payment may be on it; an unreadable list makes the payment wait", async () => {
  const f = fixture();
  let listed = "", down = false;
  const h = hosted({ sanctioned: async (a) => { if (down) throw new Error("rpc"); return a.toLowerCase() === listed.toLowerCase(); } });
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();
  const payer = (req.paymentPayload.payload as { authorization: { from: string } }).authorization.from;
  for (const who of [payer, f.payTo]) {
    listed = who;
    assert.deepEqual(await (await h.app.request("/verify", post(req))).json(), { isValid: false, invalidReason: "address_not_allowed", payer });
    const r = (await (await h.app.request("/settle", post(req, h.secret))).json()) as { success: boolean; errorReason: string };
    assert.deepEqual([r.success, r.errorReason], [false, "address_not_allowed"]);
  }
  down = true;
  assert.equal((await h.app.request("/settle", post(req, h.secret))).status, 503);
  assert.equal(h.writer.sent.length, 0);
  assert.equal(h.store.listRejections("acc1")[0]!.detail, "address_not_allowed"); // the seller sees why
  down = false;
  listed = "";
  assert.equal(((await (await h.app.request("/settle", post(req, h.secret))).json()) as { success: boolean }).success, true);
});

test("payments that can't go through don't count against a shop's limit: new buyers still get their answer", async () => {
  // 20 such payments a second for a minute, and a new buyer every second, at some moment in between.
  const run = async (kind: "forged" | "empty" | "one wallet") => {
    let t = 1_800_000_000_000;
    const poor = new Set<string>(), chain = new FakeChain();
    chain.balanceOf = async (...[, owner]: unknown[]) => (poor.has(String(owner).toLowerCase()) ? 0n : 1_000_000n);
    const store = new BillingStore(":memory:"), shop = fixture(), { secret } = store.createKey("acc", "k");
    store.addPayTo("acc", shop.payTo);
    const app = createApp(createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now }), {
      billing: createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) }), limits: { clientIp: () => "1.1.1.1", now: () => t },
    });
    const ask = async (body: unknown) => (await (await app.request("/verify", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) })).json()).isValid === true;
    const from = (f: ReturnType<typeof fixture>): Promise<any> => f.request({ auth: { to: shop.payTo }, requirements: { payTo: shop.payTo } });
    const buyer = async (bad = false) => { const f = fixture(); if (bad) poor.add(f.payer.address.toLowerCase()); return from(f); };
    const wallet = fixture(), spam = await Promise.all(Array.from({ length: 40 }, () => (kind === "empty" ? buyer(true) : from(wallet))));
    if (kind === "forged") for (const r of spam) r.paymentPayload.payload.signature = `0x${"11".repeat(64)}1b`;
    let served = 0;
    for (let s = 0; s < 60; s++, t += 1_000) for (let i = 0; i < 20; i++) {
      await ask(spam[(s * 20 + i) % 40]);
      if (i === (s * 7) % 20 && (await ask(await buyer()))) served++;
    }
    return served;
  };
  const served = await Promise.all([run("forged"), run("empty"), run("one wallet")]);
  assert.deepEqual(served.map((n) => n >= 57), [true, true, true], `of 60: ${served}`);
});

test("a shop's regular buyers have places of their own: not taken by new wallets with money, nor by wallets that paid once", async () => {
  // Every second 20 (100 where the limit is five times higher) payments that are never settled, and one purchase of a regular buyer.
  const run = async (kind: "new wallets" | "paid once", seconds: number, times = 1) => {
    let t = 1_800_000_000_000, tx = 0;
    const chain = new FakeChain(), store = new BillingStore(":memory:"), shop = fixture(), { secret } = store.createKey("acc", "k");
    store.addPayTo("acc", shop.payTo);
    const bought = (payer: Hex) => void store.insertCharge({ txHash: `0x${(++tx).toString(16).padStart(64, "0")}`, account: "acc", keyId: "k", payer, payTo: shop.payTo, amount: "10000" });
    const app = createApp(createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now }), {
      billing: createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) }),
      limits: { clientIp: () => "1.1.1.1", now: () => t, settlePerKeyPerSecond: 10 * times, settlePerKeyPerMinute: 300 * times, worthlessPerSecond: 1_000 },
    });
    const ask = async (path: string, body: unknown): Promise<any> => (await app.request(path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) })).json();
    const from = (f: ReturnType<typeof fixture>) => f.request({ auth: { to: shop.payTo }, requirements: { payTo: shop.payTo } });
    const rate = 20 * times, wallets = Array.from({ length: kind === "paid once" ? 20 : 200 * times }, () => fixture()), regulars = Array.from({ length: 10 }, () => fixture());
    if (kind === "paid once") for (const w of wallets) bought(w.payer.address);
    for (const r of regulars) bought(r.payer.address);
    const spam = await Promise.all(wallets.map(from));
    let served = 0;
    for (let s = 0; s < seconds; s++, t += 1_000) for (let i = 0; i < rate; i++) {
      await ask("/verify", spam[(s * rate + i) % spam.length]);
      if (i !== (s * 7) % rate) continue;
      const body = await from(regulars[s % 10]!);
      if ((await ask("/verify", body)).isValid && (await ask("/settle", body)).success && (kind === "new wallets" || s >= 65)) served++;
    }
    return served;
  };
  assert.deepEqual(await Promise.all([run("new wallets", 40), run("paid once", 90)]), [40, 25]);
});

test("what paying is worth in the regular buyers' part of a limit: three requests a payment, thirty at most", () => {
  const ledger = new Map([["shop:0xold", 100], ["shop:0xonce", 1]]);
  const r = new Regulars((shop, payer, most) => Math.min(most, ledger.get(`${shop}:${payer}`) ?? 0));
  const uses = (payer: string, shop = "shop") => { let n = 0; while (r.take(shop, payer)) n++; return n; };
  assert.deepEqual([uses("0xold"), uses("0xonce"), uses("0xnew"), uses("0xold", "other")], [30, 3, 0, 0]);
  assert.equal(uses("0xonce"), 0); // asking doesn't bring them back
  r.paid("shop", "0xnew");
  assert.equal(uses("0xnew"), 3);
  for (let i = 0; i < 100; i++) { assert.ok(r.take("shop", "0xnew") || i === 0); r.take("shop", "0xnew"); r.paid("shop", "0xnew"); } // a buyer that buys never runs out
  assert.equal(new BillingStore(":memory:").paidBy("acc", "0xnot an address", 5), 0);
});

test("a burst waits for its turn at a shop, also while another shop has one: free looks used up means the old way, not a refusal", async () => {
  const chain = new FakeChain(), store = new BillingStore(":memory:");
  chain.balanceOf = async () => 1_000_000n;
  const app = createApp(createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now }), {
    billing: createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }) }), limits: { clientIp: () => "1.1.1.1", settleMaxWaitMs: 15_000, settlePerKeyPerSecond: 100 , worthlessPerSecond: 50 },
  });
  const burst = async (account: string) => {
    const shop = fixture(), { secret } = store.createKey(account, "k");
    store.addPayTo(account, shop.payTo);
    const asks = await Promise.all(Array.from({ length: 200 }, () => fixture().request({ auth: { to: shop.payTo }, requirements: { payTo: shop.payTo } })));
    return (await Promise.all(asks.map((b) => app.request("/verify", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(b) })))).filter((r) => r.status === 429).length;
  };
  assert.deepEqual(await Promise.all([burst("a"), burst("b"), burst("c")]), [0, 0, 0]);
});

test("no honest shop gets less than its limit: only new buyers, or only regular ones", async () => {
  const served = async (regular: boolean) => {
    const limit = new KeyLimit(1_000, 300, 0, () => 1_800_000_000_000);
    let n = 0;
    for (let i = 0; i < 400; i++) if (!(await limit.turn("k", `0x${i}`, regular ? () => {} : undefined))) n++;
    return n;
  };
  assert.deepEqual([await served(false), await served(true)], [300, 300]);
});

test("a name on a payment nobody checked opens neither part of a shop's limit", async () => {
  const limit = new KeyLimit(100, 10, 0, () => 1_800_000_000_000), back: string[] = [];
  const unchecked: number[] = [];
  for (let i = 0; i < 20; i++) unchecked.push(await limit.turn("k", undefined));
  assert.equal(unchecked.filter((w) => w === 0).length, 8); // what everybody has
  assert.equal(await limit.turn("k", "0xregular", () => back.push("unused")), 0);
  assert.deepEqual([back.length, await limit.turn("k", "0xnew")], [0, 0]);
  await limit.turn("k", "0xregular", () => back.push("unused"));
  assert.ok((await limit.turn("k", "0xregular", () => back.push("unused"))) > 0);
  assert.equal(back.length, 1); // refused: what the buyer had left stays its own
});
