// The account's balance at Circle Gateway: when money goes there, how it comes back, and that no answer lost on the way makes the
// books wrong. A real tenant (tools, wallet, credit lots, SQLite) with a fake chain, a fake relay and a fake Circle.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { paymentMiddleware, type FacilitatorClient } from "@allotrxyz/server";
import { GatewayRequestError, NETWORKS, gatewaySpecHash, isGatewayRequirement, type GatewayAccountApi, type GatewayTransfer } from "@allotrxyz/shared";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { LotCredit } from "../src/credit.ts";
import { createTenant, lastGrantOf, type TenantEnv } from "../src/tenant.ts";

const N = NETWORKS["base-sepolia"];
const T0 = 1_800_000_000;
const CIRCLE_FEE = 10_000n;
const u = (n: number) => BigInt(Math.round(n * 1e6));
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

function world(o: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "allotr-gw-"));
  const path = join(dir, "mcp.db");
  const db = openMcpDatabase(path);
  const account = "acc";
  const signer = privateKeyToAccount(generatePrivateKey());
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const payTo = privateKeyToAccount(generatePrivateKey()).address;
  const c = {
    clock: T0, wallet: 0n, ownerGot: 0n,
    circle: 0n, usable: true, // Circle's own books
    usedNonces: new Set<string>(), usedSpecs: new Set<string>(), atts: new Map<string, { hash: Hex; value: bigint }>(),
    transfers: new Map<string, GatewayTransfer>(),
    // What the next call does: "lost" = it happens but the answer doesn't arrive, "down" = it doesn't happen and there's no clear answer
    deposit: "ok" as "ok" | "lost" | "down" | "refused", mint: "ok" as "ok" | "lost" | "down", transfer: "ok" as "ok" | "lost" | "down" | "refused", settle: "ok" as "ok" | "lost",
    topUps: [] as bigint[], deposits: [] as bigint[], refunds: [] as bigint[], paidVia: [] as string[],
  };
  const facilitator: FacilitatorClient = {
    verify: async (r) => ({ isValid: true, payer: r.paymentPayload.payload.authorization.from }),
    settle: async (r) => {
      const a = r.paymentPayload.payload.authorization;
      const gw = isGatewayRequirement(r.paymentRequirements);
      c.paidVia.push(gw ? "gateway" : "wallet");
      if (!gw) return (c.wallet -= BigInt(a.value)), c.usedNonces.add(a.nonce), { success: true, transaction: `0x${"ab".repeat(32)}`, network: N.caip2 };
      const id = randomUUID();
      c.circle -= BigInt(a.value);
      c.transfers.set(a.nonce, { id, status: "received", fromAddress: a.from.toLowerCase(), toAddress: a.to.toLowerCase(), amount: a.value, nonce: a.nonce, sendingNetwork: N.caip2, recipientNetwork: N.caip2, txHash: null } as GatewayTransfer);
      return c.settle === "lost" ? { success: false, transaction: "", network: N.caip2, errorReason: "unexpected_settle_error" } : { success: true, transaction: id, network: N.caip2 };
    },
  };
  const api = new Hono();
  api.use(paymentMiddleware(facilitator, { "GET /tiny": { price: "0.001", payTo, gateway: true }, "GET /cent": { price: "0.01", payTo } }, { now: () => c.clock, settleRetry: { maxMs: 0 } }));
  api.get("/tiny", (x) => x.text("tiny"));
  api.get("/cent", (x) => x.text("cent"));
  const relay = new Hono();
  const pendingBody = { pending: true, error: "sent but not confirmed yet" };
  relay.post("/spend/gateway/deposit", async (x) => {
    const b = await x.req.json();
    if (c.deposit === "refused") return x.json({ error: "rate limited" }, 429);
    if (c.deposit === "down") return x.json(pendingBody, 202);
    const v = BigInt(b.value);
    (c.wallet -= v), (c.circle += v), c.usedNonces.add(b.nonce), c.deposits.push(v);
    return c.deposit === "lost" ? x.json(pendingBody, 202) : x.json({ txHash: `0x${"cd".repeat(32)}` });
  });
  relay.post("/spend/gateway/withdraw", async (x) => {
    const a = c.atts.get((await x.req.json()).attestation)!;
    if (c.mint === "down") return x.json(pendingBody, 202);
    (c.wallet += a.value), c.usedSpecs.add(a.hash);
    return c.mint === "lost" ? x.json(pendingBody, 202) : x.json({ txHash: `0x${"ef".repeat(32)}` });
  });
  const circle: GatewayAccountApi = {
    balance: async () => (c.usable ? c.circle : 0n),
    holdings: async () => ({ balance: c.usable ? c.circle : 0n, pending: 0n }),
    quote: async (spec) => ({ maxBlockHeight: 1n, maxFee: CIRCLE_FEE + 1_000n, spec }),
    withdraw: async (intent) => {
      if (c.transfer === "refused") throw new GatewayRequestError(400, "Insufficient balance");
      if (c.transfer === "down") throw new Error("timeout");
      c.circle -= intent.spec.value + CIRCLE_FEE;
      const attestation = `0x${randomUUID().replaceAll("-", "")}` as Hex;
      c.atts.set(attestation, { hash: gatewaySpecHash(intent.spec), value: intent.spec.value });
      if (c.transfer === "lost") throw new Error("socket hang up");
      return { attestation, signature: "0x11", fee: CIRCLE_FEE };
    },
  };
  const env: TenantEnv = {
    apiBase: "http://api.test", budgetUrl: "http://relay.test", policy: { assets: [BASE_SEPOLIA_USDC] },
    bufferCap: { ratioPct: 25, min: u(2), max: u(10) }, maxTopUp: u(10), bufferDefaults: { target: u(2), refillBelow: u(0.05), shareApprovalPct: 0, approvalPct: 0, gateway: o.on ?? true },
    maxTaskBudget: u(5), maxActiveTasks: 10, idleRefundSeconds: 86_400, approvalThresholdPct: 0, panelUrl: "http://panel",
    balanceOf: async () => c.wallet, availableToTopUp: async () => u(100), now: () => c.clock,
    confirmTransfer: async (t) => (c.usedNonces.has(t.auth!.nonce) ? true : c.clock > t.auth!.validUntil ? false : null),
    isAuthorizationUsed: async (_t, _p, nonce) => c.usedNonces.has(nonce), verifySettlement: async () => true,
    gateway: {
      offered: true,
      network: N, circle, wait: async (ms) => new Promise((r) => setTimeout(r, ms === 3_000 ? 500 : 1)), withdrawalLanded: async (h) => c.usedSpecs.has(h),
      transferByNonce: async (_n, _from, nonce) => c.transfers.get(nonce) ?? null,
    },
    fetch: (async (i: string | URL, init?: RequestInit) => (String(i).startsWith("http://relay.test") ? relay : api).request(String(i), init)) as typeof fetch,
  };
  const load = () => {
    const stores = db.storesFor(account);
    const credit = new LotCredit(stores.kv);
    const tenant = createTenant(env, {
      account, stores, signer, signers: () => [owner], settingsKey: "account",
      funding: {
        key: "grants", name: "test", credit, creditsItself: true, lastGrant: () => lastGrantOf(credit),
        grantOf: async () => ({ id: 4n, owner }), withdrawExtra: async (_g, amount) => ((c.wallet -= amount), { amount, fee: 0n, txHash: "0x03", pending: false }),
        topUp: async (amount) => ((c.wallet += amount), credit.addLot("spend:4", owner, amount), c.topUps.push(amount), { txHash: "0x01" }),
        refund: async (amount) => ((c.wallet -= amount), (c.ownerGot += amount), c.refunds.push(amount), { txHash: "0x02" }),
      },
    });
    return { tenant, credit, stores };
  };
  let cur = load();
  const w = {
    c, db, env, get tenant() { return cur.tenant; }, get credit() { return cur.credit.get(); }, get stores() { return cur.stores; },
    restart: () => void (cur = load()),
    state: () => JSON.parse(cur.stores.kv.get("gateway", "state") ?? "{}") as { balance?: string; deposit?: unknown; withdrawal?: unknown },
    async task() {
      await cur.tenant.tools.start_task({ title: "t", budget_usdc: "1" });
      await cur.tenant.tools.allocate_budget({ agent: "a", amount_usdc: "1" });
    },
    async pay(path = "/tiny", n = 1) {
      let r = { text: "" } as Awaited<ReturnType<typeof cur.tenant.tools.paid_fetch>>;
      for (let i = 0; i < n; i++) (r = await cur.tenant.tools.paid_fetch({ agent: "a", path })), await settle();
      return r;
    },
    minute: async (s = 60) => ((c.clock += s), await cur.tenant.tools.reconcile()),
    /** Every cent is somewhere, and the books say where. */
    balanced: () => {
      assert.equal(cur.tenant.tools.walletCredit(), c.wallet, "credit in the wallet");
      const st = w.state();
      if (!st.deposit && !st.withdrawal) assert.equal(BigInt(st.balance ?? "0"), c.circle, "balance at Circle");
    },
    close: () => (db.close(), rmSync(dir, { recursive: true, force: true })),
  };
  return w;
}
const run = (name: string, o: Parameters<typeof world>[0], fn: (w: ReturnType<typeof world>) => Promise<void>) =>
  test(name, async () => {
    const w = world(o);
    try {
      await fn(w);
    } finally {
      w.close();
    }
  });

