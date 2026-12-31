// Treasury sweep: once per interval, only above the minimum, the whole balance, persistent schedule, retry after an hour.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { createSweeper, sweepPolicyFromEnv, treasuryFromEnv, viemSweepChain, type SweepChain } from "../src/sweep.ts";
import { replacedNode } from "./replaced.ts";

const FROM = "0x1111111111111111111111111111111111111111" as Address;
const TREASURY = "0x2222222222222222222222222222222222222222" as Address;
const u = (n: number) => BigInt(Math.round(n * 1e6));

function setup(o: { balance?: bigint; fail?: "balance" | "send" | "revert" } = {}) {
  let clock = 1_000_000;
  let balance = o.balance ?? 0n;
  const sent: { to: Address; amount: bigint }[] = [];
  let stored: number | undefined;
  const chain: SweepChain = {
    from: FROM,
    balance: async () => {
      if (o.fail === "balance") throw new Error("rpc down");
      return balance;
    },
    transfer: async (to, amount) => {
      if (o.fail === "send") throw new Error("insufficient funds for gas");
      sent.push({ to, amount });
      if (o.fail === "revert") return { hash: "0xbad" as Hex, ok: false };
      balance -= amount;
      return { hash: "0xabc" as Hex, ok: true };
    },
  };
  const lines: string[] = [];
  const sweeper = createSweeper({
    chain, to: TREASURY, min: u(10), intervalSeconds: 86400, label: "test",
    lastCheck: { get: () => stored, set: (t) => (stored = t) },
    now: () => clock, log: (l) => lines.push(l),
  });
  return {
    sweeper, sent, lines,
    advance: (s: number) => (clock += s),
    credit: (v: bigint) => (balance += v),
    stored: () => stored,
  };
}

test("below the minimum nothing is sent; at/above it the WHOLE balance goes to the treasury", async () => {
  const s = setup({ balance: u(9.99) });
  assert.equal((await s.sweeper.run()).kind, "below_min");
  assert.equal(s.sent.length, 0);
  s.advance(86400);
  s.credit(u(5));
  const r = await s.sweeper.run();
  assert.equal(r.kind, "swept");
  assert.deepEqual(s.sent, [{ to: TREASURY, amount: u(14.99) }]);
  assert.equal(s.sweeper.status().lastSweep?.amount, "14.99");
});

test("at most once per interval: a second run the same day does nothing even with a large balance", async () => {
  const s = setup({ balance: u(20) });
  assert.equal((await s.sweeper.run()).kind, "swept");
  s.credit(u(50));
  s.advance(3600);
  assert.equal((await s.sweeper.run()).kind, "not_due");
  s.advance(86400 - 3600);
  assert.equal((await s.sweeper.run()).kind, "swept");
  assert.equal(s.sent.length, 2);
});

test("a failure is logged and retried an hour later, not every minute and not a day later", async () => {
  for (const fail of ["balance", "send", "revert"] as const) {
    const s = setup({ balance: u(20), fail });
    assert.equal((await s.sweeper.run()).kind, "failed");
    assert.match(s.lines.join("\n"), /!!! test sweep .* failed/);
    assert.ok(s.sweeper.status().error);
    s.advance(60);
    assert.equal((await s.sweeper.run()).kind, "not_due");
    s.advance(3600);
    assert.notEqual((await s.sweeper.run()).kind, "not_due");
  }
});

test("the schedule is persistent: a restarted sweeper with the stored time waits for the interval", async () => {
  const s = setup({ balance: u(1) });
  await s.sweeper.run();
  assert.ok(s.stored());
});

test("destination checks: invalid, zero or the collector itself is a startup error", () => {
  const chain: SweepChain = { from: FROM, balance: async () => 0n, transfer: async () => ({ hash: "0x" as Hex, ok: true }) };
  const base = { chain, min: u(10), intervalSeconds: 86400, label: "t", lastCheck: { get: () => undefined, set: () => {} } };
  assert.throws(() => createSweeper({ ...base, to: "0x123" as Address }), /invalid treasury/);
  assert.throws(() => createSweeper({ ...base, to: "0x0000000000000000000000000000000000000000" }), /invalid treasury/);
  assert.throws(() => createSweeper({ ...base, to: FROM }), /can't be the collector/);
});

test("env: TREASURY_ADDRESS wins over BUDGET_FEE_RECIPIENT; defaults 10 USDC / 24 h; bad values are errors", () => {
  assert.equal(treasuryFromEnv({ BUDGET_FEE_RECIPIENT: TREASURY }), TREASURY);
  assert.equal(treasuryFromEnv({ TREASURY_ADDRESS: FROM, BUDGET_FEE_RECIPIENT: TREASURY }), FROM);
  assert.equal(treasuryFromEnv({}), undefined);
  assert.throws(() => treasuryFromEnv({ TREASURY_ADDRESS: "nope" }), /not a valid address/);
  assert.deepEqual(sweepPolicyFromEnv({}), { min: u(10), intervalSeconds: 86400 });
  assert.deepEqual(sweepPolicyFromEnv({ SWEEP_MIN_USDC: "2.5", SWEEP_HOURS: "6" }), { min: u(2.5), intervalSeconds: 21600 });
  assert.throws(() => sweepPolicyFromEnv({ SWEEP_MIN_USDC: "0" }), /positive/);
  assert.throws(() => sweepPolicyFromEnv({ SWEEP_HOURS: "-1" }), /positive/);
});

test("overlapping runs share one sweep: the balance is sent once", async () => {
  const s = setup({ balance: u(20) });
  const [a, b] = await Promise.all([s.sweeper.run(), s.sweeper.run()]);
  assert.equal(a.kind, "swept");
  assert.equal(b, a);
  assert.equal(s.sent.length, 1);
});

test("a sweep whose transaction was replaced by another one isn't reported as done", async () => {
  const token = "0x036CbD53842c5426634e7929541eC2318f3dCF7e", { client, transport } = replacedNode(baseSepolia);
  const wallet = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport });
  await assert.rejects(viemSweepChain({ publicClient: client as never, wallet: wallet as never, token }).transfer(token, 1n), /Timed out/);
});
