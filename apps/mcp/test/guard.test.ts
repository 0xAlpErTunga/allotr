// The security engine (guard.ts, guard-store.ts, rescue.ts, with selflatch under it): what counts as proof, what it does then, and what it must not
// do because of somebody else's noise. The chain and the relay are fake; the database is a real one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GUARD_AREAS, changeGuard, guardReader, readGuard, type GuardArea } from "@allotrxyz/shared/guard";
import { noted, type MoneyLogs, type Out } from "selflatch";
import { USDC } from "@allotrxyz/shared";
import { AccountService } from "../src/accounts.ts";
import { LotCredit } from "../src/credit.ts";
import { Guard, type GuardOptions, type Held, type Rescued } from "../src/guard.ts";
import { LIMITS, limitsFromFile } from "../src/guard-limits.ts";
import { GuardStore } from "../src/guard-store.ts";
import { AesGcmVault } from "../src/keys.ts";
import { PER_TX, rescue, type RescueChain } from "../src/rescue.ts";
import { openMcpDatabase } from "../src/sqlite.ts";

const T0 = 1_800_000_000, HOUR = 3_600, DAY = 86_400;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const THIEF = addr(0xbad), TREASURY = addr(0xfee), SHOP = addr(0x500);
const ALL = [...GUARD_AREAS];

function world(o: { money?: boolean; chunk?: bigint; learned?: boolean; rescue?: () => Promise<Rescued>; over?: Partial<GuardOptions>; dir?: string; collectors?: { name: string; address: Address; to: Address[] }[] } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "guard-")), path = join(dir, "mcp.db"), file = join(dir, "guard.json");
  const clock = { t: T0 }, now = () => clock.t;
  const db = openMcpDatabase(path, { now });
  const accounts = new AccountService(db.accounts, new AesGcmVault("55".repeat(32)));
  const store = new GuardStore(new DatabaseSync(path), now);
  const chain = { head: 1_000n, outs: [] as Out[], sure: true as boolean | undefined | "missing", asked: [] as [bigint, bigint][], receipts: 0, down: false, fault: undefined as ((from: bigint, to: bigint, signedOnly?: boolean) => Error | undefined) | undefined, hide: 0n, fees: [] as Out[], feeSure: true, passedOn: undefined as NonNullable<GuardOptions["money"]>["passedOn"] | undefined, sync: async () => {}, confirm: undefined as ((tx: Hex) => Promise<boolean | undefined>) | undefined };
  const heads: [bigint, number][] = [];
  const logs: MoneyLogs = {
    time: async (block) => heads.find(([h]) => h >= block)?.[1] ?? clock.t,
    latest: async () => { if (chain.down) throw new Error("rpc down"); return chain.head; },
    out: async (wallets, from, to, signedOnly) => {
      const e = chain.fault?.(from, to, signedOnly);
      if (e) throw e;
      if (wallets.length) chain.asked.push([from, to]);
      return chain.outs.filter((x) => (!signedOnly || x.kind !== "transfer") && x.block >= from && x.block <= to && x.block < chain.head - chain.hide && wallets.some((w) => w.toLowerCase() === x.from.toLowerCase()));
    },
    of: async (tx) => {
      const all = chain.outs.filter((x) => x.tx === tx && x.block < chain.head - chain.hide);
      chain.receipts++;
      if (!all.length) throw new Error("not found");
      return all;
    },
    confirm: async (tx) => {
      const sure = chain.confirm ? await chain.confirm(tx) : chain.sure;
      return sure === true ? chain.outs.filter((x) => x.tx === tx) : sure === false ? [] : sure;
    },
  };
  const fees = {
    logs: {
      out: async (wallets: readonly Address[], from: bigint, to: bigint) => chain.fees.filter((x) => x.block >= from && x.block <= to && wallets.some((w) => w.toLowerCase() === x.from.toLowerCase())),
      of: async (tx: Hex) => chain.fees.filter((x) => x.tx === tx), confirm: async (tx: Hex) => (chain.feeSure ? chain.fees.filter((x) => x.tx === tx) : []),
    },
    to: async () => [TREASURY],
  };
  const mails: { subject: string; text: string; urgent: boolean }[] = [], held: [string, Held][] = [], stops: GuardArea[][] = [];
  const kv = db.storesFor("_global").kv;
  const make = () => new Guard({
    file, reader: guardReader(file, { everyMs: 0 }), kv, store, now, log: () => {},
    notify: (subject, text, m) => mails.push({ subject, text, urgent: !!m?.urgent }), onHold: (a, h) => held.push([a, h]), onStops: (s) => stops.push(Object.keys(s.stops) as GuardArea[]),
    ...(o.money === false ? {} : { money: { logs, collectors: async () => o.collectors ?? [], chunk: o.chunk ?? 100n, blockSeconds: 2, sync: () => chain.sync(), fees, passedOn: async (g) => (chain.passedOn ? chain.passedOn(g) : { here: true, sure: async () => true }) } }), ...(o.rescue ? { rescue: o.rescue } : {}), ...o.over,
  });
  const g = { guard: make() };
  /** An account whose agent somebody gave a grant. */
  let grants = 0;
  const user = (age = 0) => {
    clock.t -= age;
    const id = accounts.create({ email: `u${++grants}@example.com` }).id;
    clock.t += age;
    const agent = accounts.ensureOrchestrator(id) as Address, owner = addr(0x1000 + grants);
    accounts.linkWallet(id, owner);
    db.grants.upsert([{ id: grants, owner, agent, parent: 0, expiry: T0 + 90 * DAY, revoked: false }], grants);
    return { id, agent, owner, grant: grants };
  };
  let tx = 0;
  const leaves = (from: Address, over: { to?: Address; value?: bigint; nonce?: Hex; auth?: boolean } = {}) => {
    const at = { tx: hash(++tx), block: chain.head + 1n, from };
    chain.outs.push({ ...at, kind: "transfer", to: over.to ?? THIEF, value: over.value ?? 5_000n });
    if (over.auth !== false) chain.outs.push({ ...at, kind: "auth", nonce: over.nonce ?? hash(0xffff + tx) });
    return at.tx;
  };
  /** Two minutes later, with new blocks. */
  const step = async (s = 120, blocks = 50n) => {
    clock.t += s;
    chain.head += blocks;
    heads.push([chain.head, clock.t]);
    await g.guard.tick();
  };
  const w = {
    dir, file, logs, kv, db, accounts, store, chain, clock, mails, held, stops, user, leaves, step, stopped: () => Object.keys(readGuard(file).stops),
    get guard() { return g.guard; },
    restart: () => void (g.guard = make()),
    /** Past the first hours, when nothing counts as proof yet. */
    learn: async () => { await g.guard.tick(); for (let s = -600; s < LIMITS.wait.quiet; s += 150) await step(150, 75n); mails.length = 0; },
  };
  return w;
}

// ── What this service signs is written down ─────────────────────────────

test("every USDC authorization is written down before it is signed; if that fails, nothing is signed", async () => {
  const w = world(), s = privateKeyToAccount(generatePrivateKey()), order: string[] = [];
  const spy = { ...s, signTypedData: async (td: never, ...rest: unknown[]) => (order.push(`sign ${JSON.stringify(rest)}`), s.signTypedData(td)) };
  const n = noted(spy as never, USDC.address, { signed: (a, nonce) => (order.push("note"), w.store.signed(a, nonce)) });
  assert.equal(n.address, s.address);
  const td = (over: { token?: string; nonce?: unknown } = {}) => ({
    domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: (over.token ?? USDC.address.toLowerCase()) as Address },
    types: { T: [{ name: "nonce", type: "bytes32" }] }, primaryType: "T", message: { nonce: over.nonce ?? hash(7) },
  }) as never;
  await (n.signTypedData as (...a: unknown[]) => Promise<Hex>)(td(), { grantId: "4" });
  assert.deepEqual(order, ["note", 'sign [{"grantId":"4"}]']); // and what a caller adds reaches the signer
  assert.ok(w.store.knows(s.address.toUpperCase().replace("0X", "0x"), hash(7).toUpperCase().replace("0X", "0x")));
  assert.equal(w.store.knows(addr(1), hash(7)), false);
  await n.signTypedData(td({ token: addr(9), nonce: hash(8) }));
  assert.equal(w.store.knows(s.address, hash(8)), false); // another contract's nonces aren't money

  const full = noted(s, USDC.address, { signed: () => { throw new Error("database or disk is full"); } });
  await assert.rejects(async () => full.signTypedData(td()), /disk is full/);
});

