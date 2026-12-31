import { test } from "node:test";
import assert from "node:assert/strict";
import { alertText, type AlertStatus } from "@allotrxyz/shared";
import { createLossBudget } from "../../budget-service/src/loss-budget.ts";
import { createLogAlerts, createStaleAlert, healthAlertSource } from "../src/log-alerts.ts";

const HOUR = 3_600_000;
type Mail = { subject: string; text: string };

test("new events are mailed once per source; old ones and repeats aren't", async () => {
  let t = 10_000;
  const mails: Mail[] = [];
  const relay: AlertStatus = { seq: 1, recent: [{ seq: 1, at: 5_000, line: "before this service started" }] };
  const alerts = createLogAlerts({
    sources: { relay: () => relay, facilitator: () => ({ seq: 0, recent: [] }) },
    notify: (subject, text) => void mails.push({ subject, text }), since: 10_000, now: () => t,
  });
  await alerts.tick();
  assert.equal(mails.length, 0);

  relay.recent.push({ seq: 2, at: 11_000, line: "top-up: outcome unknown" }, { seq: 3, at: 12_000, line: "refund: outcome unknown" });
  await alerts.tick();
  assert.equal(mails.length, 1);
  assert.match(mails[0]!.subject, /2 events need review \(relay\)/);
  assert.match(mails[0]!.text, /top-up: outcome unknown/);
  assert.match(mails[0]!.text, /refund: outcome unknown/);
  assert.doesNotMatch(mails[0]!.text, /before this service started/);

  await alerts.tick();
  assert.equal(mails.length, 1);

  // The relay restarted: it counts from 1 again, at a later time. That's a new event, not the old #1…#3.
  relay.recent = [{ seq: 1, at: 20_000, line: "sweep failed" }];
  await alerts.tick();
  assert.equal(mails.length, 2);
  assert.match(mails[1]!.subject, /an event needs review \(relay\)/);
});