run("off (the default): nothing goes to Circle, however many tiny payments are made", { on: false }, async (w) => {
  await w.task();
  await w.pay("/tiny", 6);
  assert.deepEqual(w.c.deposits, []);
  assert.ok(w.c.paidVia.every((v) => v === "wallet"));
  assert.equal(w.tenant.tools.settings.gatewayAvailable, true);
});

run("on: three tiny payments go the ordinary way, then 1 USDC of the buffer moves to Circle and tiny payments are taken from there", {}, async (w) => {
  await w.task();
  await w.pay("/cent", 5); // 0.01 and above never count
  await w.pay("/tiny", 2);
  assert.deepEqual(w.c.deposits, []);
  w.c.usable = false;
  await w.pay();
  assert.deepEqual(w.c.deposits, [u(1)]); // at most half of the buffer (2)
  await w.pay();
  assert.equal(w.c.paidVia.at(-1), "wallet"); // Circle doesn't count it yet: no waiting
  w.c.usable = true;
  w.c.clock += 61;
  const r = await w.pay();
  assert.equal(w.c.paidVia.at(-1), "gateway");
  assert.match(r.text, /paid 0\.001 USDC \(Circle Gateway transfer [0-9a-f-]{36}\)/);
  await w.pay("/cent");
  assert.equal(w.c.paidVia.at(-1), "wallet");
  w.balanced();
  assert.equal(w.c.topUps.length, 1); // the wallet's target is lower meanwhile: no top-up to replace what's at Circle
  assert.match((await w.tenant.tools.check_budget({})).text, /at Circle Gateway for payments below 0\.01 USDC/);
  const pays = w.tenant.tools.history.list({ kind: "payment" });
  assert.match(pays[1]!.tx!, /^[0-9a-f-]{36}$/);
  assert.equal(w.tenant.tools.extraOf(w.c.wallet), 0n);
  w.c.wallet += 5n;
  assert.equal(w.tenant.tools.extraOf(w.c.wallet), 5n);
  await w.tenant.tools.end_task({});
  const back = await w.tenant.tools.withdrawExtra(privateKeyToAccount(generatePrivateKey()).address);
  assert.equal(back.status, "no_grant");
  assert.ok(w.c.circle > u(0.9)); // the extra balance has nothing to do with what's at Circle
});

