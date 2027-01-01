// Multi-user runtime: tenants can't see/change each other's tasks, approvals, settings and history.

import { test } from "node:test";
import assert from "node:assert/strict";
import { paymentDecisionTypes } from "@allotrxyz/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUnits, verifyTypedData, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AesGcmVault } from "../src/keys.ts";
import { AccountService } from "../src/accounts.ts";
import { GrantFunding, GrantIndexer } from "../src/funding.ts";
import { LotCredit } from "../src/credit.ts";
import { TenantRegistry, createTenant, fundingExtras, type Funding, type TenantEnv } from "../src/tenant.ts";
import { createMcpApp, UnauthorizedError } from "../src/server.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";

const u = (s: string) => parseUnits(s, 6);

function hosted() {
  const dir = mkdtempSync(join(tmpdir(), "allotr-ten-"));
  const db = openMcpDatabase(join(dir, "mcp.db"));
  const accounts = new AccountService(db.accounts, new AesGcmVault("33".repeat(32)));
  let clock = 1_800_000_000;
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1",
    policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 3600, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => 0n, availableToTopUp: async () => 0n, now: () => clock,
  };
  const indexer = new GrantIndexer({ reader: { count: async () => 0n, grants: async () => [] }, store: db.grants });
  const registry = new TenantRegistry({ env, db, accounts, indexer, evictAfterSeconds: 600 });
  const app = createMcpApp(
    (req) => {
      const id = req.headers.get("x-allotr-account");
      if (!id || !accounts.get(id)) throw new UnauthorizedError();
      return registry.get(id);
    },
    {
      chainId: 84532, now: () => clock,
      verify: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: decisionTypes, primaryType: "Decision", message, signature }),
      verifyPayment: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: paymentDecisionTypes, primaryType: "PaymentDecision", message, signature }),
      verifySettings: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message, signature }),
    },
    ["http://panel"],
    ["x-allotr-account"],
  );
  const req = (account: string | null, path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(account ? { "x-allotr-account": account } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { db, accounts, registry, env, indexer, req, tick: (s: number) => (clock += s), now: () => clock, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("tenant isolation: tasks, settings and signatures are per account; a request without identity gets 401", async () => {
  const h = hosted();
  try {
    const wa = privateKeyToAccount(generatePrivateKey());
    const wa2 = privateKeyToAccount(generatePrivateKey());
    const wb = privateKeyToAccount(generatePrivateKey());
    const A = h.accounts.signInWithWallet(wa.address).account.id;
    h.accounts.linkWallet(A, wa2.address, wa.address); // a second wallet for A (with the first one's approval)
    const B = h.accounts.signInWithWallet(wb.address).account.id;

    const ta = h.registry.get(A), tb = h.registry.get(B);
    assert.notEqual(ta.orchestrator, tb.orchestrator); // a separate orchestrator per account (separate spending wallet)
    assert.deepEqual(ta.signers(), [wa.address, wa2.address]);

    assert.equal((await ta.tools.start_task({ title: "A's job", budget_usdc: "0.30" })).isError, undefined);
    const bView = await tb.tools.check_budget({});
    assert.match(bView.text, /no active task/);
    assert.equal((await tb.tools.allocate_budget({ task_id: 1, agent: "x", amount_usdc: "0.10" })).isError, true); // A's #1 doesn't exist for B
    assert.equal((await tb.tools.start_task({ title: "B's job", budget_usdc: "0.10" })).text.includes("task #1"), true); // numbers are per account

    // HTTP: no header / unknown account → 401; the MCP endpoint is protected too.
    assert.equal((await h.req(null, "/approvals")).status, 401);
    assert.equal((await h.req("missing", "/settings")).status, 401);
    assert.equal((await h.req(null, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    assert.equal((await h.req(null, "/health")).status, 200);

    // Settings: A's 2nd wallet can change A's; the same signature fails for B; B's setting doesn't change.
    const deadline = String(h.now() + 600);
    const msg = { target: u("0.50"), refillBelow: u("0.05"), shareApprovalPct: 0n, sellerMode: 0n, suspendedAction: 1n, approvalPct: 25n, gateway: 0n, askNewSeller: 1n, capNewSellers: 1n, deadline: BigInt(deadline) };
    const sig = await wa2.signTypedData({ domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message: msg });
    const body = { target: msg.target.toString(), refillBelow: msg.refillBelow.toString(), shareApprovalPct: "0", sellerMode: "0", suspendedAction: "1", approvalPct: "25", gateway: "0", askNewSeller: "1", capNewSellers: "1", deadline, signature: sig };
    const rb = await h.req(B, "/settings", body);
    assert.equal(rb.status, 400);
    assert.match(((await rb.json()) as { error: string }).error, /a linked wallet/);
    assert.equal((await h.req(A, "/settings", body)).status, 200);
    const sa = (await (await h.req(A, "/settings")).json()) as { settings: { target: string }; signers: string[] };
    const sb = (await (await h.req(B, "/settings")).json()) as { settings: { target: string } };
    assert.equal(sa.settings.target, u("0.50").toString());
    assert.equal(sb.settings.target, u("0.20").toString());
    assert.deepEqual(sa.signers, [wa.address, wa2.address]);

    // History and approvals are per account too (A's record isn't in B's list).
    h.db.storesFor(A).history.add({ kind: "topup", at: h.now(), amount: 1n });
    const hb = (await (await h.req(B, "/history")).json()) as { history: unknown[] };
    const ha = (await (await h.req(A, "/history")).json()) as { history: unknown[] };
    assert.equal(hb.history.length, 0);
    assert.equal(ha.history.length, 1);
  } finally {
    h.cleanup();
  }
});

test("registry: a tenant with no work left is evicted from memory, one with work stays; at startup those with work are loaded", async () => {
  const h = hosted();
  try {
    const A = h.accounts.create().id;
    const B = h.accounts.create().id;
    h.registry.get(A);
    await h.registry.get(B).tools.start_task({ title: "open-job", budget_usdc: "0.10" });
    h.tick(601);
    await h.registry.tick();
    assert.deepEqual(h.registry.loaded(), [B]); // A was idle: evicted; B has an open task
    // A rebuilt tenant reads its state from the database.
    const again = h.registry.get(A);
    assert.match((await again.tools.check_budget({})).text, /no active task/);

    // The server restarted: B has an open task → loaded; A has no work → not loaded.
    const restarted = new TenantRegistry({ env: h.env, db: h.db, accounts: h.accounts, indexer: h.indexer });
    assert.deepEqual(restarted.warm(), [B]);
    assert.match((await restarted.get(B).tools.check_budget({})).text, /open-job/);
  } finally {
    h.cleanup();
  }
});

test("registry cap: past maxLoaded, idle accounts holding a buffer are dropped (busy ones stay); the hourly scan loads them back when their idle refund is due", async () => {
  const h = hosted();
  try {
    const reg = new TenantRegistry({ env: h.env, db: h.db, accounts: h.accounts, indexer: h.indexer, evictAfterSeconds: 600, maxLoaded: 1 });
    const A = h.accounts.create().id;
    const B = h.accounts.create().id;
    for (const id of [A, B]) new LotCredit(h.db.storesFor(id).kv).addLot("1", "0x0000000000000000000000000000000000000001", u("0.10"));
    reg.get(A);
    await reg.get(B).tools.check_budget({}); // B used last (and touches its activity)
    await reg.tick();
    assert.deepEqual(reg.loaded(), [A, B]); // both just used: a request may still be running on either, nothing is dropped
    h.tick(301);
    reg.get(B);
    await reg.tick();
    assert.deepEqual(reg.loaded(), [B]); // A: credit but no work, untouched for 5 min → dropped
    await reg.get(B).tools.start_task({ title: "busy", budget_usdc: "0.10" });
    reg.get(A);
    h.tick(301);
    await reg.tick();
    assert.deepEqual(reg.loaded(), [B]); // B has an open task: it stays even though it's older
    // Past the idle-refund time (3600 s) the hourly scan picks A up again.
    assert.deepEqual(reg.dueIdleRefunds(h.now()), []); // not idle long enough yet
    h.tick(3601);
    assert.deepEqual(reg.dueIdleRefunds(h.now()), [A]);
    await reg.tick();
    assert.ok(reg.loaded().includes(A)); // loaded for its idle refund (even past the cap)
  } finally {
    h.cleanup();
  }
});

test("history filter: date, kind, site, agent, task; totals independent of the limit; SQLite and the memory store give the same result", async () => {
  const { MemoryHistoryStore } = await import("../src/store.ts");
  const db = openMcpDatabase(":memory:");
  const stores = [db.storesFor("acc-x").history, new MemoryHistoryStore()];
  const rows = [
    { kind: "topup", at: 1000, amount: 1_000_000n, fee: 2_500n },
    { kind: "payment", at: 1100, amount: 10_000n, taskId: 1, agent: "researcher-1", url: "https://api.example.com/data?x=1" },
    { kind: "payment", at: 1200, amount: 20_000n, taskId: 1, agent: "researcher-2", url: "https://Hava.Example.org/today" },
    { kind: "payment", at: 2000, amount: 30_000n, taskId: 2, agent: "researcher-1", url: "https://api.example.com/price" },
    { kind: "refund", at: 3000, amount: 500_000n },
  ] as const;
  for (const s of stores) for (const r of rows) s.add({ ...r });
  for (const s of stores) {
    assert.equal(s.list({ kind: "payment" }).length, 3);
    assert.deepEqual(s.list({ host: "example.com" }).map((r) => r.at), [2000, 1100]);
    assert.deepEqual(s.list({ host: "hava.example" }).map((r) => r.at), [1200]); // case-insensitive
    assert.deepEqual(s.list({ from: 1100, to: 2000 }).map((r) => r.at), [2000, 1200, 1100]); // ends included
    assert.deepEqual(s.list({ agent: "researcher-1", taskId: 1 }).map((r) => r.at), [1100]);
    const sum = s.summary({ kind: "payment", host: "api.example" });
    assert.equal(sum.count, 2);
    assert.equal(sum.payments, 40_000n);
    const all = s.summary({});
    assert.deepEqual([all.count, all.topups, all.refunds, all.fees], [5, 1_000_000n, 500_000n, 2_500n]);
    assert.equal(s.list({ limit: 1 }).length, 1);
    assert.equal(s.summary({ limit: 1 }).count, 5); // the totals ignore the limit
    assert.deepEqual(s.facets(), { agents: ["researcher-1", "researcher-2"], tasks: [2, 1], hosts: ["api.example.com", "hava.example.org"] });
  }
});

test("idle-refund scan: round robin; an account whose refund can't finish doesn't keep the others waiting", async () => {
  const h = hosted();
  try {
    const reg = new TenantRegistry({ env: h.env, db: h.db, accounts: h.accounts, indexer: h.indexer });
    const ids = Array.from({ length: 3 }, () => h.accounts.create().id);
    for (const id of ids) {
      const kv = h.db.storesFor(id).kv;
      new LotCredit(kv).addLot("1", "0x0000000000000000000000000000000000000001", u("0.10"));
      kv.set("activity", "last", String(h.now()));
    }
    h.tick(3601);
    const first = reg.dueIdleRefunds(h.now());
    assert.deepEqual([...first].sort(), [...ids].sort()); // each once, even after wrapping round
    assert.deepEqual(h.db.idleCreditAccounts(h.now() - 3600, "", 10).sort(), [...ids].sort());
    assert.deepEqual(h.db.idleCreditAccounts(h.now() - 7200, "", 10), []); // not idle that long
  } finally {
    h.cleanup();
  }
});

test("a top-up whose outcome wasn't known: the account is loaded at startup and stays loaded, the minute job settles it from the chain; uncovered money in the wallet is reported once", async () => {
  const h = hosted();
  try {
    const owner = privateKeyToAccount(generatePrivateKey());
    const A = h.accounts.signInWithWallet(owner.address).account.id;
    const orchestrator = h.accounts.orchestratorSigner(A).address;
    // What an earlier process left when it stopped mid-call
    const op = { id: "1-a-1", kind: "topup", grant: "spend:7", owner: owner.address.toLowerCase(), from: owner.address, to: orchestrator, amount: "200000", since: h.now() - 30, until: h.now() + 570 };
    h.db.storesFor(A).kv.set("open-ops", op.id, JSON.stringify(op));
    const lines: string[] = [];
    let landed: boolean | null = null;
    const asked: bigint[] = [];
    Object.assign(h.env, {
      log: (l: string) => void lines.push(l),
      confirmTransfer: async (t: { amount: bigint }) => (asked.push(t.amount), landed),
      balanceOf: async () => u("0.25"), // 0.20 from the top-up + 0.05 that came from somewhere else
    } satisfies Partial<TenantEnv>);

    assert.deepEqual(h.registry.warm(), [A]);
    const t = h.registry.get(A);
    assert.equal(t.busy(), true);
    assert.equal(t.quiescent(), false);
    await h.registry.tick();
    h.tick(3600);
    await h.registry.tick();
    assert.deepEqual(h.registry.loaded(), [A]); // not evicted while the outcome is open
    assert.equal(t.funding.credit.get(), 0n);
    assert.equal(lines.filter((l) => l.includes("outcome not known yet")).length, 1); // said once, not every minute

    landed = true;
    await h.registry.tick();
    assert.deepEqual(asked, [200000n, 200000n, 200000n]);
    assert.deepEqual(new LotCredit(h.db.storesFor(A).kv).lots(), [{ grant: "spend:7", owner: owner.address.toLowerCase(), amount: 200000n }]);
    assert.deepEqual(h.db.storesFor(A).history.list({ kind: "topup" }).map((r) => [r.amount, r.source]), [[200000n, "grants"]]);
    assert.equal(t.busy(), false);

    await h.registry.tick();
    await h.registry.tick();
    const surplus = lines.filter((l) => l.startsWith("!!!") && l.includes("isn't covered by any lot"));
    assert.equal(surplus.length, 1);
    assert.match(surplus[0]!, /holds 0\.25 USDC but the credit from grants is 0\.2: 0\.05 USDC/);
    assert.equal(new LotCredit(h.db.storesFor(A).kv).get(), 200000n); // reported only: nothing moved, nothing credited
  } finally {
    h.cleanup();
  }
});

// An account whose agent wallet holds money no lot covers: the real tenant, tools and funding over a fake relay and chain.
function extraWorld(o: { owedFee?: bigint; refund?: () => Promise<{ txHash: string }> } = {}) {
  const db = openMcpDatabase(":memory:");
  const stores = db.storesFor("acc");
  const signer = privateKeyToAccount(generatePrivateKey());
  const W = privateKeyToAccount(generatePrivateKey()).address; // linked, gave grant #7
  const NOGRANT = privateKeyToAccount(generatePrivateKey()).address; // linked, gave nothing
  const FEE_TO = privateKeyToAccount(generatePrivateKey()).address;
  const s = { clock: 1_800_000_000, balance: u("0.25"), landed: null as boolean | null };
  const sent: string[] = [];
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1", policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 0, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => s.balance, availableToTopUp: async () => 0n, now: () => s.clock, confirmTransfer: async () => s.landed,
  };
  const credit = new LotCredit(stores.kv);
  credit.addLot("spend:7", W.toLowerCase(), u("0.20"));
  const extras = fundingExtras(env, { agent: signer.address, kv: stores.kv, history: stores.history, source: "grants", fees: { get: async () => null, owed: async () => 0n } });
  const gf = new GrantFunding({
    grants: async () => [{ id: 7n, owner: W }], credit, agent: extras.agent, kv: extras.kv, onResolved: extras.onResolved, knownTxs: extras.knownTxs, now: () => s.clock,
    wait: async () => {}, confirmWaitMs: 0,
    ops: {
      available: async () => 0n,
      topUp: async () => { throw new Error("not used"); },
      refund: async (g, amount, fee) => {
        sent.push(`#${g.id} → ${g.owner}: ${amount}${fee ? ` + fee ${fee.amount}` : ""}`);
        if (o.refund) return o.refund();
        s.balance -= amount + (fee?.amount ?? 0n);
        return { txHash: "0xextra" };
      },
      ...(o.owedFee !== undefined ? { refundFee: async () => ({ fee: o.owedFee!, recipient: FEE_TO }) } : {}),
      ...extras.ops,
    },
  });
  const funding: Funding = {
    key: "grants", name: "test", topUp: (a) => gf.topUp(a), refund: (a) => gf.refund(a), credit, creditsItself: true,
    openOps: () => gf.openOps().length, resolveOpen: () => gf.resolveOpen(),
    grantOf: async (w) => (w === W ? { id: 7n, owner: W } : undefined), withdrawExtra: (g, a) => gf.withdrawExtra(g, a),
  };
  const tenant = createTenant(env, { account: "acc", stores, signer, funding, signers: () => [W, NOGRANT], settingsKey: "acc" });
  return { tenant, stores, credit, sent, s, W, NOGRANT };
}

test("deleting: money from grants has to be taken out first, extra money only while it can be; a cent never keeps an account", async () => {
  const w = extraWorld();
  const { tools, toTakeOut } = w.tenant;
  assert.equal(toTakeOut(u("0.25")), u("0.25"));
  w.credit.sub(u("0.20")); // the buffer was refunded
  assert.equal(toTakeOut(u("0.05")), u("0.05")); // somebody's money: the user can still take it out
  assert.equal(toTakeOut(u("0.01")), 0n);
  w.s.balance = u("0.05");
  assert.equal((await tools.withdrawExtra(w.W)).status, "withdrawn");
  assert.equal(toTakeOut(u("0.03")), 0n); // more arrived a moment later
  w.s.clock += 86_400;
  assert.equal(toTakeOut(u("0.03")), u("0.03"));
  w.credit.addLot("spend:7", w.W.toLowerCase(), u("0.20"));
  assert.equal((await tools.withdrawExtra(w.W)).status, "nothing");
  assert.equal(toTakeOut(u("0.20")), u("0.20"));
});

test("extra balance: shown as balance − credit, withdrawn whole to a wallet that gave a grant; the credit doesn't change; once per cooldown", async () => {
  const w = extraWorld();
  const { tools } = w.tenant;
  w.stores.kv.set("surplus", "reported", "50000");
  assert.equal(tools.extraOf(u("0.25")), u("0.05"));
  assert.equal(tools.extraOf(u("0.20")), 0n);
  assert.equal(tools.extraOf(u("0.10")), 0n); // below the credit (a payment settling): never negative
  assert.deepEqual(await tools.withdrawExtra(w.NOGRANT), { status: "no_grant" });
  assert.deepEqual(w.sent, []);

  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "withdrawn", amount: u("0.05"), fee: 0n, tx: "0xextra" });
  assert.deepEqual(w.sent, [`#7 → ${w.W}: 50000`]);
  assert.equal(w.credit.get(), u("0.20"));
  assert.deepEqual(w.stores.history.list({ kind: "refund" }).map((r) => [r.amount, r.tx, r.source]), [[u("0.05"), "0xextra", "extra"]]);
  assert.equal(w.stores.kv.get("surplus", "reported"), undefined);
  assert.equal(w.tenant.busy(), false);

  // More arrives: not again within the cooldown, which the buffer's refund doesn't have
  w.s.balance += u("0.03");
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "cooldown", nextAt: w.s.clock + 86_400, hours: 24 });
  assert.equal(w.stores.kv.get("refund", "last"), undefined);
  w.s.clock += 86_400;
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "withdrawn", amount: u("0.03"), fee: 0n, tx: "0xextra" });
  w.s.clock += 86_400;
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "nothing" });
  assert.equal(w.sent.length, 2);
});