test("what was signed stays in the list for as long as the chain from then on hasn't been read", async () => {
  const w = world(), u = w.user();
  await w.learn();
  const nonce = hash(0x77);
  w.store.signed(u.agent, nonce);
  w.leaves(u.agent, { nonce, to: SHOP });
  w.chain.fault = () => new Error("the search is broken");
  for (let d = 0; d < 20; d++) await w.step(DAY, 43_200n); // the head can still be read
  assert.equal(w.mails.length, 20); // said again every day
  w.chain.fault = undefined;
  w.chain.head += 1n;
  for (let i = 0; i < 400; i++) await w.step(120, 60n);
  assert.deepEqual(w.stopped(), []);
  w.clock.t += 15 * DAY;
  await w.step();
  assert.equal(w.store.knows(u.agent, nonce), false);
});

test("the list is kept two weeks", () => {
  const w = world();
  w.store.signed(addr(1), hash(1));
  w.clock.t += 13 * DAY;
  w.store.prune();
  assert.ok(w.store.knows(addr(1), hash(1)));
  w.clock.t += 2 * DAY;
  w.store.prune();
  assert.equal(w.store.knows(addr(1), hash(1)), false);
});

// ── What on the chain can't be ours ─────────────────────────────────────

const t = (o: Partial<Extract<Out, { kind: "transfer" }>> = {}): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "transfer", to: SHOP, value: 5n, ...o });
const a = (nonce: Hex, o: Partial<Out> = {}): Out => ({ tx: hash(1), block: 1n, from: addr(1), kind: "auth", nonce, ...o }) as Out;

// ── The lock ────────────────────────────────────────────────────────────

test("ordinary business stops nothing: our payments, top-ups, unknown wallets, transfers of nothing", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.store.signed(u.agent, hash(1));
  w.leaves(u.agent, { to: SHOP, nonce: hash(1) });
  w.leaves(u.agent, { to: SHOP, value: 0n, auth: false });
  w.leaves(addr(0x777)); // nobody's we know
  await w.step();
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 0]);
});

test("the first proof locks everything for everybody, says so, and runs the rescue once", async () => {
  let runs = 0;
  const w = world({ rescue: async () => (runs++, { revoked: 2, open: 0, wallets: 1, sent: 1_500_000n, stayed: 0n, seconds: 4 }) }), u = w.user(), other = w.user();
  await w.learn();
  const tx = w.leaves(u.agent, { value: 250_000n });
  await w.step();
  assert.deepEqual(w.stopped().sort(), ALL.sort());
  assert.equal(runs, 1);
  assert.deepEqual(w.mails.map((m) => m.urgent), [true, true]);
  assert.match(w.mails[0]!.subject, /çalınmış/);
  assert.ok(w.mails[0]!.text.includes(tx) && w.mails[0]!.text.includes("0.25 USDC") && w.mails[0]!.text.includes(u.id));
  assert.match(w.mails[1]!.text, /1\.5 USDC/);
  assert.ok(w.guard.stopped(other.id)); // not only the account it happened to
  // The thief goes on: no second lock, no second rescue, no flood of emails
  w.leaves(other.agent);
  await w.step();
  assert.deepEqual([runs, w.mails.length], [1, 2]);
  assert.deepEqual(w.stops[0]!.sort(), ALL.sort());
});

test("it stays locked over a restart and never opens by itself; after an admin has opened, the old proof doesn't count again but a new one does", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  w.restart();
  for (let i = 0; i < 5; i++) await w.step(6 * HOUR);
  assert.equal(w.stopped().length, 5);
  w.guard.open(["selling"], "admin x"); // a part, and the rest stays
  assert.equal(w.stopped().length, 4);
  w.guard.open(ALL, "admin x", "keys changed");
  assert.equal(w.guard.stopped(u.id), undefined);
  await w.step(); // the same blocks once more
  assert.deepEqual(w.stopped(), []);
  await w.learn(); // the long pauses above count as a fresh start
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("right after a start, and after a longer time without the engine, nothing is proof: it is only reported", async () => {
  const w = world(), u = w.user();
  await w.guard.tick();
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length, w.mails[0]!.urgent], [[], 1, true]);
  await w.learn();
  // A copy from yesterday was put back: what was signed since then isn't in it
  w.clock.t += 4 * LIMITS.wait.gap;
  w.restart();
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 1]);
  await w.step();
  assert.equal(w.mails.length, 1); // once per transaction
  // A quick restart for a release isn't such a pause
  await w.learn();
  w.clock.t += 60;
  w.restart();
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("one node alone isn't believed; when the other can't be asked it waits a few minutes, not for ever", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.chain.sure = false;
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 1]);
  assert.match(w.mails[0]!.text, /ikinci düğüm/);
  w.chain.sure = undefined;
  w.leaves(u.agent);
  await w.step();
  await w.step(LIMITS.wait.ask - 1);
  assert.deepEqual(w.stopped(), []);
  await w.step(1);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("a grant an agent of ours passed on is proof as well: only its key can do that", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.db.grants.upsert([{ id: 90, owner: u.owner, agent: THIEF, parent: u.grant, expiry: T0 + DAY, revoked: false }], 90);
  await w.step();
  assert.equal(w.stopped().length, 5);
  w.guard.open(ALL, "admin x");
  await w.step();
  await w.step();
  assert.deepEqual(w.stopped(), []); // it is still there, and dealt with
});

test("a stolen key that empties the owners' wallets through the fee of a top-up, past the agent's own wallet, is proof; our own fees aren't", async () => {
  const till = addr(0x711), w = world({ collectors: [{ name: "till", address: till, to: [TREASURY] }] }), u = w.user();
  const fee = (from: Address, to: Address, value = 4_999_999n) => void w.chain.fees.push({ tx: hash(900 + w.chain.fees.length), block: w.chain.head + 1n, from, kind: "transfer", to, value });
  await w.learn();
  fee(u.agent, TREASURY);
  fee(addr(0x999), THIEF); // somebody else's agent
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 0]);
  w.chain.feeSure = false; // the other node sees no such fee
  fee(u.agent, THIEF);
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 1]);
  w.chain.feeSure = true;
  fee(u.agent, THIEF);
  await w.step();
  assert.equal(w.stopped().length, ALL.length);
  assert.match(w.mails[1]!.text, /4\.999999 USDC went from a user's wallet to 0x0+bad as the fee of a top-up/);
  w.guard.open(ALL, "admin x");
  await w.step();
  assert.deepEqual(w.stopped(), []); // dealt with
  fee(till, THIEF, 1n); // the sellers' and subscribers' grants
  await w.guard.feeHint(w.chain.fees.at(-1)!); // announced: not in two minutes but now
  assert.equal(w.stopped().length, ALL.length);
});

test("one node that leaves something out, or an index from a block that was replaced, locks nothing", async () => {
  const w = world(), u = w.user();
  await w.learn();
  // Our own payment; the first node's answer lacks the authorization it was made with, the second node has the whole
  const nonce = hash(0x5555), tx = w.leaves(u.agent, { nonce, to: SHOP }), whole = w.chain.outs.filter((x) => x.tx === tx);
  w.store.signed(u.agent, nonce);
  w.chain.outs = w.chain.outs.filter((x) => x.kind !== "auth");
  w.chain.confirm = async () => { w.chain.outs = [...whole]; return true; };
  await w.step();
  assert.deepEqual(w.stopped(), []);
  // A grant the index has, but the chain doesn't have like that
  let here = false, sure: boolean | undefined = undefined;
  w.chain.passedOn = async () => ({ here, sure: async () => sure });
  w.db.grants.upsert([{ id: 90, owner: u.owner, agent: THIEF, parent: u.grant, expiry: T0 + DAY, revoked: false }], 90);
  await w.step();
  assert.deepEqual(w.stopped(), []);
  here = true;
  await w.step(30); // and the second node can't be asked: some minutes, not for ever
  await w.step();
  assert.deepEqual(w.stopped(), []);
  await w.step(LIMITS.wait.ask);
  assert.equal(w.stopped().length, ALL.length);
});

