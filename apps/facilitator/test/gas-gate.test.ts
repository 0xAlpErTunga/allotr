// "Could we settle right now?": answered from the gas monitor's last reading, never with a chain read per request.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";
import { ERR } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore, SETTLEMENT_GAS_LIMIT } from "@allotrxyz/facilitator";
import { createSettlementGas } from "../src/gas-gate.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const PRICE = 6_000_000n;
const FLOOR = PRICE * SETTLEMENT_GAS_LIMIT * 5n;

function setup(balance: bigint | Error, price: bigint | Error = PRICE) {
  const s = { balance, price, reads: 0, t: 0 };
  const give = async (v: bigint | Error) => {
    if (v instanceof Error) throw v;
    return v;
  };
  const gas = createSettlementGas({
    address: "0xabc", label: "test", min: parseEther("0.0025"), log: () => {}, clock: () => s.t,
    read: () => (s.reads++, give(s.balance)), price: () => give(s.price),
  });
  const f = createFacilitator({ chain: new FakeChain(), writer: new FakeWriter(), store: new MemorySettlementStore(), networks, now, gas: gas.gate });
  return { s, ...gas, f };
}
const background = () => new Promise((r) => setTimeout(r, 5));

test("an empty settlement wallet: /verify says so, and accepts again soon after it's topped up", async () => {
  const { s, monitor, f } = setup(FLOOR - 1n);
  await monitor.check();
  const req = await fixture().request();
  for (let i = 0; i < 20; i++) assert.equal((await f.verify(req)).invalidReason, "invalid_exact_evm_facilitator_insufficient_balance");
  assert.equal(s.reads, 1); // no reading per request
  s.balance = parseEther("0.005");
  s.t += 15_000;
  assert.equal((await f.verify(req)).isValid, false); // this one starts a new reading
  await background();
  assert.equal(s.reads, 2);
  assert.equal((await f.verify(req)).isValid, true);
});

test("the floor follows the gas price", async () => {
  const { s, monitor, gate } = setup(FLOOR);
  await monitor.check();
  assert.equal(gate.canPay(), true);
  s.price = PRICE * 2n;
  await monitor.check();
  assert.equal(gate.canPay(), false);
});

test("a balance or a price that can't be read doesn't stop verification", async () => {
  const req = await fixture().request();
  const never = setup(new Error("rpc down"));
  assert.equal((await never.f.verify(req)).isValid, true); // nothing read yet
  await never.monitor.check();
  assert.equal((await never.f.verify(req)).isValid, true);
  const noPrice = setup(0n, new Error("rpc down"));
  await noPrice.monitor.check();
  assert.equal((await noPrice.f.verify(req)).isValid, true);
  const later = setup(0n);
  await later.monitor.check();
  assert.equal((await later.f.verify(req)).isValid, false);
  later.s.balance = new Error("rpc down"); // the last known balance says nothing about now
  await later.monitor.check();
  assert.equal((await later.f.verify(req)).isValid, true);
});

test("/verify refuses while our wallet can't pay, only what would otherwise be valid; /settle still tries", async () => {
  const s = { chain: new FakeChain(), writer: new FakeWriter() };
  let canPay = false;
  let rechecks = 0;
  const f = createFacilitator({ ...s, store: new MemorySettlementStore(), networks, now, gas: { canPay: () => canPay, recheck: () => void rechecks++ } });
  const fx = fixture();
  const req = await fx.request();
  const v = await f.verify(req);
  assert.deepEqual([v.isValid, v.invalidReason, v.payer], [false, "invalid_exact_evm_facilitator_insufficient_balance", fx.payer.address]);
  s.chain.balance = 0n;
  assert.equal((await f.verify(req)).invalidReason, ERR.insufficientFunds); // the payment's own problem comes first
  s.chain.balance = 1_000_000n;
  assert.equal((await f.settle(req)).success, true);
  assert.equal(rechecks, 0);
  s.writer.sendError = new Error("insufficient funds for gas * price + value");
  assert.equal((await f.settle(await fx.request())).errorReason, ERR.facilitatorNoGas);
  assert.equal(rechecks, 1);
  canPay = true;
  assert.equal((await f.verify(await fx.request())).isValid, true);
});