test("extra balance: not while a task is open; the relay's fee comes out of it and can take it all", async () => {
  const w = extraWorld({ owedFee: u("0.08") });
  const { tools } = w.tenant;
  await tools.start_task({ title: "t", budget_usdc: "0.10" });
  assert.equal((await tools.withdrawExtra(w.W)).status, "task_open");
  await tools.end_task({});
  assert.deepEqual(w.sent, []);
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "withdrawn", amount: 0n, fee: u("0.05"), tx: "0xextra" });
  assert.deepEqual(w.sent, [`#7 → ${w.W}: 0 + fee 50000`]);
  assert.equal(w.credit.get(), u("0.20"));
  assert.deepEqual(w.stores.history.list({ kind: "refund" }).map((r) => [r.amount, r.fee, r.source]), [[0n, u("0.05"), "extra"]]);
});

test("extra balance with an unknown outcome: the account is busy and shows no extra until the chain decides; confirmed later, the credit is still unchanged and the cooldown starts", async () => {
  class Unknown extends Error {
    override name = "RelayOutcomeUnknown";
  }
  const w = extraWorld({ refund: async () => { throw new Unknown("sent, not confirmed"); } });
  const { tools } = w.tenant;
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "pending", count: 1 });
  assert.equal(w.tenant.busy(), true);
  assert.equal(tools.extraOf(u("0.25")), 0n);
  assert.deepEqual(await tools.withdrawExtra(w.W), { status: "pending", count: 1 }); // not sent again
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.stores.history.list({ kind: "refund" }), []);

  w.s.landed = true;
  w.s.balance = u("0.20");
  await tools.reconcile();
  assert.equal(w.tenant.busy(), false);
  assert.equal(w.credit.get(), u("0.20"));
  assert.deepEqual(w.stores.history.list({ kind: "refund" }).map((r) => [r.amount, r.source]), [[u("0.05"), "extra"]]);
  assert.equal((await tools.withdrawExtra(w.W)).status, "cooldown");
});

test("extra balance and the buffer refund never run side by side", async () => {
  let release = () => {};
  let calls = 0; // only the withdrawal's own relay call is slow
  const w = extraWorld({ refund: () => (calls++ ? Promise.resolve({ txHash: "0xlater" }) : new Promise((ok) => (release = () => ok({ txHash: "0xslow" })))) });
  const { tools } = w.tenant;
  const first = tools.withdrawExtra(w.W);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tools.refunding(), true);
  assert.equal(w.tenant.busy(), true);
  assert.equal(tools.extraOf(u("0.25")), 0n);
  const refund = tools.refundBuffer();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.sent.length, 1); // the buffer refund waits for the withdrawal
  release();
  assert.equal((await first).status, "withdrawn");
  await refund;
});
