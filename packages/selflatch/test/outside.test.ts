// The watcher outside and the service, each with its own database, talking through Request and Response.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Latched, OverLimit, type Told } from "../src/index.ts";
import { createOutside, order, type OutsideOptions } from "../src/outside.ts";
import { openStore } from "../src/sqlite.ts";
import { ask } from "../src/wire.ts";
import { addr, agent, hash, pay, plain, SHOP, THIEF, USDC, world } from "./world.ts";

const KEY = "11".repeat(32), OWNER = "22".repeat(32), URL_ = "https://watcher.example/";

function both(how: "sign" | "refuse", over: Partial<OutsideOptions> = {}, main: Parameters<typeof world>[0] = {}) {
  const line = { cut: false, asked: 0, last: undefined as Request | undefined, change: undefined as ((r: Response) => Response | Promise<Response>) | undefined }, told: Told[] = [];
  const call = (async (url: string, init: RequestInit) => {
    line.asked++;
    if (line.cut) throw new Error("connection refused");
    const r = new Request(url, { ...init, signal: null });
    line.last = r.clone() as Request;
    const a = await out.fetch(r);
    return line.change ? line.change(a) : a;
  }) as unknown as typeof fetch;
  const at = { url: URL_, key: KEY, fetch: call };
  const w = world({ ...main, over: { outside: { url: URL_, key: KEY, whenUnreachable: how, fetch: ((u: string, i: RequestInit) => at.fetch(u, i)) as typeof fetch }, ...main.over } });
  const store = openStore(join(mkdtempSync(join(tmpdir(), "outside-")), "o.db"), { now: () => w.clock.t });
  const make = () => createOutside({ key: KEY, ownerKey: OWNER, whenUnreachable: how, ...(how === "sign" ? { whenSilent: "tell" as const } : {}), client: w.client as never, second: w.second as never, token: { address: USDC }, ledger: store.ledger, state: store.state, now: () => w.clock.t, log: () => {}, tell: (t) => void told.push(t), ...over });
  const out = make(), s = w.make();
  /** Minutes, in which both look and the service speaks every half. */
  const pass = async (minutes: number, { dead = false } = {}) => {
    for (let i = 0; i < minutes; i++) {
      w.clock.t += 60;
      if (!dead) (await s.beat(), i % 2 && (await s.round()));
      await out.round();
    }
  };
  return { w, s, out, make, at, line, told, store, pass, call, kinds: () => told.map((t) => t.kind) };
}

test("a service that is switched off: the watcher outside finds the theft by itself, and says that the service is silent", async () => {
  const got: number[] = [], b = both("refuse", { recover: async () => void got.push(1) });
  await b.pass(30);
  await b.s.signer(agent).signTypedData(pay(hash(7)));
  b.w.leave(hash(1), SHOP, 5_000_000n, hash(7));
  await b.pass(4);
  assert.deepEqual([b.told, b.out.stopped(), b.w.told], [[], undefined, []]);
  b.w.leave(hash(2), THIEF, 9n, hash(66)); // the thief has the key, and has pulled the plug
  await b.pass(3, { dead: true });
  assert.match(b.out.stopped()!.why, /0\.000009 USDC left .*never signed/);
  assert.deepEqual(got, [1]);
  await b.pass(6, { dead: true });
  assert.ok(b.kinds().includes("latched") && b.kinds().includes("silent"));
});

test("what the watcher stopped, the service stops with its next word; then both are opened, the watcher first", async () => {
  const b = both("refuse"), signer = b.s.signer(agent);
  await b.pass(30);
  b.out.stop("dana", "look into this");
  await assert.rejects(signer.signTypedData(pay(hash(8))), Latched); // with the very next signature
  assert.match(b.s.stopped()!.by, /dana, outside/);
  await assert.rejects(b.s.open("dana"), /open that one first/);
  b.w.clock.t += 1;
  assert.equal((await orderAt(b, { do: "open", by: "dana", note: "false alarm" })).stop, undefined);
  await b.pass(2); // the service still says it is stopped: that is the same old stop
  assert.equal(b.out.stopped(), undefined);
  await b.s.open("dana");
  await signer.signTypedData(pay(hash(9)));
});
/** order() by the clock of the test. */
async function orderAt(b: ReturnType<typeof both>, what: Parameters<typeof order>[1]) {
  const real = Date.now;
  Date.now = () => b.w.clock.t * 1000;
  try {
    return await order({ url: URL_, key: OWNER, fetch: b.call }, what);
  } finally {
    Date.now = real;
  }
}

