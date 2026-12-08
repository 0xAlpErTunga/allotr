// Pro usage fee rate: the MCP service pushes the Pro agents to PUT /internal/plan-rates (shared key); /spend/fee and the
// ledger then charge those agents the Pro rate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDC, chain as baseChain } from "@allotrxyz/shared";
import { MemoryUsageStore, usageFeeLedger } from "@allotrxyz/spend-controller";
import { createBudgetService } from "../src/service.ts";
import { openUsageStore, planRates } from "../src/usage-store.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const KEY = "k".repeat(43);

function setup(withPlans = true) {
  let now = 1_000;
  const store = openUsageStore(":memory:");
  const rates = planRates({ store, proBps: 10, now: () => now });
  const recipient = addr();
  const ledgerStore = new MemoryUsageStore();
  const usage = usageFeeLedger({
    store: ledgerStore, logs: { latestBlock: async () => 1n, transfersFrom: async () => [] }, bps: 25, recipient,
    rateOf: (a) => rates.rateOf(a),
  });
  const app = createBudgetService({
    relayer: addr(), chain: {} as never, maxTopUp: 1_000_000n, maxPerHour: 30, chainId: baseChain.id, usdc: USDC.address,
    spend: { chain: {} as never, controller: addr(), fee: { min: 0n, bps: 25, grant: 10_000n, recipient }, usage },
    ...(withPlans && { plans: { rates, key: KEY } }),
  });
  const put = (body: unknown, key = KEY) =>
    app.request("/internal/plan-rates", { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  return { app, put, rates, usage, advance: (s: number) => (now += s), close: () => store.close() };
}

test("PUT /internal/plan-rates: only with the key, a valid body, and newer than the last push", async () => {
  const s = setup();
  const agent = addr();
  assert.equal((await s.put({ at: 1, agents: [] }, "wrong")).status, 401);
  assert.equal((await s.app.request("/internal/plan-rates", { method: "PUT", body: "{}" })).status, 401);
  assert.equal((await s.put({ at: 1, agents: [{ agent: "x", until: 5 }] })).status, 400);
  assert.equal((await s.put({ at: "1", agents: [] })).status, 400);
  assert.equal((await s.put({ at: 1, agents: [{ agent, until: 1.5 }] })).status, 400);
  const ok = await s.put({ at: 10, agents: [{ agent, until: 2_000 }] });
  assert.deepEqual(await ok.json(), { ok: true, applied: true, active: 1 });
  assert.equal(s.rates.rateOf(agent), 10);
  assert.deepEqual(await (await s.put({ at: 5, agents: [] })).json(), { ok: true, applied: false, active: 1 }); // stale push
  assert.equal(s.rates.rateOf(agent), 10);
  s.close();
});

test("/spend/fee reports the agent's current rate; /info announces the Pro rate", async () => {
  const s = setup();
  const pro = addr(), free = addr();
  await s.put({ at: 1, agents: [{ agent: pro, until: 2_000 }] });
  await s.usage.owed(pro);
  await s.usage.owed(free);
  const bps = async (a: string) => ((await (await s.app.request(`/spend/fee?agent=${a}`)).json()) as { bps: number }).bps;
  assert.equal(await bps(pro), 10);
  assert.equal(await bps(free), 25);
  assert.equal(((await (await s.app.request("/info")).json()) as { fee: { proBps?: number } }).fee.proBps, 10);
  s.advance(1_500); // Pro time is over
  assert.equal(await bps(pro), 25);
  s.close();
});

test("without a key the endpoint doesn't exist and /info has no Pro rate", async () => {
  const s = setup(false);
  assert.equal((await s.put({ at: 1, agents: [] })).status, 404);
  assert.equal(((await (await s.app.request("/info")).json()) as { fee: { proBps?: number } }).fee.proBps, undefined);
  s.close();
});
