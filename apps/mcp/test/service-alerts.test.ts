import { test } from "node:test";
import assert from "node:assert/strict";
import { chainCheck, createServiceAlerts } from "../src/service-alerts.ts";
import { createLogAlerts } from "../src/log-alerts.ts";

test("a service that stops answering: an urgent email after three missed checks, hourly while it lasts, and one when it's back", async () => {
  let up = true, t = Date.parse("2027-01-15T10:00:00Z");
  const mails: { s: string; urgent: boolean }[] = [];
  const a = createServiceAlerts({
    now: () => t, timeoutMs: 20, notify: (s, _t, o) => mails.push({ s, urgent: !!o?.urgent }),
    services: [
      { tr: "Ödeme servisi", en: "facilitator", check: async () => { if (!up) throw new Error("ECONNREFUSED"); return true; } },
      { tr: "Asılı", en: "hanging", check: () => (up ? Promise.resolve(true) : new Promise(() => {})) },
    ],
  });
  const minutes = async (n: number) => { for (let i = 0; i < n; i++) { t += 60_000; await a.tick(); } };
  await minutes(2);
  up = false;
  await minutes(2);
  up = true;
  await minutes(1); // a restart: nobody is told
  assert.deepEqual(mails, []);
  up = false;
  await minutes(3);
  assert.deepEqual(mails.splice(0), [{ s: "Ödeme servisi çalışmıyor / the facilitator is down", urgent: true }, { s: "Asılı çalışmıyor / the hanging is down", urgent: true }]);
  await minutes(59);
  assert.equal(mails.length, 0);
  await minutes(1);
  assert.equal(mails.splice(0).length, 2);
  up = true;
  await minutes(2);
  assert.deepEqual(mails, [{ s: "Allotr: facilitator works again", urgent: false }, { s: "Allotr: hanging works again", urgent: false }]);
});

test("the blockchain node counts as down when its newest block is old", async () => {
  assert.equal(await chainCheck(async () => 1_000, 180, () => 1_180_000)(), true);
  assert.equal(await chainCheck(async () => 1_000, 180, () => 1_181_000)(), false);
});

test("log lines about failing payments and attacks are urgent and don't wait behind the ordinary ones", async () => {
  let t = 1_000;
  const events: { seq: number; at: number; line: string }[] = [];
  const mails: { s: string; text: string; urgent: boolean }[] = [];
  const a = createLogAlerts({ now: () => t, since: 0, maxPerHour: 1, sources: { facilitator: () => ({ seq: events.length, recent: events }) }, notify: (s, text, o) => mails.push({ s, text, urgent: !!o?.urgent }) });
  const line = (l: string) => events.push({ seq: events.length + 1, at: t, line: l });
  line("col_1 receipt never arrived");
  await a.tick();
  line("col_2 receipt never arrived"); // over the hour's limit
  line("URGENT payments are failing: 3 of 3 in the last hour");
  await a.tick();
  line("40 settlements reverted in the last hour, 0.01 ETH gas.");
  await a.tick();
  await a.tick();
  assert.deepEqual(mails.map((m) => [m.s, m.urgent]), [
    ["Allotr: an event needs review (facilitator)", false], ["Ödemeler başarısız oluyor (facilitator)", true], ["Saldırı olabilir: çok sayıda ödeme zincirde geri çevrildi (facilitator)", true],
  ]);
  assert.equal(mails[1]!.text.includes("col_2"), false);
  t += 3_600_000;
  await a.tick();
  assert.match(mails[3]!.text, /col_2/);
});
