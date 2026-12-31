import { test } from "node:test";
import assert from "node:assert/strict";
import { createCpuAlerts, readCpu, sharedCores, type CpuReading } from "../src/cpu-alerts.ts";

/** A machine whose load we set; the alerts look at it once a minute. */
function machine(cores = 1) {
  const cpu: CpuReading = { boot: "a", uptime: 20, busy: 6 };
  let kept: string | undefined, t = Date.parse("2027-01-15T10:00:00Z");
  const mails: { s: string; text: string; urgent: boolean }[] = [];
  const make = () => createCpuAlerts({
    cores, read: () => ({ ...cpu }), now: () => t, store: { get: () => kept, set: (v) => void (kept = v) },
    notify: (s, text, o) => mails.push({ s, text, urgent: !!o?.urgent }),
  });
  let a = make();
  a.tick();
  return {
    cpu, mails,
    /** `load`: part of one core in use */
    minutes(n: number, load: number) {
      for (let i = 0; i < n; i++) (t += 60_000), (cpu.uptime += 60), (cpu.busy += 60 * load), a.tick();
    },
    restartService: () => void (a = make()),
    deploy: () => void Object.assign(cpu, { boot: `${cpu.boot}+`, uptime: 20, busy: 6 }),
    balance: () => a.status()!.balance,
    corrupt: () => void (kept = "{"),
  };
}
const HALF = "Makinenin gücü yarıya indi / the machine's processor time is down to half";
const EMPTY = "Makinenin gücü bitti / the machine's processor time is used up";

test("the count follows Fly's own figure (both read on the live machine, 2026-12-31)", () => {
  const cpu = { boot: "x", uptime: 1013.84, busy: 12.98 + 4.61 + 0.18 };
  const a = createCpuAlerts({ cores: 1, read: () => cpu, notify: () => assert.fail("an email"), store: { get: () => undefined, set() {} } });
  a.tick();
  assert.ok(Math.abs(a.status()!.balance - 93.81) < 2, `${a.status()!.balance}`); // since the start of the machine
  const before = a.status()!.balance;
  Object.assign(cpu, { uptime: 1316.42, busy: 14.38 + 5.39 + 0.22 });
  a.tick();
  assert.ok(Math.abs(a.status()!.balance - before - 16.53) < 0.5); // over five minutes
});

test("a deploy and the hours after it send nothing", () => {
  const m = machine();
  m.minutes(60 * 24, 0.0075);
  assert.equal(m.balance(), 500);
  m.deploy();
  m.minutes(1, 0.0075);
  assert.ok(m.balance() < 60);
  m.minutes(60 * 5, 0.0075);
  assert.equal(m.balance(), 500);
  assert.deepEqual(m.mails, []);
});

test("falling to half: one urgent email with how long it will last, one when it's used up, daily while it lasts, one when it has rested", () => {
  const m = machine();
  m.minutes(300, 0.0075);
  m.minutes(20, 0.2);
  assert.equal(m.mails.length, 0);
  m.minutes(12, 0.2);
  assert.deepEqual(m.mails.map((x) => [x.s, x.urgent]), [[HALF, true]]);
  assert.match(m.mails[0]!.text, /gücünden %49 kaldı\. Bu hızla yaklaşık 30 dakika sonra biter/);
  assert.match(m.mails.shift()!.text, /49% of the saved-up processor time is left\. At this pace it lasts about 30 more minutes/);
  m.minutes(60, 0.2);
  assert.equal(m.balance(), 0);
  assert.deepEqual(m.mails.splice(0).map((x) => [x.s, x.urgent]), [[EMPTY, true]]);
  m.minutes(22 * 60, 0.0625);
  assert.equal(m.mails.length, 0);
  m.minutes(3 * 60, 0.0625);
  assert.deepEqual(m.mails.splice(0).map((x) => x.s), [EMPTY]);
  m.minutes(200, 0.0075);
  assert.deepEqual(m.mails.map((x) => [x.s, x.urgent]), [["Allotr: the machine has rested", false]]);
});

test("going up and down around half sends one email", () => {
  const m = machine();
  m.minutes(300, 0.0075);
  m.minutes(32, 0.2);
  for (let i = 0; i < 6; i++) m.minutes(10, 0), m.minutes(4, 0.2);
  assert.ok(m.balance() > 240 && m.balance() < 280);
  assert.deepEqual(m.mails.map((x) => x.s), [HALF]);
});

test("a load that starts right after a deploy: told when it's used up, or when it never gets back to half", () => {
  const busy = machine();
  busy.minutes(9, 0.5);
  assert.equal(busy.mails.length, 0);
  busy.minutes(2, 0.5);
  assert.deepEqual(busy.mails.map((x) => x.s), [EMPTY]);
  const steady = machine();
  steady.minutes(230, 0.06);
  assert.equal(steady.mails.length, 0);
  steady.minutes(20, 0.06);
  assert.deepEqual(steady.mails.map((x) => x.s), [HALF]);
  assert.doesNotMatch(steady.mails[0]!.text, /Bu hızla|At this pace/); // it isn't falling
});

test("a restart of the service keeps the count and doesn't repeat the email", () => {
  const m = machine();
  m.minutes(300, 0.0075);
  m.minutes(35, 0.2);
  assert.equal(m.mails.splice(0).length, 1);
  const before = m.balance();
  m.restartService();
  m.minutes(1, 0.0625);
  assert.ok(Math.abs(m.balance() - before) < 0.01);
  m.corrupt();
  m.restartService(); // an unreadable note is like none
  m.minutes(1, 0.0075);
  assert.ok(m.balance() > 0);
});

test("two shared cores have twice as much", () => {
  const m = machine(2);
  m.minutes(400, 0.01);
  assert.equal(m.balance(), 1000);
});

test("only shared machines are watched, and an unreadable /proc/stat is only logged", () => {
  assert.deepEqual(["shared-cpu-1x", "shared-cpu-8x", "performance-1x", "", undefined].map(sharedCores), [1, 8, undefined, undefined, undefined]);
  const files: Record<string, string> = {
    "/proc/stat": "cpu  1438 0 539 129424 291 0 22 33 0 0\ncpu0 1438 0 539 129424 291 0 22 33 0 0\nintr 5\n",
    "/proc/uptime": "1316.42 1294.24\n", "/proc/sys/kernel/random/boot_id": "b-1\n",
  };
  assert.deepEqual(readCpu((p) => files[p]!), { boot: "b-1", uptime: 1316.42, busy: 19.99 });
  const lines: string[] = [];
  createCpuAlerts({ cores: 1, read: () => readCpu(() => "?"), notify: () => assert.fail(), store: { get: () => undefined, set: () => assert.fail() }, log: (l) => lines.push(l) }).tick();
  assert.equal(lines.length, 1);
});

test("a count that can't be saved doesn't stop the service, and the email still goes out", () => {
  const cpu = { boot: "a", uptime: 20_000, busy: 100 }, mails: string[] = [], lines: string[] = [];
  const a = createCpuAlerts({ cores: 1, read: () => cpu, notify: (s) => mails.push(s), log: (l) => lines.push(l), store: { get: () => undefined, set: () => { throw new Error("database is locked"); } } });
  a.tick();
  Object.assign(cpu, { uptime: 20_060, busy: 360 });
  a.tick();
  assert.deepEqual([mails, lines.length], [[HALF], 2]);
});