test("our fee collectors: money may go to the treasury and the swap pool, anywhere else is proof", async () => {
  const collector = addr(0xfee), treasury = addr(0x7ea);
  const w = world({ collectors: [{ name: "fee collector", address: collector, to: [treasury] }] });
  await w.learn();
  w.leaves(collector, { to: treasury, auth: false });
  await w.step();
  assert.deepEqual(w.stopped(), []);
  w.leaves(collector, { to: THIEF, auth: false });
  await w.step();
  assert.equal(w.stopped().length, 5);
  assert.match(w.mails[0]!.text, /fee collector/);
});

test("nothing between two looks is left out: after a pause the blocks are read in pieces, and a failed look starts where it stopped", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.chain.asked.length = 0;
  const from = BigInt(w.db.storesFor("_global").kv.get("guard", "block")!);
  await w.step(120, 250n);
  assert.ok(w.chain.asked.every(([a, b]) => b - a < 100n));
  const fresh = w.chain.asked.slice(0, 3);
  assert.deepEqual([fresh[0]![0], fresh.at(-1)![1]], [from + 1n, w.chain.head - 10n]);
  fresh.slice(1).forEach(([a], i) => assert.equal(a, fresh[i]![1] + 1n));
  assert.ok(w.chain.asked[3]![0] < from && w.chain.asked.at(-1)![1] === from); // and once more what was looked at last
  w.chain.down = true;
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual(w.stopped(), []);
  w.chain.down = false;
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("a rescue that didn't get through goes on every two minutes, also after a restart, says so twice, and calls an admin after ten", async () => {
  let open = 3, runs = 0;
  const w = world({ rescue: async () => { runs++; if (runs === 2) throw new Error("relay down"); return { revoked: 1, open: open < 0 ? 0 : open, wallets: 0, sent: 0n, stayed: 0n, seconds: 1 }; } }), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.mails.length, 2);
  assert.match(w.mails[1]!.subject, /elle iptal et/);
  assert.match(w.mails[1]!.text, /3 izin hâlâ açık/);
  assert.match(w.mails[1]!.text, /grants:revoke-all/);
  await w.step();
  w.restart();
  await w.step();
  assert.deepEqual([runs, w.mails.length], [3, 2]);
  open = -1;
  await w.step();
  assert.deepEqual([runs, w.mails.length], [4, 3]);
  assert.match(w.mails[2]!.subject, /iptal edildi/);
  await w.step();
  assert.equal(runs, 4);

  let tries = 0;
  const x = world({ rescue: async () => { tries++; throw new Error("relay down"); } }), y = x.user();
  await x.learn();
  x.leaves(y.agent);
  for (let i = 0; i < 15; i++) await x.step();
  assert.equal(x.mails.length, 3); // and from then on it goes on quietly, every ten minutes
  assert.ok(tries > 10 && tries < 13);
});

test("without a rescue the email names the command to run by hand", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0]!.text, /grants:revoke-all/);
});

// ── By hand ─────────────────────────────────────────────────────────────

test("an admin's stop and opening are mailed, keep the first reason, and touch only the areas named", () => {
  const w = world();
  w.guard.stop(["purchases"], "admin x", "first");
  w.guard.stop(["purchases", "selling"], "admin y", "second");
  const s = readGuard(w.file).stops;
  assert.deepEqual([s.purchases!.why, s.selling!.why, Object.keys(s).length], ["first", "second", 2]);
  assert.equal(w.mails.length, 2);
  assert.ok(w.mails.every((m) => m.urgent));
  w.guard.open(["purchases"], "admin x");
  assert.deepEqual(w.stopped(), ["selling"]);
  w.guard.open(["purchases"], "admin x"); // nothing to open: nothing to say
  assert.equal(w.mails.length, 3);
});

test("a closed account can't pay, its owner is told once, everybody else goes on; only a release opens it", () => {
  const w = world(), u = w.user(), other = w.user();
  assert.equal(w.guard.hold(u.id, "admin x", "bought knowingly", true), true);
  assert.equal(w.guard.hold(u.id, "admin y", "again", true), false);
  assert.match(w.guard.stopped(u.id)!, /closed this account/);
  assert.equal(w.guard.stopped(other.id), undefined);
  assert.deepEqual(w.held.map(([id, h]) => [id, h.closed]), [[u.id, true]]);
  w.restart();
  assert.ok(w.guard.held(u.id));
  assert.equal(w.guard.release(u.id, "admin x"), true);
  assert.equal(w.guard.stopped(u.id), undefined);
  assert.equal(w.guard.release(u.id, "admin x"), false);
});

// ── What only sends an email ────────────────────────────────────────────

test("noise closes nothing: crowds, signup waves, falling gas, a strange door and new package versions send one email each", async () => {
  const gas = { relay: { address: addr(5), balance: "0.010" as string | null } };
  let page = "me", versions = ["0.1.0"];
  const w = world({ money: false, over: {
    gas: async () => structuredClone(gas), door: { urls: ["https://app.example"], instance: "me", fetch: (async () => new Response(page)) as typeof fetch },
    npm: { packages: ["@x/y"], fetch: (async () => Response.json({ versions: Object.fromEntries(versions.map((v) => [v, {}])) })) as unknown as typeof fetch },
  } });
  const many = LIMITS.crowd.accounts, old = Array.from({ length: many + 1 }, () => w.user(30 * DAY));
  const pay = (account: string, payTo: string, at: number) => w.db.storesFor(account).history.add({ kind: "payment", at, amount: 1_000n, url: "https://new.example/x", payTo, source: "spend:1", tx: hash(at + Math.floor(Math.random() * 1e6)) } as never);
  for (const u of old) pay(u.id, SHOP, T0 - LIMITS.crowd.aged - DAY);
  await w.step(HOUR);
  await w.step(300);
  assert.deepEqual(w.mails.map((m) => m.subject), []);

  for (const u of old.slice(0, many - 1)) pay(u.id, addr(0xc0de), w.clock.t);
  await w.step(300);
  assert.equal(w.mails.length, 0);
  pay(old[many]!.id, addr(0xc0de), w.clock.t);
  await w.step(300);
  assert.equal(w.mails.length, 1);
  assert.ok(w.mails[0]!.text.includes(addr(0xc0de)));

  page = "somebody else";
  for (let i = 0; i < 8; i++) await w.step(600);
  assert.equal(w.mails.length, 2);
  page = "me";
  versions = ["0.1.0", "0.1.1"];
  for (let i = 0; i < 8; i++) await w.step(600);
  assert.equal(w.mails.filter((m) => m.subject.includes("0.1.1")).length, 1);

  const before = w.mails.length;
  for (const b of ["0.008", "0.005", "0.003", "0.001"]) ((gas.relay.balance = b), await w.step(300));
  assert.equal(w.mails.length, before + 1);
  assert.match(w.mails.at(-1)!.subject, /relay/);

  for (let i = 0; i <= LIMITS.signups.anHour; i++) w.user();
  await w.step(600);
  await w.step(600);
  assert.equal(w.mails.filter((m) => /yeni hesap/.test(m.subject)).length, 1);
  assert.deepEqual(w.stopped(), []);
});

test("fresh accounts make no crowd: anybody can open those", async () => {
  const w = world({ money: false });
  for (let i = 0; i < 2 * LIMITS.crowd.accounts; i++) w.db.storesFor(w.user().id).history.add({ kind: "payment", at: T0, amount: 1_000n, url: "https://new.example/x", payTo: SHOP, source: "spend:1", tx: hash(i + 1) } as never);
  await w.step(300);
  assert.equal(w.mails.length, 0);
});

test("a rule that can't look for some time is reported once, and again when it works", async () => {
  const w = world();
  await w.learn();
  w.chain.down = true;
  for (let s = 0; s < LIMITS.wait.late + 1_200; s += 300) await w.step(300);
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0]!.subject, /bakamıyor/);
  w.chain.down = false;
  await w.step(300);
  assert.match(w.guard.events()[0]!.text, /works again/);
});