test("an unreadable source is skipped and the others still report", async () => {
  const mails: Mail[] = [];
  const logs: string[] = [];
  const alerts = createLogAlerts({
    sources: {
      relay: () => Promise.reject(new Error("HTTP 502")),
      facilitator: () => ({ seq: 1, recent: [{ seq: 1, at: 2, line: "c1 outcome unknown" }] }),
    },
    notify: (subject, text) => void mails.push({ subject, text }), log: (l) => void logs.push(l), since: 1, now: () => 5,
  });
  await alerts.tick();
  assert.equal(mails.length, 1);
  assert.match(logs[0]!, /relay couldn't be read \(HTTP 502\)/);
});

test("emails are capped per hour; what didn't fit goes out later, long lists are cut", async () => {
  let t = 0;
  const mails: Mail[] = [];
  const src: AlertStatus = { seq: 0, recent: [] };
  const alerts = createLogAlerts({ sources: { relay: () => src }, notify: (subject, text) => void mails.push({ subject, text }), since: 0, maxPerHour: 2, maxLines: 3, now: () => t });
  for (let i = 1; i <= 2; i++) {
    src.recent.push({ seq: i, at: t, line: `event ${i}` });
    await alerts.tick();
    t += 60_000;
  }
  assert.equal(mails.length, 2);
  for (let i = 3; i <= 7; i++) src.recent.push({ seq: i, at: t, line: `event ${i}` });
  await alerts.tick();
  assert.equal(mails.length, 2); // over the cap: held back

  t += HOUR;
  await alerts.tick();
  assert.equal(mails.length, 3);
  assert.match(mails[2]!.subject, /5 events need review/);
  assert.match(mails[2]!.text, /event 7/);
  assert.doesNotMatch(mails[2]!.text, /event 4\n/);
  assert.match(mails[2]!.text, /and 2 earlier ones in the server log/);
});

test("one source that uses up its emails doesn't silence the others", async () => {
  const mails: Mail[] = [];
  const [noisy, relay]: AlertStatus[] = [{ seq: 0, recent: [] }, { seq: 0, recent: [] }];
  const alerts = createLogAlerts({ sources: { noisy: () => noisy!, relay: () => relay! }, notify: (subject, text) => void mails.push({ subject, text }), since: 0, now: () => 0 });
  for (let i = 1; i <= 10; i++) {
    noisy!.recent.push({ seq: i, at: 0, line: `domain ${i}` });
    await alerts.tick();
  }
  assert.equal(mails.length, 6);
  relay!.recent.push({ seq: 1, at: 0, line: "send outcome unknown" });
  await alerts.tick();
  assert.equal(mails.length, 7);
  assert.match(mails[6]!.text, /send outcome unknown/);
});

test("the health source reads only well-formed alerts", async () => {
  const body = { ok: true, alerts: { seq: 2, recent: [{ seq: 1, at: 1, line: "a" }, { seq: "x", at: 1, line: "b" }, null] } };
  const ok = healthAlertSource("http://127.0.0.1:1/health", (async () => Response.json(body)) as typeof fetch);
  assert.deepEqual(await ok(), { seq: 2, recent: [{ seq: 1, at: 1, line: "a" }] });
  const old = healthAlertSource("http://127.0.0.1:1/health", (async () => Response.json({ ok: true })) as typeof fetch);
  assert.deepEqual(await old(), { seq: 0, recent: [] }); // a service that doesn't report alerts yet
  const down = healthAlertSource("http://127.0.0.1:1/health", (async () => new Response("", { status: 503 })) as typeof fetch);
  await assert.rejects(() => Promise.resolve(down()), /HTTP 503/);
});

test("an overdue job alerts once, reminds daily and reports when it works again", () => {
  let t = 0;
  let last: number | null = null;
  const mails: Mail[] = [];
  const stale = createStaleAlert({
    label: "off-machine backup", lastAt: () => last, maxAgeMs: 37 * HOUR, detail: () => "R2 403", startedAt: 0,
    notify: (subject, text) => void mails.push({ subject, text }), now: () => t,
  });
  t = 36 * HOUR;
  stale.tick();
  assert.equal(mails.length, 0);
  t = 38 * HOUR;
  stale.tick();
  stale.tick();
  assert.equal(mails.length, 1);
  assert.match(mails[0]!.subject, /off-machine backup is overdue/);
  assert.match(mails[0]!.text, /hasn't happened since the service started/);
  assert.match(mails[0]!.text, /Last error: R2 403/);
  t = 63 * HOUR;
  stale.tick();
  assert.equal(mails.length, 2); // daily reminder
  last = 64 * HOUR;
  t = 65 * HOUR;
  stale.tick();
  assert.equal(mails.length, 3);
  assert.match(mails[2]!.subject, /works again/);
  stale.tick();
  assert.equal(mails.length, 3);
});

test("the relay's own lines about lost gas and an empty wallet are urgent mails", async () => {
  const lines: string[] = [];
  const losses = createLossBudget({ maxWei: 1_000n, now: () => 1, log: (m) => lines.push(alertText(m)!) });
  losses.add("contracts", 400n);
  assert.equal(lines.length, 1);
  const mails: { subject: string; urgent?: boolean }[] = [];
  const src: AlertStatus = { seq: 0, recent: [] };
  const alerts = createLogAlerts({ sources: { relay: () => src }, notify: (subject, _text, o) => void mails.push({ subject, urgent: o?.urgent }), since: 0, now: () => 5 });
  src.recent.push({ seq: 1, at: 1, line: lines[0]! });
  await alerts.tick();
  src.recent.push({ seq: 2, at: 2, line: "URGENT the relay wallet 0x00000000000000000000000000000000000000Aa is nearly empty: no grants" });
  await alerts.tick();
  assert.deepEqual(mails, [
    { subject: "Saldırı olabilir: aktarım servisinin günlük gas kaybı sınırı doldu (relay)", urgent: true },
    { subject: "Aktarım servisinin cüzdanı boşalıyor: yeni izin ve bakiye yükleme durdu (relay)", urgent: true },
  ]);
});