test("nobody else can speak for the service, for the owner or for the watcher, and nothing counts twice", async () => {
  const b = both("refuse", {}, { over: {} });
  await b.pass(2);
  const post = (headers: Record<string, string>, body = "{}") => b.out.fetch(new Request(URL_, { method: "POST", body, headers }));
  assert.equal((await b.out.fetch(new Request(URL_))).status, 405);
  assert.equal((await post({})).status, 401);
  const good = b.line.last!, heads = Object.fromEntries(good.headers), text = await good.clone().text();
  assert.equal((await post(heads, text.replace("}", " }"))).status, 401);
  assert.equal((await post({ ...heads, "x-selflatch-as": "owner" }, text)).status, 401);
  assert.equal((await post({ ...heads, "x-selflatch-at": String(Number(heads["x-selflatch-at"]) + 1) }, text)).status, 401);
  const heard = b.out.status().heard;
  b.w.clock.t += 100;
  assert.equal((await post(heads, text)).status, 200); // the same once more: it can't pass for a word of the service now
  assert.equal(b.out.status().heard, heard);
  b.w.clock.t += 300;
  assert.equal((await post(heads, text)).status, 401);
  // An answer that isn't the watcher's own is none
  b.line.change = async (r) => new Response(JSON.stringify({ refused: [null] }), { headers: r.headers });
  await assert.rejects(b.s.signer(agent).signTypedData(pay(hash(1))), /didn't answer as itself/);
  b.line.change = undefined;
  // The service's key gives no orders
  await assert.rejects(order({ url: URL_, key: KEY, fetch: b.call }, { do: "open", by: "x" }), /didn't answer as itself/);
  // An order that was overheard can't be given again
  await orderAt(b, { do: "status" });
  const again = b.line.last!;
  assert.match(await (await b.out.fetch(again)).text(), /good only once/);
});

test("refuse: without the watcher's receipt nothing is signed", async () => {
  const b = both("refuse");
  await b.pass(30);
  b.line.cut = true;
  await assert.rejects(b.s.signer(agent).signTypedData(pay(hash(1))), /can't be reached/);
  assert.equal(b.w.store.ledger.knows(agent.address, hash(1)), false);
  await assert.rejects(b.s.signer(agent).signTransaction(plain), /can't be reached/);
  await b.pass(8);
  assert.deepEqual(b.w.told.map((t) => t.kind === "blind" && t.what), ["outside"]);
  b.line.cut = false;
  await b.pass(1);
  await b.s.signer(agent).signTypedData(pay(hash(1)));
  assert.equal(b.w.kinds().at(-1), "sees-again");
  assert.equal(b.kinds().join(), "silent,speaks-again");
});

test("sign: payments go on while the watcher can't be reached; it waits for what it missed, and then tells them from a theft", async () => {
  const b = both("sign"), signer = b.s.signer(agent);
  await b.pass(30);
  b.line.cut = true;
  await signer.signTypedData(pay(hash(1)));
  const raw = await signer.signTransaction(plain);
  b.w.leave(hash(101), SHOP, 5_000_000n, hash(1));
  b.w.leave(keccak256(raw), SHOP);
  await b.pass(10);
  assert.equal(b.out.stopped(), undefined);
  assert.deepEqual([...new Set(b.told.map((t) => (t.kind === "doubt" ? t.why : t.kind)))].sort(), ["silent", "waiting"]);
  assert.equal(b.out.status().waiting, 2);
  // Also over a restart of the service
  const again = b.w.make();
  b.line.cut = false;
  await again.beat();
  b.w.clock.t += 30;
  await again.beat();
  await b.out.round();
  assert.deepEqual([b.out.stopped(), b.out.status().waiting], [undefined, 0]);
  // While the line is cut a thief comes too
  b.line.cut = true;
  await again.signer(agent).signTypedData(pay(hash(2)));
  b.w.leave(hash(102), SHOP, 5_000_000n, hash(2));
  b.w.leave(hash(103), THIEF, 5_000_000n, hash(66));
  b.w.clock.t += 60;
  await b.out.round();
  assert.equal(b.out.stopped(), undefined);
  b.line.cut = false;
  await again.beat();
  b.w.clock.t += 30;
  await again.beat();
  await b.out.round();
  assert.match(b.out.stopped()!.why, /for 0x0+bad/i);
  assert.equal(b.out.status().waiting, 0);
});

test("sign, and the service is dead for good: it is told at least, or stops if that was asked for", async () => {
  const b = both("sign"), c = both("sign", { whenSilent: "stop" });
  for (const x of [b, c]) {
    await x.pass(30);
    x.w.leave(hash(1), THIEF, 5n, hash(66));
    await x.pass(12, { dead: true });
  }
  assert.ok(b.told.some((t) => t.kind === "doubt" && t.why === "waiting"));
  assert.equal(b.out.stopped(), undefined);
  assert.ok(c.out.stopped());
});

test("stop when silent: a watcher that was away itself, or that has never heard the service, waits for its word; a thief gets away with neither", async () => {
  const b = both("sign", { whenSilent: "stop" }), signer = b.s.signer(agent);
  await b.pass(30);
  b.line.cut = true; // the watcher is down: no rounds, no answers
  for (let i = 0; i < 20; i++) ((b.w.clock.t += 60), await b.s.beat());
  await signer.signTypedData(pay(hash(7)));
  b.w.leave(hash(1), SHOP, 5_000_000n, hash(7));
  b.w.clock.t += 120;
  b.line.cut = false;
  b.out.start(); // up again, and it looks before the service's next word
  await new Promise((r) => setTimeout(r, 100));
  b.out.close();
  await b.pass(6);
  assert.deepEqual([b.out.stopped(), b.w.told.filter((t) => t.kind === "latched")], [undefined, []]);
  b.w.clock.t += 1_200; // both were away, and the service stays dead
  b.w.leave(hash(2), THIEF, 5n, hash(66));
  await b.pass(12, { dead: true });
  assert.match(b.out.stopped()!.why, /for 0x0+bad/i);

  const c = both("sign", { whenSilent: "stop", wallets: () => [{ address: agent.address }] });
  await c.pass(60, { dead: true }); // it was started long before the service
  await c.w.make().signer(agent).signTypedData(pay(hash(8))).catch(() => {});
  c.w.leave(hash(3), SHOP, 5_000_000n, hash(8));
  await c.pass(4, { dead: true });
  assert.equal(c.out.stopped(), undefined);
});

test("a watcher whose memory takes nothing more still looks; one that is asked too seldom to tell who was silent says so; a clock that was wrong is forgotten", async () => {
  const b = both("sign", { whenSilent: "stop" }), set = b.store.state.set;
  await b.pass(30);
  let full = true;
  b.store.state.set = (...a) => { if (full && a[0] === "guard-outside") throw new Error("database or disk is full"); set.apply(b.store.state, a); };
  b.w.leave(hash(1), THIEF, 5n, hash(66));
  await b.pass(12, { dead: true });
  assert.ok(b.kinds().includes("doubt") || b.kinds().includes("latched"), String(b.kinds())); // what matters is that it has seen it
  full = false;

  const c = both("sign", { whenSilent: "stop" });
  await c.pass(30);
  for (let i = 0; i < 5; i++) ((c.w.clock.t += 600), await c.out.round());
  assert.equal(c.told.filter((t) => t.kind === "setup" && /only every 10 minutes/.test(t.what)).length, 1);

  const slow = both("sign", { whenSilent: "stop", wallets: () => [{ address: "0x12" }] as never });
  await slow.pass(30);
  slow.w.leave(hash(3), THIEF, 5n, hash(68));
  for (let i = 0; i < 12 && !slow.out.stopped(); i++) {
    slow.w.clock.t += 60;
    const going = slow.out.round(); // and while it goes on, much time passes: a node that hardly answers
    slow.w.clock.t += 400;
    await going;
  }
  assert.ok(slow.out.stopped());
  assert.equal(slow.told.filter((t) => t.kind === "setup").length, 1); // about the list, once a day

  const d = both("sign", { whenSilent: "stop" });
  await d.pass(30);
  for (const k of ["round", "awake", "heard", "upTo"]) d.store.state.set("guard-outside", k, String(d.w.clock.t + 30 * 86_400));
  await d.pass(2);
  d.w.leave(hash(2), THIEF, 5n, hash(67));
  await d.pass(14, { dead: true });
  assert.ok(d.out.stopped());
});

test("the watcher's own brakes hold when the service's are gone, and what was refused isn't in its list", async () => {
  const b = both("refuse", { brakes: { walletDay: 12_000_000n } }), signer = b.s.signer(agent);
  await b.pass(30);
  await signer.signTypedData(pay(hash(1)));
  await signer.signTypedData(pay(hash(2)));
  await assert.rejects(signer.signTypedData(pay(hash(3))), (e) => e instanceof OverLimit && e.brake === "walletDay");
  assert.equal(b.store.ledger.knows(agent.address, hash(3)), false);
  await assert.rejects(signer.signTypedData({ ...pay(hash(4)), domain: { ...pay(hash(4)).domain, verifyingContract: THIEF } }), (e) => e instanceof OverLimit && e.brake === "calls");
  await assert.rejects(signer.signTransaction({ ...plain, data: "0x" }), /asked of the token that can't be read/);
  assert.deepEqual(b.kinds(), ["brake", "brake", "brake"]);
  await signer.signTypedData(pay(hash(2))); // the same once more, its answer was lost: it doesn't count twice
});

test("the same answer twice, wallets named to the watcher, and another version of the service", async () => {
  const b = both("refuse", { wallets: () => [{ address: THIEF, name: "cold", to: [SHOP] }] }, { over: { version: "a1" } });
  await b.pass(4);
  assert.equal(b.out.status().wallets, 1);
  assert.deepEqual(b.told, []);
  const other = world({ dir: b.w.dir, clock: b.w.clock, over: { version: "b2", outside: { url: URL_, key: KEY, whenUnreachable: "refuse", fetch: b.call } } });
  const s2 = other.make();
  assert.deepEqual(other.told, [{ kind: "version", was: "a1", now: "b2" }]);
  b.w.clock.t += 1;
  await s2.beat();
  assert.deepEqual(b.told, [{ kind: "version", was: "a1", now: "b2" }]);
  // Two that don't agree on what happens without a receipt
  const wrong = world({ clock: b.w.clock, over: { outside: { url: URL_, key: KEY, whenUnreachable: "sign", fetch: b.call } } }).make();
  await wrong.beat();
  assert.match(wrong.status().outside!.error!, /whenUnreachable is "sign" at the service and "refuse" at the watcher/);
  assert.throws(() => both("refuse", { ownerKey: KEY }), /ownerKey must be another one/);
  assert.throws(() => both("refuse", {}, { over: { outside: { url: URL_, key: "short", whenUnreachable: "refuse", fetch: b.call } } }), /32 random bytes/);
});

test("a theft the service finds first shuts the watcher too, and getting the money out passes its brakes only then", async () => {
  const b = both("refuse", { brakes: { most: 1n }, rescueTo: (to) => to === SHOP }, { over: { recover: async () => void (await b.s.signer(agent, { whileShut: true }).signTypedData(pay(hash(50)))) } });
  await b.pass(30);
  await assert.rejects(b.s.signer(agent, { whileShut: true }).signTypedData(pay(hash(49))), OverLimit);
  b.w.leave(hash(1), THIEF, 9n, hash(66));
  b.w.clock.t += 60;
  await b.s.round();
  assert.ok(b.s.stopped() && b.out.stopped());
  assert.ok(b.store.ledger.knows(agent.address, hash(50) as Hex));
  // Only to where it belongs: whoever has taken the service over says "getting the money out" too
  await assert.rejects(b.s.signer(agent, { whileShut: true }).signTypedData({ ...pay(hash(51)), message: { ...pay(hash(51)).message, to: THIEF } }), OverLimit);
});

// ── What the reviewers found ────────────────────────────────────────────

/** What somebody can send who has the service's key. */
const say = (b: ReturnType<typeof both>, over: object, at = b.w.clock.t * 1000 + 500) => ask(b.at, "service", { at, upTo: at, notes: [], strict: true, wallets: [], ...over }, at) as Promise<{ refused: unknown[] }>;
const note = (to: string, value: string, more: object = {}) => ({ k: "typed", wallet: agent.address, contract: USDC, type: "TransferWithAuthorization", nonce: hash(900), to, value, ...more });

test("whoever has taken the service over can't say \"stop\" and then get money out past the watcher's brakes", async () => {
  const b = both("refuse", { brakes: { most: 5_000_000n }, rescueTo: (to) => to === SHOP });
  await b.pass(30);
  const a = await say(b, { stop: { at: b.w.clock.t, by: "dana", why: "planned maintenance" }, notes: [note(THIEF, "900000000", { shut: true }), note(SHOP, "900000000", { shut: true, nonce: hash(901) })] });
  assert.equal((a.refused[0] as { brake: string }).brake, "most");
  assert.equal(a.refused[1], null);
  b.w.leave(hash(1), THIEF, 900_000_000n, hash(900));
  await b.pass(3, { dead: true });
  assert.ok(b.kinds().includes("latched"));
});

test("a robbed wallet can be given up at the watcher: then it opens, and the thief can't shut it down with the old key", async () => {
  const fresh = privateKeyToAccount(generatePrivateKey()), mine = [{ address: agent.address as string }];
  const b = both("refuse", {}, { over: { books: false, wallets: () => mine, old: () => (mine[0]!.address === agent.address ? [] : [{ address: agent.address }]) } });
  await b.pass(30);
  b.w.leave(hash(1), THIEF, 9n, hash(66));
  await b.pass(3);
  assert.ok(b.out.stopped() && b.s.stopped());
  mine[0] = { address: fresh.address };
  await assert.rejects(orderAt(b, { do: "open", by: "dana" }), /order "retire"/);
  b.w.clock.t += 1;
  await orderAt(b, { do: "retire", by: "dana", wallets: "robbed" });
  b.w.clock.t += 1;
  await orderAt(b, { do: "open", by: "dana" });
  await b.s.open("dana");
  await say(b, { wallets: [{ address: agent.address }] }); // and the service can't bring it back
  for (let i = 2; i < 5; i++) {
    b.w.leave(hash(i), THIEF, 1n, hash(66 + i));
    await b.pass(3);
  }
  assert.deepEqual([b.out.stopped(), b.s.stopped()], [undefined, undefined]);
  await b.s.signer(fresh).signTypedData({ ...pay(hash(7)), message: { ...pay(hash(7)).message, from: fresh.address } });
});

test("a watcher with a new memory is told all wallets again", async () => {
  const b = both("refuse");
  await b.pass(4);
  assert.equal(b.out.status().wallets, 1);
  b.at.fetch = (async (url: string, init: RequestInit) => other.fetch(new Request(url, { ...init, signal: null }))) as unknown as typeof fetch;
  const store = openStore(join(mkdtempSync(join(tmpdir(), "outside-")), "o.db"), { now: () => b.w.clock.t });
  const other = createOutside({ key: KEY, whenUnreachable: "refuse", client: b.w.client as never, second: b.w.second as never, token: { address: USDC }, ledger: store.ledger, state: store.state, now: () => b.w.clock.t, log: () => {}, tell: () => {} });
  for (let i = 0; i < 3; i++) ((b.w.clock.t += 30), await b.s.beat());
  assert.equal(other.status().wallets, 1);
});

test("an outage in which nothing was signed uses up none of the service's own brakes", async () => {
  const b = both("refuse", {}, { over: { brakes: { day: 12_000_000n, newTo: { wait: 86_400, most: 12_000_000n } } } }), signer = b.s.signer(agent);
  await b.pass(4);
  b.line.cut = true;
  for (let i = 0; i < 10; i++) await assert.rejects(signer.signTypedData(pay(hash(100 + i))), /can't be reached/);
  const many = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => signer.signTypedData(pay(hash(200 + i)))));
  assert.ok(many.every((r) => r.status === "rejected")); // none of them waits for the next beat
  b.line.cut = false;
  await signer.signTypedData(pay(hash(1)));
  await signer.signTypedData(pay(hash(2)));
  await assert.rejects(signer.signTypedData(pay(hash(3))), OverLimit);
});

test("sign: what was signed in an outage counts for the minute and the hour it was signed in", async () => {
  const b = both("sign", { brakes: { perMinute: 5, hour: 80_000_000n } }), signer = b.s.signer(agent);
  await b.pass(30);
  b.line.cut = true;
  for (let i = 0; i < 20; i++) {
    b.w.clock.t += 600;
    await signer.signTypedData(pay(hash(100 + i)));
    b.w.leave(hash(300 + i), SHOP, 5_000_000n, hash(100 + i));
  }
  b.line.cut = false;
  await b.pass(6);
  assert.deepEqual([b.out.stopped(), b.out.status().waiting, b.kinds().includes("brake")], [undefined, 0, false]);
});

test("sign: what another process on the same database still has to say keeps the watcher from judging", async () => {
  const b = both("sign"), dead = b.w.make(), signer = dead.signer(agent);
  await b.pass(30);
  b.line.cut = true;
  await signer.signTypedData(pay(hash(1)));
  b.line.cut = false;
  b.w.leave(hash(101), SHOP, 5_000_000n, hash(1));
  await b.pass(3);
  assert.equal(b.out.stopped(), undefined);
  await dead.beat();
  await b.pass(2);
  assert.deepEqual([b.out.stopped(), b.out.status().waiting], [undefined, 0]);
});

test("sign: a pile too big for one word goes in several", async () => {
  const b = both("sign"), signer = b.s.signer(agent);
  await b.pass(4);
  b.line.cut = true;
  for (let i = 0; i < 60; i++) await signer.signTransaction({ ...plain, to: THIEF, nonce: i, data: `0x${"ab".repeat(6_000)}` });
  b.line.cut = false;
  await b.s.beat();
  assert.equal(b.store.ledger.numbers(agent.address, 0, 100), 60);
});

test("anybody can send a huge body, and only so much of it is read; nobody's word is believed without sense in it", async () => {
  const b = both("refuse");
  let sent = 0;
  const body = new ReadableStream({ pull: (c) => void ((sent += 65_536) > 2e8 ? c.close() : c.enqueue(new Uint8Array(65_536))) });
  const r = new Request(URL_, { method: "POST", body, duplex: "half", headers: { "x-selflatch-at": String(b.w.clock.t * 1000), "x-selflatch-as": "service", "x-selflatch-mac": "00".repeat(32) } } as RequestInit);
  assert.equal((await b.out.fetch(r)).status, 401);
  assert.ok(sent < 2e6, String(sent));
  await assert.rejects(ask(b.at, "service", { at: 9e15, upTo: 9e15, notes: [], strict: true, wallets: [] }, b.w.clock.t * 1000), /make no sense/);
  await assert.rejects(say(b, { upTo: "x" }), /make no sense/);
});

test("a decoy's signature asked of the watcher is a theft; and other contracts' payments said twice count once", async () => {
  const b = both("refuse", { brakes: { day: 20_000_000n, also: [SHOP] }, decoys: () => [{ address: THIEF }] });
  await b.pass(30);
  for (let i = 0; i < 8; i++) assert.deepEqual((await say(b, { notes: [note(addr(0x70), "9000000", { contract: SHOP, id: "1-a-1" })] })).refused, [null]);
  assert.equal(((await say(b, { notes: [note(addr(0x70), "19000000", { contract: SHOP, id: "1-a-1" })] })).refused[0] as { brake: string }).brake, "day");
  assert.equal(b.out.stopped(), undefined);
  await say(b, { notes: [note(SHOP, "1", { wallet: THIEF })] });
  assert.match(b.out.stopped()!.why, /decoy/);
});

test("a watcher that is created anew all the time still notices that it never sees the chain", async () => {
  const b = both("refuse");
  await b.pass(4);
  b.w.chain.down = true;
  for (let i = 0; i < 40; i++) {
    b.w.clock.t += 60;
    await b.make().round();
  }
  assert.equal(b.kinds().filter((k) => k === "blind").length, 1);
});

test("an older copy of the watcher's memory: it is said, and with `restored` nothing is made of what it forgot", async () => {
  const b = both("refuse");
  await b.pass(30);
  const old = b.store.state.get("guard-outside", "at")!;
  await b.s.signer(agent).signTypedData(pay(hash(1)));
  await b.pass(5);
  b.store.state.set("guard-outside", "at", old);
  await b.pass(1);
  assert.ok(b.kinds().includes("older"));
  const w = world({ over: { restored: 1_800_001_800 } }), s = w.make(); // the same for the service itself
  await w.pass(s, 10);
  w.leave(hash(2), SHOP, 5_000_000n, hash(5));
  await w.pass(s, 2);
  assert.deepEqual([s.stopped(), w.kinds()], [undefined, ["doubt"]]);
});

test("sign: what the watcher can't write down right now isn't lost, and the rest of the word is", async () => {
  let fail = false;
  const b = both("sign", { decoys: () => { if (fail) throw new Error("db connection lost"); return []; } }), signer = b.s.signer(agent);
  await b.pass(30);
  b.line.cut = true;
  await signer.signTypedData(pay(hash(1)));
  b.w.leave(hash(101), SHOP, 5_000_000n, hash(1));
  b.w.clock.t += 60;
  [b.line.cut, fail] = [false, true];
  await b.s.beat();
  await signer.signTypedData(pay(hash(2))); // it goes on without
  b.w.leave(hash(102), SHOP, 5_000_000n, hash(2));
  fail = false;
  await b.pass(4);
  assert.deepEqual([b.out.stopped(), b.s.stopped(), b.out.status().waiting], [undefined, undefined, 0]);
  assert.ok(b.store.ledger.knows(agent.address, hash(1)) && b.store.ledger.knows(agent.address, hash(2)));
});

test("refuse: the watcher can't write it down, so it isn't signed", async () => {
  const b = both("refuse", { decoys: () => Promise.reject(new Error("db connection lost")) });
  await assert.rejects(b.s.signer(agent).signTypedData(pay(hash(1))), /couldn't write it down \(db connection lost\); nothing was signed/);
});

test("sign: what a process that died had still to say is said by another one, and a thief isn't waited for", async () => {
  const b = both("sign"), dead = b.w.make();
  await b.pass(30);
  b.line.cut = true;
  await dead.signer(agent).signTypedData(pay(hash(1)));
  b.line.cut = false;
  await b.pass(2);
  assert.ok(b.store.ledger.knows(agent.address, hash(1)));
  b.w.leave(hash(200), THIEF, 20_000_000n, hash(600));
  await b.pass(3);
  assert.ok(b.out.stopped());
});

test("refuse: everything is shut and the watcher can't be reached: the money gets out all the same, and the watcher hears of it later", async () => {
  const b = both("refuse", {}, { over: { recover: async () => void (await b.s.signer(agent, { whileShut: true }).signTypedData(pay(hash(50)))) } });
  await b.pass(30);
  b.line.cut = true;
  await assert.rejects(b.s.signer(agent, { whileShut: true }).signTypedData(pay(hash(49))), /can't be reached/); // open: a refund isn't worth a false alarm there
  b.w.leave(hash(1), THIEF, 9n, hash(66));
  await b.pass(3);
  assert.ok(b.s.stopped() && b.w.kinds().every((k) => k !== "recover-failed"));
  b.line.cut = false;
  await b.pass(1);
  assert.ok(b.store.ledger.knows(agent.address, hash(50)));
});

test("sign: an outage of ten hours with payments up to the brakes is no theft, by one process or two", async () => {
  const rules = { perMinute: 5, hour: 100_000_000n }, b = both("sign", { brakes: rules }, { over: { brakes: rules } }), two = b.w.make();
  await b.pass(30);
  b.line.cut = true;
  for (let i = 0; i < 150; i++) {
    b.w.clock.t += 240;
    await (i % 3 ? b.s : two).signer(agent).signTypedData(pay(hash(1000 + i)));
    b.w.leave(hash(5000 + i), SHOP, 5_000_000n, hash(1000 + i));
  }
  b.line.cut = false;
  await b.pass(10);
  assert.deepEqual([b.out.stopped(), b.s.stopped(), b.w.logs.filter((l) => /wouldn't have let/.test(l))], [undefined, undefined, []]);
});

test("sign: whoever has taken the service over gets twice a day's limit past the watcher by dating it back, and no more", async () => {
  const b = both("sign", { brakes: { day: 100_000_000n } });
  await b.pass(30);
  b.w.clock.t += 20 * 3_600;
  const now = b.w.clock.t, at = now * 1000 + 500;
  const a = await ask<{ refused: unknown[] }>(b.at, "service", { at, upTo: at, strict: false, wallets: [], notes: Array.from({ length: 10 }, (_, i) => ({ k: "typed", wallet: agent.address, contract: USDC, type: "TransferWithAuthorization", nonce: hash(900 + i), to: THIEF, value: "100000000", at: (now - i * 7_200) * 1000 })) }, at);
  assert.equal(a.refused.filter((r) => !r).length, 2);
  assert.ok(b.kinds().includes("brake"));
});

test("refuse: an answer that got lost is asked for once more, and counts once", async () => {
  const b = both("refuse", { brakes: { day: 10_000_000n } });
  await b.pass(4);
  let lost = 1;
  b.line.change = async (r) => { if (lost-- > 0) throw new Error("timeout"); return r; };
  await b.s.signer(agent).signTypedData(pay(hash(1)));
  await b.s.signer(agent).signTypedData(pay(hash(2)));
  await assert.rejects(b.s.signer(agent).signTypedData(pay(hash(3))), OverLimit);
});

test("sign: a service whose clock is a minute ahead doesn't answer for what it can't know yet", async () => {
  const clock = { t: 1_800_000_000 }, b = both("sign", {}, { clock, over: { now: () => clock.t + 60 } }), two = b.w.make();
  await b.pass(30);
  b.line.cut = true;
  await two.signer(agent).signTypedData(pay(hash(1)));
  b.line.cut = false;
  clock.t += 5;
  b.w.leave(hash(101), SHOP, 5_000_000n, hash(1));
  clock.t += 25;
  await b.s.beat();
  await b.out.round();
  assert.equal(b.out.stopped(), undefined);
});

test("sign: a service that speaks but never says what it signed is as good as silent", async () => {
  const b = both("sign");
  await b.pass(30);
  const upTo = b.w.clock.t * 1000;
  for (let i = 0; i < 10; i++) {
    b.w.clock.t += 60;
    const at = b.w.clock.t * 1000 + 5;
    await ask(b.at, "service", { at, upTo, strict: false, wallets: [], notes: [] }, at);
    await b.out.round();
  }
  assert.deepEqual(b.kinds(), ["silent"]);
  await b.pass(2);
  assert.deepEqual(b.kinds(), ["silent", "speaks-again"]);
});

test("sign: the watcher looks before it could write a payment down: it isn't a theft yet", async () => {
  let fail = false;
  const b = both("sign", { decoys: () => { if (fail) throw new Error("db connection lost"); return []; } });
  await b.pass(30);
  fail = true;
  await b.s.signer(agent).signTypedData(pay(hash(1)));
  b.w.leave(hash(101), SHOP, 5_000_000n, hash(1));
  b.w.clock.t += 40;
  await b.s.beat();
  fail = false; // its own look at the decoys works
  b.w.clock.t += 25;
  await b.out.round();
  assert.equal(b.out.stopped(), undefined);
  await b.pass(3);
  assert.deepEqual([b.out.stopped(), b.out.status().waiting], [undefined, 0]);
});

test("sign: a busy database when the watcher has answered: the signature goes out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "busy-")), store = openStore(join(dir, "s.db"));
  let busy = true;
  const b = both("sign", {}, { over: { state: { ...store.state, delete: (space, key) => { if (busy && space === "guard-outbox") throw new Error("database is locked"); store.state.delete(space, key); } } } });
  await b.s.signer(agent).signTypedData(pay(hash(1)));
  busy = false;
  await b.pass(3);
  assert.deepEqual([b.out.stopped(), store.state.keys("guard-outbox").length], [undefined, 0]); // it was said once more
});

test("sign: many signatures at once while the watcher can't be reached: none waits for it", async () => {
  const b = both("sign"), signer = b.s.signer(agent);
  await b.pass(2);
  b.line.cut = true;
  const all = Promise.all(Array.from({ length: 12 }, (_, i) => signer.signTypedData(pay(hash(200 + i)))));
  assert.equal(await Promise.race([all.then((x) => x.length), new Promise((r) => setTimeout(r, 2_000, "hangs").unref())]), 12);
  b.line.cut = false;
  await b.pass(1);
  for (let i = 0; i < 12; i++) assert.ok(b.store.ledger.knows(agent.address, hash(200 + i)), String(i));
});

test("where the stolen money went is in the log in full, also when only a phone is told", async () => {
  const lines: string[] = [], b = both("refuse", { log: (l) => void lines.push(l) });
  await b.pass(30);
  b.w.leave(hash(101), THIEF, 5_000_000n, hash(66));
  await b.pass(2);
  b.w.leave(hash(102), addr(0xc0), 5_000_000n, undefined, THIEF);
  await b.pass(4);
  assert.ok(b.kinds().includes("moved"));
  assert.ok(lines.some((l) => l.includes(addr(0xc0)) && l.includes(hash(102))));
});

test("a transaction that gives a wallet to a contract (EIP-7702): another person's may be carried, one of ours isn't taken into the list", async () => {
  const b = both("refuse", { brakes: { calls: true } }), other = privateKeyToAccount(generatePrivateKey()), to = { address: THIEF, chainId: 8453, nonce: 0 };
  const carry = async (who: typeof other) => b.s.signer(agent).signTransaction({ ...plain, type: "eip7702", to: SHOP, data: "0x", authorizationList: [await who.signAuthorization(to)] } as never);
  await b.pass(1);
  assert.ok(await carry(other));
  await assert.rejects(carry(agent), /is given to a contract/);
});