run("a refund brings everything back: from Circle to the wallet, then to the owner; Circle's fee is in the shown fee", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 5);
  await w.tenant.tools.end_task({});
  const spent = u(0.005);
  const r = await w.tenant.tools.refundBuffer();
  assert.equal(r.status, "refunded");
  assert.ok(r.status === "refunded" && r.fee === CIRCLE_FEE && r.left === undefined);
  assert.equal(w.c.ownerGot, u(2) + (w.c.topUps[0]! - u(2)) - spent - CIRCLE_FEE - (w.c.circle));
  assert.equal(w.credit, w.c.circle); // 0.001: the difference between Circle's fee limit and its fee
  w.balanced();
  assert.equal(w.tenant.quiescent(), true); // that much doesn't keep the account from being deleted
  assert.deepEqual(w.tenant.held(), { credit: 0n, gateway: 0n });
  assert.equal((await w.tenant.tools.refundBuffer()).status, "cooldown");
});

run("the idle refund does the same, and does nothing on the rounds after it", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  await w.tenant.tools.end_task({});
  w.c.clock += 86_401;
  assert.match((await w.tenant.tools.idleTick())!, /refunded to the user/);
  assert.equal(w.c.wallet, 0n);
  assert.equal(await w.tenant.tools.idleTick(), null);
});

