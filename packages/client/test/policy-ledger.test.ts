// Policy selection and budget ledger (unit tests, no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaymentRequirements } from "@allotrxyz/shared";
import { selectRequirement, usdc, BASE_SEPOLIA_USDC, Ledger, MemoryLedgerStore, BudgetExceededError, type Policy } from "../src/index.ts";
import { JsonFileLedgerStore } from "../src/node.ts";

const PAY_TO = "0x152E00302964c464f09840c3558284343a17781D";
const req = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "exact", network: "eip155:84532", amount: "10000", asset: BASE_SEPOLIA_USDC.asset, payTo: PAY_TO,
  maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" }, ...over,
});
const policy = (over: Partial<Policy> = {}): Policy => ({ assets: [BASE_SEPOLIA_USDC], ...over });
const URL_ = "http://localhost:4021/api/x";

test("policy: picks the first fitting option, skips the rest with reasons", () => {
  const sel = selectRequirement([req({ network: "eip155:1" }), req({ amount: "5000" })], URL_, policy());
  assert.ok(sel.ok);
  assert.equal(sel.ok && sel.requirement.amount, "5000");
});

test("policy: a token that isn't allowed is rejected", () => {
  const sel = selectRequirement([req({ asset: "0x0000000000000000000000000000000000000001" })], URL_, policy());
  assert.equal(sel.ok, false);
  assert.match(!sel.ok ? sel.rejections[0].reason : "", /not allowed/);
});

test("policy: an offer with a payment flow we don't know is skipped, never signed", () => {
  const flow = (paymentFlow: unknown, amount = "10000") => req({ amount, extra: { name: "USDC", version: "2", paymentFlow: paymentFlow as "upfront" } });
  for (const bad of ["escrow", "something-new", "toString", "", 1, {}]) {
    const sel = selectRequirement([flow(bad)], URL_, policy());
    assert.equal(sel.ok, false, String(bad));
    assert.match(!sel.ok ? sel.rejections[0].reason : "", /unsupported payment flow/);
  }
  for (const good of [undefined, null, "authorization", "upfront"]) assert.equal(selectRequirement([flow(good)], URL_, policy()).ok, true, String(good));
  const sel = selectRequirement([flow("escrow", "1"), flow("upfront", "2")], URL_, policy());
  assert.equal(sel.ok && sel.requirement.amount, "2");
});

test("policy: when both are offered, paying after the work comes before paying up front", () => {
  const flow = (paymentFlow: "authorization" | "upfront" | undefined, amount: string) => req({ amount, extra: { name: "USDC", version: "2", paymentFlow } });
  for (const after of ["authorization", undefined] as const) {
    const sel = selectRequirement([flow("upfront", "1"), flow(after, "2"), flow(after, "3")], URL_, policy());
    assert.equal(sel.ok && sel.requirement.amount, "2");
  }
  // an offer that doesn't fit the policy doesn't count
  const sel = selectRequirement([flow("upfront", "1"), flow(undefined, "60000")], URL_, policy({ maxPerRequest: usdc("0.05") }));
  assert.equal(sel.ok && sel.requirement.amount, "1");
});

test("policy: per-request cap, host and recipient allowlists", () => {
  assert.equal(selectRequirement([req({ amount: "60000" })], URL_, policy({ maxPerRequest: usdc("0.05") })).ok, false);
  assert.equal(selectRequirement([req()], "http://bad.example/api", policy({ allowedHosts: ["localhost"] })).ok, false);
  assert.equal(selectRequirement([req()], URL_, policy({ allowedPayTo: ["0x0000000000000000000000000000000000000002"] })).ok, false);
  assert.equal(selectRequirement([req()], URL_, policy({ maxPerRequest: usdc("0.05"), allowedHosts: ["localhost"], allowedPayTo: [PAY_TO] })).ok, true);
});

test("policy: zero amount and a requirement without an EIP-712 domain are rejected", () => {
  assert.equal(selectRequirement([req({ amount: "0" })], URL_, policy()).ok, false);
  assert.equal(selectRequirement([req({ extra: {} })], URL_, policy()).ok, false);
});

test("policy: the token's EIP-712 name/version must equal the known token's; an asset listed without them takes the seller's", () => {
  const sel = selectRequirement([req({ extra: { name: "USD Coin", version: "2" } }), req({ extra: { name: "USDC", version: "1" } })], URL_, policy());
  assert.equal(sel.ok, false);
  assert.ok(!sel.ok && sel.rejections.every((r) => /wrong EIP-712 domain/.test(r.reason)));
  assert.deepEqual(BASE_SEPOLIA_USDC.eip712, { name: "USDC", version: "2" });
  const { eip712: _, ...bare } = BASE_SEPOLIA_USDC;
  assert.equal(selectRequirement([req({ extra: { name: "USD Coin", version: "2" } })], URL_, policy({ assets: [bare] })).ok, true);
});