// ── The rescue ──────────────────────────────────────────────────────────

function saved(n: number, o: { fail?: (calls: { kind: string }[], turn: number) => number | undefined; lie?: boolean } = {}) {
  const w = world(), users = Array.from({ length: n }, () => w.user()), logs: string[] = [];
  const usdc = new Map<string, bigint>(), gone = new Set<number>(), used = new Set<string>(), sent: Record<string, string>[][] = [];
  users.forEach((u, i) => {
    usdc.set(u.agent.toLowerCase(), BigInt(1 + i) * 1_000_000n);
    new LotCredit(w.db.storesFor(u.id).kv).addLot(`spend:${u.grant}`, u.owner, BigInt(1 + i) * 1_000_000n);
  });
  const chain: RescueChain = {
    balances: async (all) => all.map((x) => usdc.get(x.toLowerCase()) ?? 0n), drawable: async (all) => all.map(() => 0n), wait: async () => {},
    revoked: async (all) => all.map((g) => gone.has(Number(g))), used: async (all) => all.map((x) => used.has(x.nonce)),
  };
  let turn = 0;
  const post = (async (url: string, init: RequestInit) => {
    assert.equal(url, "http://relay/internal/rescue");
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer key");
    const { calls } = JSON.parse(init.body as string) as { calls: Record<string, string>[] };
    const status = o.fail?.(calls as never, turn++);
    if (status) return Response.json({}, { status });
    sent.push(calls);
    if (!o.lie) for (const c of calls) {
      if (c.kind === "revoke") gone.add(Number(c.grantId));
      else ((used.add(c.nonce!)), usdc.set(c.from!.toLowerCase(), usdc.get(c.from!.toLowerCase())! - BigInt(c.value!)));
    }
    return Response.json({ txHash: hash(sent.length) });
  }) as typeof fetch;
  const run = (over: Partial<Parameters<typeof rescue>[0]> = {}) => rescue({
    store: w.store, signer: (id) => noted(w.accounts.orchestratorSigner(id), USDC.address, w.store), storesFor: (id) => w.db.storesFor(id), chain, relay: { url: "http://relay/", key: "key", fetch: post },
    kept: w.kv, revokedNow: (ids) => ids.forEach((id) => w.db.grants.setRevoked(id, true)), now: () => w.clock.t, log: (l) => logs.push(l), ...over,
  });
  return { ...w, users, usdc, gone, used, sent, logs, run, chain };
}

test("rescue: every grant is revoked and all money goes to the owner it came from, those with most to lose first", async () => {
  const s = saved(60), r = await s.run();
  assert.deepEqual([r.revoked, r.open, r.wallets, r.stayed], [60, 0, 60, 0n]);
  assert.equal(r.sent, BigInt((60 * 61) / 2) * 1_000_000n);
  assert.ok([...s.usdc.values()].every((v) => v === 0n));
  assert.ok(s.sent.every((c) => c.length <= PER_TX));
  const first = s.sent[0]!;
  assert.deepEqual([first[0]!.kind, first[1]!.kind], ["revoke", "refund"]); // together, the revoke before the money
  assert.equal(first[1]!.from!.toLowerCase(), s.users[59]!.agent.toLowerCase());
  for (const c of s.sent.flat()) if (c.kind === "refund") {
    const u = s.users.find((x) => x.agent.toLowerCase() === c.from!.toLowerCase())!;
    assert.equal(c.to!.toLowerCase(), u.owner.toLowerCase());
    assert.ok(s.store.knows(c.from!, c.nonce!)); // the engine knows them as ours
    assert.ok(!("account" in c) && !("grant" in c)); // ids of accounts stay here
  }
  const u = s.users[0]!, stores = s.db.storesFor(u.id);
  assert.equal(new LotCredit(stores.kv).get(), 0n);
  assert.equal(stores.history.list({ kind: "refund" })[0]!.amount, 1_000_000n);
  assert.deepEqual(s.store.openGrants(u.agent), []);
  const again = await s.run();
  assert.deepEqual([again.revoked, again.open, again.sent], [0, 0, 0n]);
});

test("rescue: each lot goes back to its own giver, never more than is there, and money from nobody's grant stays", async () => {
  const s = saved(1), u = s.users[0]!, kv = s.db.storesFor(u.id).kv;
  s.db.grants.upsert([{ id: 70, owner: addr(0x70), agent: u.agent, parent: 0, expiry: T0 + DAY, revoked: false }], 70);
  new LotCredit(kv).addLot("spend:70", addr(0x70), 3_000_000n);
  s.usdc.set(u.agent.toLowerCase(), 2_500_000n); // the thief was there before
  const r = await s.run();
  assert.deepEqual([r.revoked, r.sent], [2, 2_500_000n]);
  assert.deepEqual(s.sent[0]!.filter((c) => c.kind === "refund").map((c) => [c.to!.toLowerCase(), c.value]), [[addr(0x70), "2500000"]]); // the oldest money is what was spent
  assert.deepEqual(new LotCredit(kv).lots().map((l) => [l.grant, l.amount]), [[`spend:${u.grant}`, 1_000_000n], ["spend:70", 500_000n]]);

  const x = saved(1);
  x.usdc.set(x.users[0]!.agent.toLowerCase(), 9_000_000n);
  assert.equal((await x.run()).sent, 1_000_000n);
});

test("rescue: the relay's answer isn't believed, only the chain", async () => {
  const s = saved(3, { lie: true }), r = await s.run();
  assert.deepEqual([r.revoked, r.open, r.sent, r.stayed], [0, 3, 0n, 6_000_000n]);
  assert.equal(new LotCredit(s.db.storesFor(s.users[0]!.id).kv).get(), 1_000_000n);
  assert.equal(s.store.openGrants(s.users[0]!.agent).length, 1);
});

test("rescue: what the relay can't send as one goes in smaller parts; a relay that is down isn't asked over and over", async () => {
  const dear = saved(30, { fail: (c) => (c.length > 13 ? 502 : undefined) }), r = await dear.run();
  assert.deepEqual([r.revoked, r.open, r.wallets], [30, 0, 30]);
  assert.ok(dear.sent.every((c) => c.length <= 13));
  let asked = 0;
  const down = saved(30, { fail: () => (asked++, 500) }), d = await down.run();
  assert.deepEqual([d.revoked, d.open, asked], [0, 30, 2]);
});

test("rescue: one account whose key can't be read doesn't hold up the others", async () => {
  const s = saved(4), broken = s.users[2]!.id;
  const r = await s.run({ signer: (id) => { if (id === broken) throw new Error("wrong key"); return s.accounts.orchestratorSigner(id); } });
  assert.deepEqual([r.revoked, r.open], [3, 1]);
  assert.ok(s.logs.some((l) => l.includes("!!! URGENT") && l.includes(broken)));
});

test("rescue: signatures of many accounts are asked for at once, and a refused one costs nobody the others", async () => {
  const s = saved(60), waiting: (() => void)[] = [], sizes: number[] = [];
  const bad = s.users[10]!;
  // Like a signer in another process: everything asked for in one turn goes out together
  const flush = () => { sizes.push(waiting.length); for (const go of waiting.splice(0)) go(); };
  const r = await s.run({ signer: (id) => {
    const inner = noted(s.accounts.orchestratorSigner(id), USDC.address, s.store);
    return { ...inner, signTypedData: (async (td: { primaryType: string }) => {
      await new Promise<void>((go) => { if (!waiting.length) setTimeout(flush, 5); waiting.push(go); });
      if (id === bad.id && td.primaryType === "TransferWithAuthorization") throw new Error("not this one");
      return inner.signTypedData(td as never);
    }) as never };
  } });
  assert.deepEqual(sizes, [100, 20]);
  assert.deepEqual([r.revoked, r.open, r.wallets], [60, 0, 59]);
});

