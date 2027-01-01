// Pro subscription: subscribe, renew, grace, expiry, cancel/resume, grant checks, and no double charge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { openMcpDatabase } from "../src/sqlite.ts";
import { SubscriptionService, type SubscriptionChain, type SubscriptionEvent } from "../src/subscriptions.ts";

const COLLECTOR = "0x00000000000000000000000000000000000000C0" as Address;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address;
const OWNER = "0x00000000000000000000000000000000000000a1" as Address;
const DAY = 86_400;
const PRICE = 9_000_000n;

function world(o: { confirm?: boolean | null; paused?: () => boolean } = {}) {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "acc" });
  db.accounts.create({ id: "other" });
  let clock = 1_800_000_000;
  const grants = new Map<bigint, { owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number; periodLimit: bigint; period: number; canDelegate: boolean }>();
  const state = { balance: 100_000_000n, available: 9_000_000n, sent: [] as { id: bigint; amount: bigint }[], confirm: o.confirm === undefined ? true : o.confirm, topUpFails: false as boolean | string, gate: undefined as Promise<void> | undefined, balanceGate: undefined as Promise<void> | undefined };
  const chain: SubscriptionChain = {
    collector: COLLECTOR, usdc: USDC,
    grant: async (id) => grants.get(id) ?? null,
    available: async () => state.available,
    balance: async () => {
      if (state.balanceGate) await state.balanceGate;
      return state.balance;
    },
    topUp: async (id, amount) => {
      if (state.topUpFails) throw new Error(typeof state.topUpFails === "string" ? state.topUpFails : "execution reverted");
      state.sent.push({ id, amount });
      return `0x${state.sent.length.toString(16).padStart(64, "0")}` as Hex;
    },
    confirm: async () => {
      if (state.gate) await state.gate;
      return state.confirm;
    },
  };
  const events: SubscriptionEvent[] = [];
  let changes = 0;
  const svc = new SubscriptionService({
    store: db.subscriptions, chain, price: PRICE, now: () => clock,
    linked: (a) => (a === "acc" ? [OWNER] : []),
    notify: (_a, e) => void events.push(e),
    onChange: () => void changes++, ...(o.paused ? { paused: o.paused } : {}),
  });
  const grant = (id: bigint, over: Partial<NonNullable<ReturnType<typeof grants.get>>> = {}) =>
    grants.set(id, { owner: OWNER, agent: COLLECTOR, token: USDC, revoked: false, expiry: clock + 400 * DAY, periodLimit: PRICE, period: 30 * DAY, canDelegate: false, ...over });
  return { db, svc, state, events, grant, grants, tick: (s: number) => (clock += s), now: () => clock, changes: () => changes };
}

test("subscribe: first payment right away → Pro for 30 days; renews at period end from the old end, not from now", async () => {
  const w = world();
  w.grant(1n);
  assert.equal(w.svc.isPro("acc"), false);
  const v = await w.svc.subscribe("acc", 1n);
  assert.equal(v.plan, "pro");
  assert.equal(v.subscription?.status, "active");
  assert.deepEqual(w.state.sent, [{ id: 1n, amount: PRICE }]);
  assert.deepEqual(w.events, ["subscribed"]);
  const end = v.subscription!.periodEnd;
  assert.equal(end, w.now() + 30 * DAY);
  w.tick(30 * DAY + 120); // the job ran two minutes late
  await w.svc.tick();
  assert.equal(w.state.sent.length, 2);
  const s = w.svc.view("acc").subscription!;
  assert.equal(s.periodStart, end); // no drift: the new period follows the old one
  assert.equal(s.periodEnd, end + 30 * DAY);
  assert.deepEqual(w.events, ["subscribed", "renewed"]);
  await w.svc.tick(); // nothing due
  assert.equal(w.state.sent.length, 2);
});