run("Circle down at a refund: the wallet's part is refunded now, the rest follows on its own; no cooldown for the user", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  await w.tenant.tools.end_task({});
  w.c.transfer = "refused";
  const r = await w.tenant.tools.refundBuffer();
  assert.ok(r.status === "refunded" && r.left! > u(0.9));
  assert.equal(w.c.wallet, 0n);
  w.balanced();
  w.c.transfer = "ok";
  w.c.clock += 86_401;
  await w.tenant.tools.idleTick();
  assert.equal(w.c.refunds.length, 2);
  assert.deepEqual(w.tenant.held(), { credit: 0n, gateway: 0n });
});

run("a deposit that isn't usable yet can't be brought back: the wallet's part goes, the user can ask again", {}, async (w) => {
  await w.task();
  w.c.usable = false;
  await w.pay("/tiny", 3);
  await w.tenant.tools.end_task({});
  const first = await w.tenant.tools.refundBuffer();
  assert.ok(first.status === "refunded" && first.left === u(1));
  const second = await w.tenant.tools.refundBuffer();
  assert.ok(second.status === "nothing" && /Circle Gateway/.test(second.reason));
  w.c.usable = true;
  assert.equal((await w.tenant.tools.refundBuffer()).status, "refunded");
  assert.deepEqual(w.tenant.held(), { credit: 0n, gateway: 0n });
});

for (const happened of [true, false])
  run(`a deposit without an answer that ${happened ? "went through" : "didn't happen"}: refunds wait, a restart doesn't forget it, the chain decides`, {}, async (w) => {
    await w.task();
    w.c.deposit = happened ? "lost" : "down";
    await w.pay("/tiny", 3);
    assert.ok(w.state().deposit);
    await w.tenant.tools.end_task({});
    if (!happened) assert.equal((await w.tenant.tools.refundBuffer()).status, "pending_checks");
    w.restart();
    await w.minute(happened ? 60 : 400);
    assert.equal(w.state().deposit, undefined);
    w.balanced();
    assert.equal(w.c.deposits.length, happened ? 1 : 0);
    assert.equal((await w.tenant.tools.refundBuffer()).status, "refunded");
    assert.deepEqual(w.tenant.held(), { credit: 0n, gateway: 0n });
  });

run("a deposit the relay refuses isn't tried again for an hour", {}, async (w) => {
  await w.task();
  w.c.deposit = "refused";
  await w.pay("/tiny", 3);
  w.c.deposit = "ok";
  await w.pay("/tiny", 2);
  assert.deepEqual(w.c.deposits, []);
  w.balanced();
  w.c.clock += 3601;
  await w.pay();
  assert.equal(w.c.deposits.length, 1);
});