test("rescue: thousands of grants a stranger made come after everybody's own, and only so many in a round", async () => {
  const s = saved(20), bad = s.users[19]!;
  let id = 1_000;
  const give = (n: number, owner: Address, agent: Address) => s.db.grants.upsert(Array.from({ length: n }, () => ({ id: ++id, owner, agent, parent: 0, expiry: T0 + 90 * DAY, revoked: false })), id + 1);
  give(400, THIEF, s.users[3]!.agent);
  give(300, bad.owner, bad.agent); // and somebody with an account who does it to themselves, with a full wallet behind it
  const worth = { ...s.chain, drawable: async (all: readonly bigint[]) => all.map((g) => (g > 1_000n ? 1_000_000_000n : 5n)) };
  const r = await s.run({ chain: worth });
  const order = s.sent.flat().filter((c) => c.kind === "revoke").map((c) => Number(c.grantId));
  const last = Math.max(...s.users.slice(0, 19).map((u) => order.indexOf(u.grant)));
  assert.ok(last >= 0 && last < 19 + 5, `the last honest one was number ${last}`);
  assert.deepEqual([r.revoked, r.open, r.strange], [19 + 5 + 300, 396, 396]); // their own 296 and 4 of the stranger's; the others wait for the next round
  assert.equal(r.wallets, 20);
});

test("rescue: a damaged entry costs only itself: every grant is revoked all the same", async () => {
  const s = saved(40);
  s.db.storesFor(s.users[7]!.id).kv.set("guard", "x", "y");
  const ns = s.users[7]!.id, stores = s.db.storesFor(ns), broken = { ...stores, kv: { ...stores.kv, get: (space: string, key: string) => (space.includes("lot") || key.includes("lot") ? "{broken" : stores.kv.get(space, key)) } };
  s.kv.set("rescue-refunds", hash(1), "{broken");
  const r = await s.run({ storesFor: (id) => (id === ns ? broken as never : s.db.storesFor(id)), revokedNow: () => { throw new Error("database is locked"); } });
  assert.deepEqual([r.revoked, r.open, r.wallets, r.unknown], [40, 0, 39, true]);
});

test("rescue: a chain that can't tell the balances doesn't stop the revokes", async () => {
  const s = saved(2);
  const r = await s.run({ chain: { balances: async () => { throw new Error("rpc"); }, drawable: async () => { throw new Error("rpc"); }, wait: async () => {}, revoked: async (g) => g.map((x) => s.gone.has(Number(x))), used: async (x) => x.map(() => false) } });
  assert.deepEqual([r.revoked, r.open, r.sent], [2, 0, 0n]);
});

test("rescue: a transfer that didn't go is sent again as it was signed; once it has run out a new one is signed", async () => {
  let up = false, signed = 0;
  const s = saved(3, { fail: () => (up ? undefined : 500) });
  const signer = (id: string) => {
    const inner = noted(s.accounts.orchestratorSigner(id), USDC.address, s.store);
    return { ...inner, signTypedData: (async (td: { primaryType: string }) => ((signed += td.primaryType === "TransferWithAuthorization" ? 1 : 0), inner.signTypedData(td as never))) as never };
  };
  const first = await s.run({ signer });
  assert.deepEqual([first.open, first.stayed, signed], [3, 6_000_000n, 3]);
  up = true;
  s.clock.t += 120;
  const r = await s.run({ signer });
  assert.deepEqual([r.open, r.sent, r.stayed, signed], [0, 6_000_000n, 0n, 3]);
  assert.deepEqual(s.kv.keys("rescue-refunds"), []);

  const x = saved(1, { fail: () => 500 });
  await x.run();
  x.clock.t += 400;
  await x.run();
  assert.equal(x.kv.keys("rescue-refunds").length, 1); // the first one has run out and is forgotten
});

test("rescue: a transfer that went through after we stopped waiting is counted in the next round, once", async () => {
  const s = saved(1, { fail: () => 500 }), u = s.users[0]!;
  await s.run();
  const nonce = s.kv.keys("rescue-refunds")[0]!;
  s.used.add(nonce);
  s.usdc.set(u.agent.toLowerCase(), 0n);
  const r = await s.run(), stores = s.db.storesFor(u.id);
  assert.deepEqual([r.sent, r.stayed, new LotCredit(stores.kv).get(), stores.history.list({ kind: "refund" }).length], [1_000_000n, 0n, 0n, 1]);
  assert.equal((await s.run()).sent, 0n);
  assert.equal(stores.history.list({ kind: "refund" }).length, 1);
});

test("rescue: when one owner's transfer fails, the next round sends that owner's money to that owner", async () => {
  const s = saved(1), u = s.users[0]!, kv = s.db.storesFor(u.id).kv, B = addr(0x70);
  new LotCredit(kv).addLot("spend:70", B, 1_000_000n);
  s.usdc.set(u.agent.toLowerCase(), 2_000_000n);
  const got: [string, string][] = [];
  let refuse = true;
  const chain = { ...s.chain, used: async (all: readonly { nonce: Hex }[]) => all.map((x) => s.used.has(x.nonce)) };
  const run = () => s.run({ chain, signer: (id) => {
    const inner = noted(s.accounts.orchestratorSigner(id), USDC.address, s.store);
    return { ...inner, signTypedData: (async (td: { primaryType: string; message: { to?: string; value?: bigint } }) => {
      if (refuse && td.message.to?.toLowerCase() === u.owner.toLowerCase()) throw new Error("refused");
      return inner.signTypedData(td as never);
    }) as never };
  } });
  const a = await run();
  assert.deepEqual([a.sent, a.stayed], [1_000_000n, 1_000_000n]);
  refuse = false;
  const b = await run();
  assert.deepEqual([b.sent, b.stayed], [1_000_000n, 0n]);
  for (const c of s.sent.flat()) if (c.kind === "refund") got.push([c.to!.toLowerCase(), c.value!]);
  assert.deepEqual(got, [[B, "1000000"], [u.owner.toLowerCase(), "1000000"]]);
});

// ── What the review found (2026-12-31) ──────────────────────────────────

test("opened from a shell: the next theft is a first one again, with its alarm and its rescue", async () => {
  let runs = 0;
  const w = world({ rescue: async () => (runs++, { revoked: 1, open: 0, wallets: 0, sent: 0n, stayed: 0n, seconds: 1 }) }), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([runs, w.mails.length], [1, 2]);
  changeGuard(w.file, () => ({ stops: {} })); // npm run guard -- open all
  await w.step();
  assert.deepEqual([w.stopped().length, runs], [0, 1]); // and nothing is revoked behind the admin's back
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([w.stopped().length, runs, w.mails.length], [5, 2, 4]);
});

test("several thefts in one look are one lock, one alarm, one rescue", async () => {
  let runs = 0;
  const w = world({ rescue: async () => (runs++, { revoked: 1, open: 0, wallets: 0, sent: 0n, stayed: 0n, seconds: 1 }), over: {} }), u = w.user(), v = w.user();
  await w.learn();
  w.leaves(u.agent);
  w.leaves(v.agent);
  w.leaves(v.agent);
  await w.step();
  assert.deepEqual([runs, w.mails.length, w.guard.events().filter((e) => e.rule === "wallets").length], [1, 2, 3]);
});

test("money that couldn't go, or balances that couldn't be read, count as unfinished", async () => {
  const left = [{ stayed: 5n }, { unknown: true }, {}];
  let runs = 0;
  const w = world({ rescue: async () => ({ revoked: 1, open: 0, wallets: 1, sent: 7n, stayed: 0n, seconds: 1, ...left[runs++] }) }), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  assert.match(w.mails[1]!.subject, /bir kısmı henüz gönderilemedi/);
  assert.doesNotMatch(w.mails[1]!.text, /revoke-all/); // no grant is open: nothing to do by hand
  await w.step();
  await w.step();
  assert.equal(runs, 3);
  assert.equal(w.mails.at(-1)!.subject, "Bütün izinler iptal edildi");
});