test("renewal fails → grace (3 days, retried daily, email) → expired; paying in grace starts a fresh period", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  w.state.balance = 1n; // not enough USDC: no transaction is even sent
  w.tick(30 * DAY);
  await w.svc.tick();
  let s = w.svc.view("acc").subscription!;
  assert.equal(s.status, "grace");
  assert.match(s.lastError?.error ?? "", /holds less than 9 USDC/);
  assert.equal(s.lastError?.code, "plan_fail_balance"); // coded, so the panel shows it in the user's language
  assert.deepEqual(s.lastError?.params, { owner: getAddress(OWNER), price: "9" });
  assert.equal(w.state.sent.length, 1);
  assert.equal(w.svc.isPro("acc"), true); // still Pro during grace
  assert.deepEqual(w.events, ["subscribed", "payment_failed"]);
  w.tick(3600);
  await w.svc.tick(); // not retried within a day
  assert.equal(w.events.length, 2);
  w.tick(DAY);
  await w.svc.tick(); // retried, still failing, no second email
  assert.equal(w.events.length, 2);
  assert.equal(w.svc.view("acc").subscription!.status, "grace");
  w.tick(2 * DAY);
  await w.svc.tick();
  s = w.svc.view("acc").subscription!;
  assert.equal(s.status, "expired");
  assert.equal(w.svc.isPro("acc"), false);
  assert.deepEqual(w.events, ["subscribed", "payment_failed", "expired"]);

  // A second account path: paying during grace starts the new period at the payment
  const g = world();
  g.grant(1n);
  await g.svc.subscribe("acc", 1n);
  g.state.balance = 1n;
  g.tick(30 * DAY);
  await g.svc.tick();
  g.state.balance = 100_000_000n;
  g.tick(DAY);
  await g.svc.tick();
  const r = g.svc.view("acc").subscription!;
  assert.equal(r.status, "active");
  assert.equal(r.periodStart, g.now());
  assert.equal(r.periodEnd, g.now() + 30 * DAY);
});

test("cancel: Pro until the period ends, no renewal; subscribing again with time left resumes without a charge", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  w.svc.cancel("acc");
  assert.equal(w.svc.view("acc").subscription!.status, "canceled");
  assert.equal(w.svc.isPro("acc"), true);
  w.tick(10 * DAY);
  await w.svc.subscribe("acc", 1n); // resume
  assert.equal(w.svc.view("acc").subscription!.status, "active");
  assert.equal(w.state.sent.length, 1);
  w.svc.cancel("acc");
  w.tick(20 * DAY + 1);
  await w.svc.tick();
  assert.equal(w.svc.view("acc").subscription!.status, "expired");
  assert.equal(w.state.sent.length, 1); // never renewed
  assert.throws(() => w.svc.cancel("acc"), /no active subscription/);
});

