// Blocklist: strike points, time window, escalating time-limited bans, manual removal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Blocklist, describeBan, type BlockRecord } from "../src/index.ts";
import { JsonFileBlocklistStore } from "../src/node.ts";

const H = 3600;
const D = 24 * H;
const URL_ = "http://bad.example/api";
const strike = { reason: "settled without a receipt" };

function make(policy = {}) {
  let clock = 1_000_000;
  const bl = new Blocklist({ now: () => clock, policy });
  return { bl, advance: (s: number) => { clock += s; }, now: () => clock };
}

test("strikes below the threshold don't start a ban", async () => {
  const { bl } = make();
  const o = await bl.addStrike("host", "bad.example", strike);
  assert.equal(o.banned, false);
  assert.equal(o.activeStrikes, 1);
  assert.equal(await bl.check(URL_), undefined);
});

test("old strikes outside the window aren't counted (failures are forgotten)", async () => {
  const { bl, advance } = make();
  await bl.addStrike("host", "bad.example", strike);
  advance(8 * D); // the 7-day window has passed
  const o = await bl.addStrike("host", "bad.example", strike);
  assert.equal(o.activeStrikes, 1);
  assert.equal(o.banned, false);
});

test("escalating ban: 24 hours → 7 days → permanent; the threshold must refill after each ban", async () => {
  const { bl, advance, now } = make();
  const twice = async () => {
    await bl.addStrike("host", "bad.example", strike);
    return bl.addStrike("host", "bad.example", strike);
  };

  let o = await twice();
  assert.equal(o.bannedUntil, now() + D);
  assert.ok(await bl.check(URL_));
  advance(D + 1);
  assert.equal(await bl.check(URL_), undefined); // ban over

  // Strikes consumed by a ban aren't counted again: a single new strike isn't enough.
  assert.equal((await bl.addStrike("host", "bad.example", strike)).banned, false);
  o = await bl.addStrike("host", "bad.example", strike);
  assert.equal(o.bannedUntil, now() + 7 * D);
  advance(7 * D + 1);

  o = await twice();
  assert.equal(o.bannedUntil, -1); // permanent
  advance(365 * D);
  assert.ok(await bl.check(URL_));
  assert.equal(describeBan(o.bannedUntil), "permanent");
});

test("new strikes during a ban don't extend it but are recorded as evidence", async () => {
  const { bl, now } = make({ threshold: 1 });
  const first = await bl.addStrike("host", "bad.example", strike);
  const again = await bl.addStrike("host", "bad.example", strike);
  assert.equal(again.banned, false);
  assert.equal(again.bannedUntil, first.bannedUntil);
  assert.equal(again.record.strikes.length, 2);
  assert.equal(first.bannedUntil, now() + D);
});

test("payTo address matches case-insensitively", async () => {
  const { bl } = make({ threshold: 1 });
  await bl.addStrike("payTo", "0x152e00302964c464f09840c3558284343a17781d", strike);
  assert.ok(await bl.check("http://other.example/x", "0x152E00302964c464f09840c3558284343a17781D"));
  assert.equal(await bl.check("http://other.example/x", "0x0000000000000000000000000000000000000001"), undefined);
});

test("manual removal ends the ban and resets the strikes; the history stays as evidence", async () => {
  const { bl } = make({ threshold: 1 });
  await bl.addStrike("host", "bad.example", strike);
  assert.ok(await bl.check(URL_));
  assert.equal(await bl.remove("bad.example"), true);
  assert.equal(await bl.check(URL_), undefined);
  const [r] = await bl.entries();
  assert.equal(r.strikes.length, 1);
  assert.equal(r.activeStrikes, 0);
  assert.equal(await bl.remove("bad.example"), false); // already clean
});

test("JSON file store: the ban is remembered across restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "allotr-bl-"));
  try {
    const path = join(dir, "blocklist.json");
    const a = new Blocklist({ store: new JsonFileBlocklistStore(path), now: () => 100, policy: { threshold: 1 } });
    await a.addStrike("host", "bad.example", strike);
    const b = new Blocklist({ store: new JsonFileBlocklistStore(path), now: () => 200 });
    assert.ok(await b.check(URL_));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("soft (transport error) strikes count at half weight: one alone doesn't warn or ban", async () => {
  const { bl } = make();
  const soft = { reason: "transport_error", soft: true as const };
  let o = await bl.addStrike("host", "bad.example", soft);
  assert.equal(o.activeStrikes, 0);
  assert.equal(await bl.activeStrikes(URL_), 0);
  o = await bl.addStrike("host", "bad.example", soft);
  assert.equal(o.activeStrikes, 1);
  assert.equal(o.banned, false);
  o = await bl.addStrike("host", "bad.example", strike); // a real non-delivery on top → 2 → ban
  assert.equal(o.banned, true);
});

test("concurrent first calls share one load (no strike lost)", async () => {
  let loads = 0;
  let saved: BlockRecord[] = [];
  const store = {
    async load() {
      loads++;
      await new Promise((r) => setTimeout(r, 5));
      return [] as BlockRecord[];
    },
    async save(e: BlockRecord[]) {
      saved = structuredClone(e);
    },
  };
  const bl = new Blocklist({ store });
  await Promise.all([bl.addStrike("host", "a.example", { reason: "x" }), bl.check("https://b.example/")]);
  assert.equal(loads, 1);
  assert.equal(saved.length, 1);
  assert.equal((await bl.entries()).length, 1);
});

test("the same evidence (a check's nonce) counts once; a trailing dot or capitals name the same host", async () => {
  const { bl } = make();
  const ev = { reason: "settled without a receipt", evidence: { nonce: "0xAB", url: URL_, amount: "1" } };
  await bl.addStrike("host", "Bad.Example.", ev);
  const again = await bl.addStrike("host", "bad.example", { ...ev, evidence: { ...ev.evidence, nonce: "0xab" } });
  assert.equal(again.activeStrikes, 1);
  assert.equal(again.banned, false);
  assert.equal(again.record.strikes.length, 1);
  const other = await bl.addStrike("host", "bad.example", { ...ev, evidence: { ...ev.evidence, nonce: "0xcd" } });
  assert.equal(other.banned, true);
  assert.equal((await bl.check("https://bad.example./x"))?.value, "bad.example");
  assert.equal(await bl.remove("BAD.example."), true);
  assert.equal(await bl.check("https://bad.example/x"), undefined);
});