test("while it is locked, grants that came through late are revoked too; without any it is silent", async () => {
  let runs = 0, late = 0;
  const w = world({ rescue: async () => (runs++, { revoked: late, open: 0, wallets: 0, sent: 0n, stayed: 0n, seconds: 1 }) }), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  const mails = w.mails.length;
  for (let i = 0; i < 6; i++) await w.step();
  assert.deepEqual([runs, w.mails.length], [2, mails]);
  late = 1;
  for (let i = 0; i < 5; i++) await w.step();
  assert.deepEqual([runs, w.mails.length], [3, mails + 1]);
  w.guard.open(ALL, "admin x");
  for (let i = 0; i < 12; i++) await w.step();
  assert.equal(runs, 3); // open: never
});

test("a second node that is past the block and doesn't know the transaction gets a few minutes; then it is only reported", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.chain.sure = "missing";
  w.leaves(u.agent);
  await w.step();
  await w.step(LIMITS.wait.ask - 1);
  assert.deepEqual([w.stopped(), w.mails.length], [[], 0]);
  await w.step(1);
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 1]);

  const x = world(), y = x.user();
  await x.learn();
  x.chain.sure = "missing"; // it was only behind
  x.leaves(y.agent);
  await x.step();
  x.chain.sure = true;
  await x.step();
  assert.equal(x.stopped().length, 5);
});

test("one theft that is still being asked about doesn't hide another", async () => {
  const w = world(), u = w.user(), v = w.user();
  await w.learn();
  const slow = w.leaves(u.agent);
  w.leaves(v.agent);
  w.chain.confirm = async (tx) => (tx === slow ? undefined : true);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("a node that was behind left logs out without an error: they are found in the next rounds", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.chain.hide = 60n; // it says the newest block, but doesn't have its logs
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual(w.stopped(), []);
  w.chain.hide = 0n;
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("older code for a few minutes, or a restored copy: what it signed is no proof, what comes after is", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.clock.t += LIMITS.wait.gap + 60; // the engine wasn't there
  w.chain.head += 150n;
  w.leaves(u.agent); // signed by the older code
  w.restart();
  await w.step();
  assert.deepEqual([w.stopped(), w.mails.length], [[], 1]);
  for (let s = 0; s < LIMITS.wait.quiet; s += 150) await w.step(150, 75n);
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);

  // Late to look isn't late to happen: a chain that was out of reach for hours hides an old theft, and an old payment is no theft
  const x = world(), y = x.user();
  await x.learn();
  x.chain.down = true;
  x.leaves(y.agent);
  for (let i = 0; i < 30; i++) await x.step(150, 75n);
  x.chain.down = false;
  await x.step();
  assert.equal(x.stopped().length, 5);
});

test("a block stuffed with empty transfers can't blind it: smaller pieces, and at worst only signatures, which nobody can fake", async () => {
  const w = world(), u = w.user();
  await w.learn();
  const full = w.chain.head + 20n;
  w.chain.fault = (from, to, signedOnly) => (from <= full && to >= full && !signedOnly ? new Error("query returned more than 10000 results") : undefined);
  w.leaves(u.agent); // before it
  await w.step(120, 60n);
  assert.equal(w.stopped().length, 5);
  assert.equal(BigInt(w.kv.get("guard", "block")!), w.chain.head - 10n);
  assert.equal(w.mails.filter((m) => /kör etmeye/.test(m.subject)).length, 1);

  const x = world(), y = x.user(); // the theft in the very block
  await x.learn();
  const at = x.chain.head + 1n;
  x.chain.fault = (from, to, signedOnly) => (from <= at && to >= at && !signedOnly ? new Error("limit exceeded") : undefined);
  x.leaves(y.agent);
  await x.step();
  assert.equal(x.stopped().length, 5);
});

test("an index that fails doesn't stop the look at the money", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.chain.sync = async () => { throw new Error("index"); };
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("a disk that is full: the agents stop all the same, the alarm goes out, and the lock is written when there is room", async () => {
  const w = world(), u = w.user();
  await w.learn();
  chmodSync(w.dir, 0o500);
  const reallyFull = (() => { try { writeFileSync(join(w.dir, "x"), "x"); return false; } catch { return true; } })();
  if (!reallyFull) mkdirSync(w.file); // root writes anywhere: a directory in the file's place is as good
  w.leaves(u.agent);
  await w.step();
  assert.ok(w.guard.stopped(u.id));
  assert.match(w.mails[0]!.text, /DİKKAT: kilit dosyaya yazılamadı/);
  chmodSync(w.dir, 0o700);
  if (!reallyFull) rmdirSync(w.file);
  await w.step();
  assert.equal(w.stopped().length, 5);
  assert.equal(w.mails.filter((m) => /çalınmış/.test(m.subject)).length, 1);
});

test("a database that can't be written never takes the service down", async () => {
  const w = world(), u = w.user();
  await w.learn();
  const set = w.kv.set.bind(w.kv);
  w.kv.set = () => { throw new Error("database is locked"); };
  w.leaves(u.agent);
  await w.step();
  await w.step();
  assert.equal(w.stopped().length, 5);
  assert.equal(w.mails.filter((m) => /çalınmış/.test(m.subject)).length, 1);
  w.kv.set = set;
  await w.step();
});

test("grants passed on before the engine existed are no news", async () => {
  const w = world(), u = w.user();
  w.db.grants.upsert([{ id: 90, owner: u.owner, agent: THIEF, parent: u.grant, expiry: T0 + DAY, revoked: false }], 90);
  await w.learn();
  assert.deepEqual(w.stopped(), []);
});

test("noise can't hold the look back, with the pieces a real node allows: it gets to the end and finds what needs a key", async () => {
  const w = world({ chunk: 9_500n }), u = w.user();
  await w.learn();
  // Three blocks of 5,001 empty transfers, at most 10,000 a request; and then hundreds of full ones
  const loud = new Map<bigint, number>([[w.chain.head + 5n, 5_001], [w.chain.head + 6n, 5_001], [w.chain.head + 7n, 5_001]]);
  let requests = 0;
  w.chain.fault = (from, to, signedOnly) => {
    requests++;
    let n = 0;
    for (const [b, c] of loud) if (b >= from && b <= to) n += c;
    return !signedOnly && n > 10_000 ? new Error("query returned more than 10000 results") : undefined;
  };
  for (let i = 0; i < 4; i++) {
    await w.step(120, 60n);
    assert.equal(BigInt(w.kv.get("guard", "block")!), w.chain.head - 10n);
  }
  assert.deepEqual([w.stopped(), w.mails.length], [[], 0]);
  for (let i = 1n; i < 400n; i++) loud.set(w.chain.head + i, 10_001);
  w.leaves(u.agent);
  requests = 0;
  await w.step(800, 400n);
  assert.equal(w.stopped().length, 5);
  assert.equal(BigInt(w.kv.get("guard", "block")!), w.chain.head - 10n);
  assert.ok(requests < 2 * LIMITS.chain.requests + LIMITS.chain.full, `${requests}`);
  assert.equal(w.mails.filter((m) => /kör etmeye/.test(m.subject)).length, 1);
});

test("letting somebody take an agent's USDC needs its key: proof before the money is gone; our collectors do it for their swap", async () => {
  const collector = addr(0xfee), w = world({ collectors: [{ name: "c", address: collector, to: [] }] }), u = w.user();
  await w.learn();
  w.chain.outs.push({ tx: hash(9_001), block: w.chain.head + 1n, from: collector, kind: "approve", to: SHOP, value: 1n });
  await w.step();
  assert.deepEqual(w.stopped(), []);
  w.chain.outs.push({ tx: hash(9_002), block: w.chain.head + 1n, from: u.agent, kind: "approve", to: THIEF, value: 1n });
  await w.step();
  assert.equal(w.stopped().length, 5);
});

test("when it happened is the block's own time, whatever pace the chain has", async () => {
  const w = world(), u = w.user();
  await w.guard.tick();
  for (let i = 0; i < 17; i++) await w.step(120, 60n); // 34 minutes after the start
  w.leaves(u.agent);
  await w.step(120, 60n);
  assert.equal(w.stopped().length, 5);
});

test("tidying up that fails, and a disk too full to write down who was asked, don't keep it from locking", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.store.prune = () => { throw new Error("database is locked"); };
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);

  const x = world(), y = x.user();
  await x.learn();
  x.chain.sure = undefined;
  x.leaves(y.agent);
  x.kv.set = () => { throw new Error("full"); };
  for (let i = 0; i < 6; i++) await x.step();
  assert.equal(x.stopped().length, 5);
});