const entry = (n: number, amount: string, validBefore = 1000) => ({
  id: `p:${n}`, payer: PAY_TO, nonce: `0x${n.toString(16).padStart(64, "0")}`, network: "eip155:84532",
  asset: BASE_SEPOLIA_USDC.asset, payTo: PAY_TO, amount, url: URL_, validBefore,
}) as const;

test("ledger: reserved amounts count against the limit; BudgetExceededError if exceeded", async () => {
  const ledger = new Ledger({ budget: { limit: 15_000n, window: "total" }, now: () => 100 });
  await ledger.reserve(entry(1, "10000"));
  await assert.rejects(ledger.reserve(entry(2, "10000")), BudgetExceededError);
  assert.equal(await ledger.remaining(), 5_000n);
});

test("ledger: concurrent reservations can't exceed the limit together", async () => {
  const ledger = new Ledger({ budget: { limit: 10_000n, window: "total" }, now: () => 100 });
  const results = await Promise.allSettled([ledger.reserve(entry(1, "10000")), ledger.reserve(entry(2, "10000"))]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("ledger: reconcile leaves unexpired checks alone; expired ones are released/spent based on the chain", async () => {
  let clock = 100;
  const ledger = new Ledger({ budget: { limit: 20_000n, window: "total" }, now: () => clock });
  await ledger.reserve(entry(1, "10000", 200)); // will turn out unused
  await ledger.reserve(entry(2, "10000", 200)); // will turn out secretly cashed
  const used = new Set([entry(2, "").nonce as string]);
  const checker = async (_a: string, _p: string, nonce: string) => used.has(nonce);

  let r = await ledger.reconcile(checker);
  assert.equal(r.stillPending.length, 2);
  assert.equal(await ledger.remaining(), 0n);

  clock = 231; // expired
  r = await ledger.reconcile(checker);
  assert.deepEqual(r.released.map((e) => e.id), ["p:1"]);
  assert.deepEqual(r.spent.map((e) => e.id), ["p:2"]);
  assert.equal(await ledger.remaining(), 10_000n); // only the unused one came back
});

test("ledger: a failed chain read leaves that entry reserved (nothing half-updated); others still reconcile", async () => {
  let clock = 100;
  const ledger = new Ledger({ now: () => clock });
  await ledger.reserve(entry(1, "10000", 200)); // chain read fails
  await ledger.reserve(entry(2, "10000", 200)); // used, but the proof verifier throws inside isUsed's follow-up → still fine
  await ledger.reserve(entry(3, "10000", 200)); // unused
  await ledger.note("p:2", "HTTP 500", "0xclaimed");
  clock = 231;
  const failing = entry(1, "").nonce as string;
  const usedN = entry(2, "").nonce as string;
  const r = await ledger.reconcile(async (_a, _p, nonce) => {
    if (nonce === failing) throw new Error("RPC down");
    return nonce === usedN;
  }, async () => true);
  assert.deepEqual(r.stillPending.map((e) => e.id), ["p:1"]);
  assert.deepEqual(r.settledLate.map((e) => e.id), ["p:2"]);
  assert.deepEqual(r.released.map((e) => e.id), ["p:3"]);
  const byId = Object.fromEntries((await ledger.entries()).map((e) => [e.id, e]));
  assert.equal(byId["p:1"].status, "reserved");
  assert.equal(byId["p:1"].note, undefined);
  // next round, the chain answers
  const r2 = await ledger.reconcile(async () => false);
  assert.deepEqual(r2.released.map((e) => e.id), ["p:1"]);
});

test("ledger: a cashed check whose request failed at the transport level is marked as such", async () => {
  let clock = 100;
  const ledger = new Ledger({ now: () => clock });
  await ledger.reserve(entry(1, "10000", 200));
  await ledger.transportError("p:1", "timed out (20 s)");
  clock = 231;
  const r = await ledger.reconcile(async () => true);
  assert.equal(r.spent.length, 1);
  assert.equal(r.spent[0].transportError, "timed out (20 s)");
  assert.match(r.spent[0].note ?? "", /transport error/);
});

test("ledger: a cashed check without any recorded answer (this process stopped meanwhile) says nothing about the seller; a recorded answer without a receipt does", async () => {
  let clock = 100;
  const store = new MemoryLedgerStore();
  const before = new Ledger({ store, now: () => clock });
  await before.reserve(entry(1, "10000", 200)); // the process stops here
  await before.reserve(entry(2, "10000", 200));
  await before.note("p:2", "HTTP 200"); // answered, no receipt
  clock = 231;
  const r = await new Ledger({ store, now: () => clock }).reconcile(async () => true);
  const by = Object.fromEntries(r.spent.map((e) => [e.id, e]));
  assert.match(by["p:1"].transportError ?? "", /stopped/);
  assert.equal(by["p:2"].transportError, undefined);
  assert.match(by["p:2"].note ?? "", /no receipt received/);
});

test("ledger: the 24-hour window ignores old spending", async () => {
  let clock = 1_000_000;
  const ledger = new Ledger({ budget: { limit: 10_000n, window: "24h" }, now: () => clock });
  const e = await ledger.reserve(entry(1, "10000", clock + 60));
  await ledger.markSpent(e.id, "0xtx");
  await assert.rejects(ledger.reserve(entry(2, "1")), BudgetExceededError);
  clock += 24 * 3600 + 1;
  await ledger.reserve(entry(3, "10000", clock + 60));
});

test("JSON file store: spending is remembered when the ledger reopens (the limit can't be bypassed by restarting)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "allotr-ledger-"));
  const path = join(dir, "ledger.json");
  try {
    const a = new Ledger({ store: new JsonFileLedgerStore(path), budget: { limit: 10_000n, window: "total" }, now: () => 100 });
    await a.reserve(entry(1, "8000"));
    const b = new Ledger({ store: new JsonFileLedgerStore(path), budget: { limit: 10_000n, window: "total" }, now: () => 100 });
    await assert.rejects(b.reserve(entry(2, "5000")), BudgetExceededError);
    // Windows has no POSIX modes (stat always reports 666/444); access there follows the folder's ACL
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ledger: a proof verifier that can't read the chain leaves the entry reserved; a definite 'no' marks it suspicious", async () => {
  let clock = 100;
  const ledger = new Ledger({ now: () => clock });
  const e = await ledger.reserve(entry(1, "10000", 200));
  await ledger.note(e.id, "HTTP 402 (settlement_pending)", `0x${"22".repeat(32)}`);
  clock = 231;
  const r = await ledger.reconcile(async () => true, async () => { throw new Error("rpc down"); });
  assert.equal(r.stillPending.length, 1);
  assert.equal(r.spent.length, 0);
  assert.equal((await ledger.entries())[0].status, "reserved");
  const r2 = await ledger.reconcile(async () => true, async () => false);
  assert.equal(r2.spent.length, 1);
  assert.match(r2.spent[0].note ?? "", /doesn't belong to this check/);
});

test("ledger: a save says what changed; a change whose save failed comes again with the next one", async () => {
  const seen: [string, string | null][][] = [];
  let full = false;
  const store = {
    load: async () => [],
    save: async (_all: unknown, changes?: ReadonlyMap<string, { status: string } | null>) => {
      if (full) throw new Error("disk full");
      seen.push([...changes!].map(([id, e]) => [id, e && e.status]));
    },
  };
  const ledger = new Ledger({ store, now: () => 100 });
  const [a, b] = [await ledger.reserve(entry(1, "1")), await ledger.reserve(entry(2, "1"))];
  full = true;
  await assert.rejects(ledger.markSpent(a.id), /disk full/);
  full = false;
  await ledger.cancel(b.id);
  await ledger.markSpent("unknown");
  assert.deepEqual(seen, [[[a.id, "reserved"]], [[b.id, "reserved"]], [[a.id, "spent"], [b.id, null]]]);
});

test("ledger: keepSettled removes the oldest settled entries, never open or recent ones, and nothing where a budget is counted", async () => {
  let clock = 0;
  const fill = async (ledger: Ledger) => {
    for (let i = 1; i <= 6; i++) {
      clock = i * 1000;
      const e = await ledger.reserve(entry(i, "1", clock + 60));
      if (i !== 2) await ledger.markSpent(e.id);
    }
    return (await ledger.entries()).map((e) => e.createdAt / 1000);
  };
  assert.deepEqual(await fill(new Ledger({ now: () => clock, keepSettled: 3 })), [2, 5, 6]);
  assert.deepEqual(await fill(new Ledger({ now: () => clock, keepSettled: 0 })), [2, 6]);
  assert.equal((await fill(new Ledger({ now: () => clock }))).length, 6);
  assert.equal((await fill(new Ledger({ now: () => clock, keepSettled: 3, budget: { limit: 100n, window: "24h" } }))).length, 6);
});

test("ledger: the release margin is configurable", async () => {
  let clock = 100;
  const ledger = new Ledger({ now: () => clock, reconcileMarginSeconds: 0 });
  await ledger.reserve(entry(1, "10000", 200));
  clock = 201;
  assert.equal((await ledger.reconcile(async () => false)).released.length, 1);
});
