// Low gas alerts: one email when a wallet drops low, a daily reminder while it stays low, one when it's topped up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGasAlerts, healthGasSource, type GasReading } from "../src/gas-alerts.ts";

const reading = (low: boolean, balance = low ? "0.0001" : "0.01"): GasReading => ({ address: "0xabc", balance, min: "0.001", low });

test("gas alerts: low → email once, reminder after a day, topped up → email; an unreachable source sends nothing", async () => {
  let t = 0;
  let relay: GasReading = reading(false);
  let down = false;
  const sent: string[] = [];
  const alerts = createGasAlerts({
    sources: [async () => ({ "relay wallet": relay }), async () => (down ? Promise.reject(new Error("ECONNREFUSED")) : { "fee collector": reading(false) })],
    notify: (subject) => sent.push(subject),
    now: () => t,
  });
  await alerts.tick();
  assert.deepEqual(sent, []);
  relay = reading(true);
  await alerts.tick();
  t += 3_600_000;
  await alerts.tick(); // still low, within the day: no repeat
  assert.deepEqual(sent, ["Cüzdanda para azaldı / the relay wallet is low on gas"]);
  t += 86_400_000;
  down = true;
  await alerts.tick(); // a day later: reminder; the unreachable source doesn't count as low
  assert.equal(sent.length, 2);
  relay = reading(false);
  await alerts.tick();
  assert.deepEqual(sent.at(-1), "Allotr: relay wallet gas topped up");
  await alerts.tick();
  assert.equal(sent.length, 3);
});

test("healthGasSource: picks the named gas fields from /health, ignores others", async () => {
  const fetchFn = (async () => Response.json({ ok: true, gas: reading(true), collectorGas: reading(false), sweep: { last: 1 } })) as unknown as typeof fetch;
  const r = await healthGasSource("http://x/health", { gas: "settlement wallet", collectorGas: "fee collector", missing: "nope" }, fetchFn)();
  assert.deepEqual(Object.keys(r), ["settlement wallet", "fee collector"]);
  assert.equal(r["settlement wallet"].low, true);
});