// Where the answer gets lost on the way back, and whether the money moved
for (const [what, set, moved] of [
  ["Circle took it, no attestation reached us", (w) => (w.c.transfer = "lost"), false],
  ["Circle didn't answer", (w) => (w.c.transfer = "down"), false],
  ["the relay sent it but didn't confirm", (w) => (w.c.mint = "lost"), true],
  ["the relay didn't send it", (w) => (w.c.mint = "down"), false],
] as [string, (w: ReturnType<typeof world>) => void, boolean][])
  test(`withdrawal: ${what}`, async () => {
    const w = world();
    try {
      await w.task();
      await w.pay("/tiny", 3);
      await w.tenant.tools.end_task({});
      const before = w.c.circle;
      set(w);
      const r = await w.tenant.tools.refundBuffer();
      if (moved) assert.equal(r.status, "refunded"); // the chain already shows it
      else {
        assert.equal(r.status, "pending_checks");
        assert.equal(w.c.refunds.length, 0);
        w.restart();
        w.c.transfer = w.c.mint = "ok";
        await w.minute(60);
        assert.ok(w.state().withdrawal); // Circle's attestation could still be used
        assert.equal(w.tenant.moving(), true);
        w.c.circle = before; // it expired: Circle puts the money back
        await w.minute(1300);
        w.balanced();
        assert.equal((await w.tenant.tools.refundBuffer()).status, "refunded");
      }
      assert.deepEqual(w.tenant.held(), { credit: 0n, gateway: 0n });
      assert.equal(w.c.wallet, 0n);
    } finally {
      w.close();
    }
  });

run("a tiny payment without an answer: its money stays at Circle, the rest is refunded, and Circle decides after 5 minutes", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  w.c.settle = "lost";
  const r = await w.pay();
  assert.match(r.text, /pending, checked with Circle/);
  await w.tenant.tools.end_task({});
  assert.equal(w.tenant.moving(), false); // it holds up neither a refund nor a deletion
  assert.equal((await w.tenant.tools.refundBuffer()).status, "refunded");
  assert.ok(w.credit > 0n);
  w.restart();
  await w.minute(301);
  w.balanced();
  assert.equal(w.stores.pending.load().size, 0);
  assert.equal(w.tenant.tools.history.list({ kind: "payment" }).length, 5);
  assert.equal(w.tenant.quiescent(), true);
});

run("turning it off brings the money back to the agent wallet; later tiny payments are ordinary", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  assert.equal(w.c.paidVia.at(-1), "gateway");
  const s = w.tenant.tools.settings;
  s.set({ ...s.get()!, gateway: false }, BigInt(w.c.clock + 600));
  await settle();
  assert.ok(w.c.circle < u(0.05));
  w.balanced();
  await w.pay();
  assert.equal(w.c.paidVia.at(-1), "wallet");
  assert.equal(s.get()!.gateway, false);
});

run("the operator turns it off: money at Circle comes back on the next round, no new deposit", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  w.env.gateway!.offered = false;
  w.restart();
  assert.equal(w.tenant.tools.settings.gatewayAvailable, false);
  await w.minute();
  assert.ok(w.c.circle < u(0.05));
  w.balanced();
  await w.pay("/tiny", 4);
  assert.equal(w.c.deposits.length, 1);
});

run("moving to a new SpendController: money at Circle blocks it, what isn't worth a withdrawal doesn't", {}, async (w) => {
  await w.task();
  await w.pay("/tiny", 4);
  await w.tenant.tools.end_task({});
  assert.throws(() => w.db.rebindSpendController("0x01"), /unrefunded credit/);
  await w.tenant.tools.refundBuffer();
  w.stores.kv.set("credit-lots", "lots", JSON.stringify([...JSON.parse(w.stores.kv.get("credit-lots", "lots")!), { applied: ["x"] }])); // the marks entry
  w.db.rebindSpendController("0x01");
  assert.equal(w.stores.kv.get("credit-lots", "lots"), undefined);
});