test("an admin opened a part, and it goes on: everything closes again, and it is said", async () => {
  const w = world(), u = w.user();
  await w.learn();
  w.leaves(u.agent);
  await w.step();
  w.guard.open(["payments"], "admin x");
  const alarms = () => w.mails.filter((m) => /çalınmış/.test(m.subject)).length;
  assert.equal(alarms(), 1);
  w.leaves(u.agent);
  await w.step();
  assert.deepEqual([w.stopped().length, alarms()], [5, 2]);
});

test("a stop file that is broken can be opened from the page too", () => {
  const w = world();
  writeFileSync(w.file, "{ half");
  w.restart();
  assert.ok(w.guard.stopped("anyone"));
  w.guard.open(ALL, "admin x");
  assert.deepEqual([w.stopped(), w.guard.stopped("anyone")], [[], undefined]);
});

test("rescue: with two owners nothing is signed twice for one of them while the first may still go through", async () => {
  const s = saved(1), u = s.users[0]!, kv = s.db.storesFor(u.id).kv, B = addr(0x70);
  new LotCredit(kv).addLot("spend:70", B, 1_000_000n);
  s.usdc.set(u.agent.toLowerCase(), 2_000_000n);
  let down = true;
  const post = (async (_: string, init: RequestInit) => (down ? Response.json({}, { status: 500 }) : (s.sent.push(JSON.parse(init.body as string).calls), Response.json({ txHash: hash(1) })))) as typeof fetch;
  const run = (used?: () => Promise<boolean[]>) => s.run({ relay: { url: "http://relay/", key: "key", fetch: post }, ...(used ? { chain: { ...s.chain, used } } : {}) });
  await run();
  const kept = s.kv.keys("rescue-refunds");
  assert.equal(kept.length, 2);
  // B's went through late; the chain can't say so, and the signatures have run out
  s.clock.t += 400;
  down = false;
  const r = await run(async () => { throw new Error("rpc"); });
  assert.equal(s.sent.flat().filter((c) => c.kind === "refund").length, 0);
  assert.equal(r.stayed, 2_000_000n); // not finished: again in the next round
  assert.deepEqual(s.kv.keys("rescue-refunds"), kept);
});

test("what noise made it skip is read in full in the next rounds: a plain transfer between and after full blocks is found", async () => {
  for (const after of [3n, 100n, 2_500n]) {
    const w = world({ chunk: 9_500n }), u = w.user();
    await w.learn();
    const at = w.chain.head, loud = new Set(Array.from({ length: 10 }, (_, i) => at + 20n + BigInt(i) * 7n));
    let requests = 0;
    w.chain.fault = (from, to, signedOnly) => (requests++, !signedOnly && [...loud].some((b) => b >= from && b <= to) ? new Error("query returned more than 10000 results") : undefined);
    w.chain.outs.push({ tx: hash(8_000), block: at + 20n + after, from: u.agent, to: THIEF, value: 5_000n, kind: "transfer" });
    await w.step(6_000, 3_000n);
    assert.equal(BigInt(w.kv.get("guard", "block")!), w.chain.head - 10n);
    for (let i = 0; i < 5 && !w.stopped().length; i++) await w.step(120, 60n);
    assert.equal(w.stopped().length, 5, `${after}`);
    for (let i = 0; i < 5; i++) await w.step(120, 60n);
    assert.equal(w.kv.get("guard", "block-skipped"), "[]");
    requests = 0;
    await w.step(1_200, 600n); // the noise is out of sight
    await w.step();
    assert.ok(requests <= 4, `${requests}`);
  }
});

test("a node that takes smaller parts only, and one that can't say when a block was", async () => {
  const w = world({ chunk: 9_500n }), u = w.user();
  await w.learn();
  w.chain.fault = (from, to) => (to - from >= 2_000n ? new Error("block range limit exceeded") : undefined);
  for (let i = 0; i < 6; i++) await w.step(18_000, 9_000n);
  assert.deepEqual([w.stopped(), w.mails.filter((m) => /kör|çalışmıyor/.test(m.subject)).length], [[], 0]);
  w.logs.time = async () => { throw new Error("no"); };
  w.leaves(u.agent);
  await w.step();
  assert.equal(w.stopped().length, 5);
});

// ── Announced by a node (selflatch) ─────────────────────────────────

/** A world whose chain already holds what is announced; waiting costs nothing. */
const announced = async (over: Parameters<typeof world>[0] = {}) => {
  const waited: number[] = [];
  const w = world({ ...over, over: { wait: async (ms) => void waited.push(ms), ...over.over } });
  return { w, waited, mined: (tx: Hex) => ((w.chain.head += 2n), w.chain.outs.filter((o) => o.tx === tx)) };
};

test("announced: a theft stops everything at once, without waiting for the round, and only once", async () => {
  let rescues = 0;
  const { w, mined } = await announced({ rescue: async () => (rescues++, { revoked: 1, open: 0, wallets: 1, sent: 5n, stayed: 0n, seconds: 1 }) }), u = w.user();
  await w.learn();
  const tx = w.leaves(u.agent), found = mined(tx);
  await Promise.all([w.guard.hint(found), w.guard.hint(found), w.guard.tick()]);
  assert.deepEqual(w.stopped().sort(), [...ALL].sort());
  assert.equal(rescues, 1);
  assert.equal(w.mails.filter((m) => m.subject.includes("çalınmış")).length, 1);
  await w.step();
  assert.equal(w.mails.filter((m) => m.subject.includes("çalınmış")).length, 1);
  const before = w.chain.receipts;
  await w.guard.hint(mined(w.leaves(u.agent))); // the rescue is under way: nothing more to hurry for
  assert.equal(w.chain.receipts, before);
});

test("announced: when an admin has stopped everything by hand, a proof still starts the rescue at once", async () => {
  let rescues = 0;
  const { w, mined } = await announced({ rescue: async () => (rescues++, { revoked: 1, open: 0, wallets: 1, sent: 5n, stayed: 0n, seconds: 1 }) }), u = w.user();
  await w.learn();
  w.guard.stop(ALL, "admin x", "looks odd");
  await w.guard.hint(mined(w.leaves(u.agent)));
  assert.equal(rescues, 1);
});

test("announced: every wallet of the transaction is looked at, in whatever block it ends up", async () => {
  const { w, mined } = await announced(), a = w.user(), b = w.user();
  await w.learn();
  w.store.signed(a.agent, hash(500));
  const tx = w.leaves(a.agent, { nonce: hash(500) });
  w.chain.outs.push({ tx, block: w.chain.head + 1n, from: b.agent, kind: "transfer", to: THIEF, value: 5n });
  w.chain.fault = () => new Error("query returned more than 10000 results"); // and the block is too full to search
  const late = mined(tx).filter((o) => o.kind === "transfer").map((o) => ({ ...o, block: 3n })); // the signature's event is late, and the block was another one
  await w.guard.hint(late);
  assert.equal(w.stopped().length, ALL.length);
  assert.match(w.mails.map((m) => m.text).join(), new RegExp(b.agent, "i"));
});

test("announced: our own payments and other people's wallets cost no request at all", async () => {
  const { w, mined } = await announced(), u = w.user();
  await w.learn();
  w.store.signed(u.agent, hash(500));
  w.chain.asked.length = w.chain.receipts = 0;
  await w.guard.hint(mined(w.leaves(u.agent, { nonce: hash(500) })));
  await w.guard.hint(mined(w.leaves(addr(0x77))));
  assert.deepEqual([w.chain.asked.length, w.chain.receipts, w.stopped()], [0, 0, []]);
});