test("grant checks: owner linked, given to the collector, USDC, live, enough per period, lasts a period, not someone else's", async () => {
  const w = world();
  const cases: [Parameters<typeof w.grant>[1], RegExp][] = [
    [{ agent: "0x00000000000000000000000000000000000000Ff" as Address }, /wasn't given to the subscription address/],
    [{ token: "0x00000000000000000000000000000000000000Ee" as Address }, /isn't a USDC grant/],
    [{ revoked: true }, /revoked or expired/],
    [{ owner: "0x00000000000000000000000000000000000000B2" as Address }, /isn't a wallet linked to this account/],
    [{ periodLimit: PRICE - 1n }, /at least 9 USDC per period/],
    [{ period: 31 * DAY }, /period of at most 30 days/],
    [{ period: 0, periodLimit: 0n }, /at least 9 USDC per period/],
    [{ expiry: w.now() + 10 * DAY }, /expires too soon/],
  ];
  let id = 10n;
  for (const [over, re] of cases) {
    w.grant(++id, over);
    await assert.rejects(w.svc.subscribe("acc", id), re);
  }
  await assert.rejects(w.svc.subscribe("acc", 999n), /isn't on-chain/);
  assert.equal(w.state.sent.length, 0);
});

test("money safety: an unconfirmed charge blocks another; it's settled later; no receipt in an hour → unknown, no automatic retry", async () => {
  const w = world({ confirm: null });
  w.grant(1n);
  const v = await w.svc.subscribe("acc", 1n);
  assert.equal(v.subscription?.status, "pending");
  assert.equal(v.plan, "free");
  await assert.rejects(w.svc.subscribe("acc", 1n), /still being confirmed/);
  w.state.confirm = true;
  w.tick(60);
  await w.svc.tick();
  assert.equal(w.svc.view("acc").subscription!.status, "active");
  assert.deepEqual(w.events, ["subscribed"]);
  assert.equal(w.state.sent.length, 1);

  // renewal whose receipt never shows up
  w.state.confirm = null;
  w.tick(30 * DAY);
  await w.svc.tick();
  assert.equal(w.state.sent.length, 2);
  w.tick(3601);
  await w.svc.tick();
  const c = w.svc.view("acc").charges[0];
  assert.equal(c.status, "unknown");
  w.tick(DAY);
  await w.svc.tick();
  assert.equal(w.state.sent.length, 2); // never charged again automatically
});

test("a double click charges once: a second subscribe while the first is in flight is refused", async () => {
  const w = world();
  w.grant(1n);
  const [a, b] = await Promise.allSettled([w.svc.subscribe("acc", 1n), w.svc.subscribe("acc", 1n)]);
  assert.equal([a, b].filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(w.state.sent.length, 1);
});

test("an unknown renewal charge never means Pro for free: Pro ends after the period + grace even while charges are paused", async () => {
  const w = world();
  w.grant(1n);
  const end = (await w.svc.subscribe("acc", 1n)).subscription!.periodEnd;
  w.state.confirm = null;
  w.tick(end - w.now() + 60);
  await w.svc.tick(); // renewal sent, no receipt
  w.tick(3601);
  await w.svc.tick(); // → unknown: automatic charges pause
  assert.equal(w.svc.isPro("acc"), true); // still inside the grace window
  w.tick(3 * DAY);
  await w.svc.tick();
  assert.equal(w.svc.isPro("acc"), false);
});

test("cancel while a renewal is in flight: the paid period is kept, renewals stay off", async () => {
  const w = world({ confirm: null });
  w.grant(1n);
  w.state.confirm = true;
  const end = (await w.svc.subscribe("acc", 1n)).subscription!.periodEnd;
  w.state.confirm = null;
  w.tick(end - w.now() + 60);
  await w.svc.tick(); // renewal sent, receipt pending
  w.svc.cancel("acc");
  w.state.confirm = true;
  w.tick(60);
  await w.svc.tick(); // the charge confirms
  const s = w.svc.view("acc").subscription!;
  assert.equal(s.status, "canceled");
  assert.equal(s.periodEnd, end + 30 * DAY);
  w.tick(31 * DAY);
  await w.svc.tick();
  assert.equal(w.state.sent.length, 2); // no further renewal
});

test("a failed send or a reverted payment takes nothing; a brand-new subscription doesn't become Pro", async () => {
  const w = world();
  w.grant(1n);
  w.state.topUpFails = true;
  await assert.rejects(w.svc.subscribe("acc", 1n), /couldn't be sent/);
  assert.equal(w.svc.isPro("acc"), false);
  w.state.topUpFails = false;
  w.state.confirm = false;
  await assert.rejects(w.svc.subscribe("acc", 1n), /failed on-chain/);
  assert.equal(w.svc.isPro("acc"), false);
  w.state.confirm = true;
  await w.svc.subscribe("acc", 1n);
  assert.equal(w.svc.isPro("acc"), true);
  assert.deepEqual(w.svc.view("acc").charges.map((c) => c.status), ["success", "failed", "failed"]);
  assert.deepEqual(w.svc.view("acc").charges.map((c) => c.error?.code ?? null), [null, "plan_fail_reverted", "plan_fail_send"]);
});

test("plans not enforced: every account may use Pro features; enforced: only subscribers", async () => {
  const w = world();
  assert.equal(w.svc.allows("acc"), true);
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "acc" });
  const enforced = new SubscriptionService({
    store: db.subscriptions, price: PRICE, enforced: true, linked: () => [],
    chain: { collector: COLLECTOR, usdc: USDC, grant: async () => null, available: async () => 0n, balance: async () => 0n, topUp: async () => "0x" as Hex, confirm: async () => null },
  });
  assert.equal(enforced.allows("acc"), false);
});

test("collector out of gas: the user sees a plain message (nothing taken), the log says what to do", async () => {
  const w = world();
  w.grant(1n);
  w.state.topUpFails = "The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account.";
  await assert.rejects(w.svc.subscribe("acc", 1n), /couldn't send the payment right now \(on our side\); nothing was taken/);
  assert.equal(w.svc.isPro("acc"), false);
});

test("stored failure reasons: coded JSON is decoded; an old plain-text row is shown as is", async () => {
  const { decodeFailure } = await import("../src/subscriptions.ts");
  assert.deepEqual(decodeFailure(JSON.stringify({ code: "plan_fail_limit", params: { id: "3", price: "9" } })), {
    error: "grant #3 has less than 9 USDC left for this period", code: "plan_fail_limit", params: { id: "3", price: "9" },
  });
  assert.deepEqual(decodeFailure("the payment transaction failed on-chain"), { error: "the payment transaction failed on-chain" });
  assert.deepEqual(decodeFailure(JSON.stringify({ code: "not_a_code" })), { error: JSON.stringify({ code: "not_a_code" }) });
  assert.equal(decodeFailure(null), null);
});

test("proAccounts (the relay's Pro rate): active is open-ended, canceled until the period end; every change calls onChange", async () => {
  const w = world();
  w.grant(1n);
  assert.deepEqual(w.svc.proAccounts(), []);
  await w.svc.subscribe("acc", 1n);
  assert.ok(w.changes() >= 1);
  assert.deepEqual(w.svc.proAccounts(3600), [{ account: "acc", until: w.now() + 3600 }]);
  const end = w.svc.view("acc").subscription!.periodEnd;
  const before = w.changes();
  w.svc.cancel("acc");
  assert.equal(w.changes(), before + 1);
  assert.deepEqual(w.svc.proAccounts(), [{ account: "acc", until: end }]);
  w.tick(31 * DAY);
  await w.svc.tick();
  assert.deepEqual(w.svc.proAccounts(), []);
});

test("a subscribe confirming its charge while the minute job runs: one payment = one period (the job doesn't apply it too)", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  w.state.balance = 1n;
  w.tick(30 * DAY);
  await w.svc.tick(); // renewal fails → grace
  assert.equal(w.svc.view("acc").subscription!.status, "grace");
  w.state.balance = 100_000_000n;
  let open!: () => void;
  w.state.gate = new Promise((r) => (open = r));
  const sub = w.svc.subscribe("acc", 1n); // pays in grace; its confirmation hangs
  while (w.state.sent.length < 2) await new Promise((r) => setImmediate(r));
  const job = w.svc.tick(); // sees the 'sent' charge in the database
  open();
  await Promise.all([sub, job]);
  const s = w.svc.view("acc").subscription!;
  assert.equal(s.status, "active");
  assert.equal(s.periodEnd, w.now() + 30 * DAY); // not 60 days
  assert.equal(w.state.sent.length, 2);
});

test("a cancel while a renewal is being prepared: nothing is charged, the cancel stays", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  w.state.balance = 1n;
  w.tick(30 * DAY);
  await w.svc.tick(); // grace
  w.state.balance = 100_000_000n;
  let open!: () => void;
  w.state.balanceGate = new Promise((r) => (open = r));
  const sub = w.svc.subscribe("acc", 1n);
  const failed = assert.rejects(sub, /canceled while the payment was being prepared/);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); // the charge's pre-checks are waiting on the chain
  w.svc.cancel("acc"); // in grace: ends now
  open();
  await failed;
  assert.equal(w.state.sent.length, 1);
  assert.equal(w.svc.view("acc").subscription!.status, "expired");
});

test("a charge whose send times out is unknown, not failed: the account's automatic charges pause, nothing is taken twice", async () => {
  const w = world();
  w.grant(1n);
  w.state.topUpFails = "HTTP request failed. Status: 504";
  await assert.rejects(w.svc.subscribe("acc", 1n), /still being confirmed/);
  assert.deepEqual(w.svc.view("acc").charges.map((c) => c.status), ["unknown"]);
  w.state.topUpFails = false;
  await assert.rejects(w.svc.subscribe("acc", 1n), /still being confirmed/); // blocked until reviewed
  assert.equal(w.state.sent.length, 0);
});

test("renewal never charges a grant whose number now names someone else's grant (contract redeployed)", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  assert.equal(w.state.sent.length, 1);
  // Grant #1 is now another user's grant to the same collector
  w.grant(1n, { owner: "0x00000000000000000000000000000000000000b2" as Address });
  w.tick(30 * DAY + 60);
  await w.svc.tick();
  assert.equal(w.state.sent.length, 1); // not charged
  assert.equal(w.svc.view("acc").subscription?.status, "grace");
});

test("contract migration: fee grant bindings dropped, subscriptions stop renewing with the old number negated", async () => {
  const w = world();
  w.grant(4n);
  await w.svc.subscribe("acc", 4n);
  w.db.storesFor("_global").kv.set("meta", "spend-controller", "0x00000000000000000000000000000000000000aa");
  w.db.rebindSpendController("0x00000000000000000000000000000000000000BB");
  const s = w.svc.view("acc").subscription!;
  assert.equal(s.status, "canceled");
  assert.equal(String(s.grantId), "-4");
  // A new grant #4 (someone else's or the user's own) can be subscribed with: no collision on the old number
  w.grant(4n);
  assert.equal(String((await w.svc.subscribe("acc", 4n)).subscription?.grantId), "4");
});

test("the user pays while a renewal attempt is being prepared: no 'payment failed', no grace, and nothing is charged again in the paid period", async () => {
  const w = world();
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  w.state.balance = 1n;
  w.tick(30 * DAY);
  await w.svc.tick(); // grace
  w.state.balance = 100_000_000n;
  w.tick(DAY + 60); // the daily retry is due
  let open!: () => void;
  w.state.balanceGate = new Promise((r) => (open = r));
  const job = w.svc.tick();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); // the retry's pre-checks are waiting on the chain
  // Meanwhile the subscription became active and paid up (a payment applied from another path)
  const paid = { ...w.db.subscriptions.get("acc")!, status: "active" as const, periodStart: w.now(), periodEnd: w.now() + 30 * DAY, graceUntil: null, nextAttempt: null, lastError: null };
  w.db.subscriptions.put(paid);
  const events = w.events.length;
  open();
  await job;
  w.state.balanceGate = undefined;
  assert.equal(w.state.sent.length, 1); // the retry sent nothing
  assert.equal(w.svc.view("acc").subscription!.status, "active"); // not pushed back into grace
  assert.equal(w.events.length, events); // no "payment failed" email
  w.tick(DAY + 60);
  await w.svc.tick(); // the next day's job: nothing due inside the paid period
  assert.equal(w.state.sent.length, 1);
});

test("while the security engine has stopped new money, nobody is charged and nobody falls out of Pro for it at once; afterwards it goes on", async () => {
  let paused = false;
  const w = world({ paused: () => paused });
  w.grant(1n);
  await w.svc.subscribe("acc", 1n);
  paused = true;
  await assert.rejects(w.svc.subscribe("other", 1n), (e: { code?: string }) => e.code === "paused");
  w.tick(30 * DAY + 60);
  await w.svc.tick();
  assert.equal(w.state.sent.length, 1);
  assert.deepEqual(w.events, ["subscribed"]); // no "payment failed" for something that isn't the user's doing
  paused = false;
  await w.svc.tick();
  assert.equal(w.state.sent.length, 2);
  assert.deepEqual(w.events, ["subscribed", "renewed"]);
});