test("announced: nothing is stopped on the announcement alone", async () => {
  const { w, waited, mined } = await announced(), u = w.user();
  await w.learn();
  // a part of it went missing on the way: the chain has the signature of ours
  w.store.signed(u.agent, hash(500));
  await w.guard.hint(mined(w.leaves(u.agent, { nonce: hash(500) })).filter((o) => o.kind === "transfer"));
  assert.deepEqual(w.stopped(), []);
  // the chain doesn't know it
  const before = w.chain.receipts;
  await w.guard.hint([{ tx: hash(0xabc), block: 900n, from: u.agent, kind: "transfer", to: THIEF, value: 5n }]);
  assert.equal(w.chain.receipts - before, 15); // asked again and again for a minute
  assert.ok(waited.reduce((a, b) => a + b, 0) >= 55_000);
  assert.deepEqual(w.stopped(), []);
  // the second node can't confirm it: the round goes on with it
  w.chain.sure = undefined;
  const tx = w.leaves(u.agent);
  await w.guard.hint(mined(tx));
  assert.deepEqual(w.stopped(), []);
  w.chain.sure = true;
  await w.step();
  assert.equal(w.stopped().length, ALL.length);
});

test("announced: a second node that is a moment behind is asked again until it knows", async () => {
  const { w, waited, mined } = await announced(), u = w.user();
  await w.learn();
  let n = 0;
  w.chain.confirm = async () => (++n < 4 ? undefined : true);
  await w.guard.hint(mined(w.leaves(u.agent)));
  assert.equal(w.stopped().length, ALL.length);
  assert.equal(waited.reduce((a, b) => a + b, 0), 1_100);
});

test("announced: our fee collectors too, except to where their money may go", async () => {
  const TREASURY = addr(0x7e), FEES = addr(0xfee), { w, mined } = await announced({ collectors: [{ name: "fee collector", address: FEES, to: [TREASURY] }] });
  await w.learn();
  await w.guard.hint(mined(w.leaves(FEES, { to: TREASURY, auth: false })));
  assert.deepEqual(w.stopped(), []);
  await w.guard.hint(mined(w.leaves(FEES, { to: THIEF, auth: false })));
  assert.equal(w.stopped().length, ALL.length);
});

test("announced: a grant that was passed on; other people's are looked at together", async () => {
  const { w } = await announced(), u = w.user();
  await w.learn();
  let syncs = 0;
  const passed = (id: number, parent: number, agent: Address) => w.db.grants.upsert([{ id, owner: addr(0x77), agent, parent, expiry: T0 + 90 * DAY, revoked: false }], id);
  w.chain.sync = async () => void (++syncs === 2 && passed(40, 39, addr(0x66))); // the node is a moment behind
  await Promise.all([w.guard.passedOn(38), w.guard.passedOn(39), w.guard.passedOn(40)]);
  assert.deepEqual([syncs, w.stopped()], [2, []]);
  w.chain.sync = async () => passed(41, u.grant, THIEF);
  await w.guard.passedOn(41);
  assert.equal(w.stopped().length, ALL.length);
});

test("a nonce of ours that was never cashed doesn't cover a thief who uses it for something else", async () => {
  const w = world({ learned: true }), u = w.user();
  await w.learn();
  w.store.signed(u.agent, hash(600), { to: SHOP, value: 10_000n, until: T0 + 90 * DAY });
  assert.throws(() => w.store.signed(u.agent, hash(600), { to: THIEF, value: 10_000n }), /already signed for another address/);
  w.store.signed(u.agent, hash(600), { to: SHOP.toLowerCase(), value: 10_000n }); // the same once more is the same
  w.clock.t += 20 * DAY;
  w.store.prune();
  assert.deepEqual(w.store.knows(u.agent, hash(600)), { to: SHOP.toLowerCase(), value: 10_000n }); // still good, so still known
  w.clock.t -= 20 * DAY;
  w.leaves(u.agent, { nonce: hash(600), value: 10_000n, to: SHOP });
  await w.step();
  assert.deepEqual(w.stopped(), []);
  // Asked for again at another fee, a refund has the same number and another amount: both are ours, and nothing else is
  for (const value of [10_000n, 9_000n, 8_000n, 9_000n]) w.store.signed(u.agent, hash(602), { to: SHOP, value });
  assert.deepEqual(w.store.knows(u.agent, hash(602)), { to: SHOP.toLowerCase(), value: 9_000n, or: [8_000n, 10_000n] });
  w.leaves(u.agent, { nonce: hash(602), value: 8_000n, to: SHOP });
  await w.step();
  assert.deepEqual(w.stopped(), []);
  w.store.signed(u.agent, hash(601), { to: SHOP, value: 10_000n });
  w.leaves(u.agent, { nonce: hash(601), value: 999_000_000n, to: THIEF });
  await w.step();
  assert.equal(w.stopped().length, ALL.length);
});

test("the list of an older version goes on: its rows have a nonce alone, until they are forgotten", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE history (at INTEGER, kind TEXT, pay_to TEXT); CREATE TABLE guard_signed (agent TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent, nonce)) WITHOUT ROWID;");
  db.prepare("INSERT INTO guard_signed VALUES (?, ?, ?)").run(addr(1), hash(1), T0);
  const store = new GuardStore(db, () => T0);
  store.signed(addr(1), hash(2), { to: SHOP, value: 5n });
  const again = new GuardStore(db, () => T0);
  assert.deepEqual([again.knows(addr(1), hash(1)), again.knows(addr(1), hash(2)), again.knows(addr(1), hash(3))], [true, { to: SHOP, value: 5n }, false]);
  db.prepare("INSERT OR IGNORE INTO guard_signed (agent, nonce, at) VALUES (?, ?, ?)").run(addr(1), hash(4), T0); // going back to it works too
  assert.equal(again.knows(addr(1), hash(4)), true);
});

test("the line that announces is one of the engine's checks: what it missed is told to it, and some time without it is an email", async () => {
  let down = false;
  const missed: string[] = [], w = world({ over: {} }), u = w.user();
  const guard = new Guard({
    file: w.file, reader: guardReader(w.file, { everyMs: 0 }), kv: w.kv, store: w.store, now: () => w.clock.t, log: () => {}, notify: (subject, text) => w.mails.push({ subject, text, urgent: false }),
    money: { logs: w.logs, collectors: async () => [], chunk: 100n, blockSeconds: 2, fees: { logs: w.logs, to: async () => [] }, passedOn: async () => ({ here: true, sure: async () => true }), live: { check: () => { if (down) throw new Error("it broke off"); }, found: (o) => missed.push(o.tx) } },
  });
  const go = async (s: number) => { w.clock.t += s; w.chain.head += 50n; await guard.tick(); };
  await guard.tick();
  w.store.signed(u.agent, hash(500));
  const ours = w.leaves(u.agent, { nonce: hash(500) });
  w.leaves(addr(1)); // not ours
  w.leaves(u.agent, { value: 0n, auth: false }); // anybody's noise
  await go(120);
  assert.deepEqual([...new Set(missed)], [ours]);
  down = true;
  for (let s = 0; s <= LIMITS.wait.late; s += 60) await go(60);
  const mail = w.mails.filter((m) => m.subject.includes("anında haberi"));
  assert.equal(mail.length, 1);
  assert.match(mail[0]!.text, /İki dakikada bir yapılan arama sürüyor/);
  assert.deepEqual(w.stopped(), []);
});

test("limits: a file changes the ones it names; what makes no sense stops the start", () => {
  const from = (v: unknown) => limitsFromFile("limits.json", () => (typeof v === "string" ? v : JSON.stringify(v)));
  assert.deepEqual(limitsFromFile(undefined), LIMITS);
  const l = from({ signups: { anHour: 7 }, gas: { share: 0.25 }, harmless: ["news"] });
  assert.deepEqual(l, { ...LIMITS, signups: { ...LIMITS.signups, anHour: 7 }, gas: { ...LIMITS.gas, share: 0.25 }, harmless: ["news"] });
  assert.deepEqual(limitsFromFile(undefined), LIMITS); // nothing stuck
  for (const v of ["no json", [], null, { nothing: {} }, { wait: 5 }, { wait: { nothing: 1 } }, { wait: { ask: "5" } }, { wait: { ask: 0 } }, { wait: { ask: 1.5 } }, { wait: { ask: null } }, { harmless: "news" }, { harmless: [""] }, { ["__proto__x"]: {} }, { chain: { full: LIMITS.chain.requests } }])
    assert.throws(() => from(v), JSON.stringify(v));
});
