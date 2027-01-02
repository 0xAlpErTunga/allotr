// Mistakes in how it is put in: a wrong address, a node of another network, a service that is only woken now and then. Each would leave a service
// without protection and say nothing, so each has to be said.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createSelflatch } from "../src/index.ts";
import { AREAS, changeLatch, latchReader } from "../src/latch.ts";
import { createOutside } from "../src/outside.ts";
import { openStore } from "../src/sqlite.ts";
import { addr, agent, hash, pay, plain, SHOP, T0, THIEF, USDC, world } from "./world.ts";

test("a token that isn't there, or a node of another network: it says that it sees nothing", async () => {
  for (const wrong of ["token", "network", "second"]) {
    const w = world();
    if (wrong === "token") w.chain.token = 2n ** 256n - 1n; // what the program says where balanceOf fails
    if (wrong === "network") w.chain.id = 84532;
    if (wrong === "second") w.chain.secondId = 84532;
    const s = w.make();
    await w.pass(s, 30);
    assert.deepEqual(w.kinds(), ["blind"], wrong);
    assert.match(s.status().chain.error!, { token: /there is no token at/, network: /is on chain 84532, not on 8453/, second: /the second node is on chain 84532/ }[wrong]!);
  }
});

test("a node that doesn't say at first which network it is of is asked again", async () => {
  const w = world(), s = w.make(), says = w.client.getChainId;
  w.chain.id = 84532;
  w.client.getChainId = async () => { throw new Error("busy"); };
  await w.pass(s, 10);
  assert.deepEqual([w.kinds(), s.status().chain.error], [[], undefined]);
  w.client.getChainId = says;
  await w.pass(s, 2);
  assert.match(s.status().chain.error!, /is on chain 84532/);
});

test("a disk that is full for days: a theft on the last of them is found, and meanwhile it says that it can't see everything", async () => {
  const store = openStore(join(mkdtempSync(join(tmpdir(), "selflatch-")), "s.db"));
  let full = false;
  const w = world({ over: { chunk: 50n, state: { ...store.state, set: (...a) => { if (full) throw new Error("database or disk is full"); store.state.set(...a); } } } }), s = w.make();
  await w.pass(s, 30);
  full = true;
  await w.pass(s, 4 * 24 * 60);
  assert.ok(w.kinds().includes("blind"));
  w.leave(hash(1), THIEF, 900n, hash(66));
  await w.pass(s, 2);
  assert.ok(s.stopped());
});

test("a second node that never heard of the payments of this service: said by the daily look", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 30);
  await s.signer(agent).signTypedData(pay(hash(70)) as never);
  w.leave(hash(1), SHOP, 5_000_000n, hash(70));
  w.chain.secondKnows = false;
  await w.pass(s, 120);
  assert.ok(!s.stopped());
  assert.ok(w.told.some((t) => t.kind === "blind" && t.what === "test" && /the second node doesn't know/.test(t.error)));
});

test("signs for another token than the one it watches, or with nobody looking: in the log, once", async () => {
  const w = world(), s = w.make(), other = { ...pay(hash(7)), domain: { ...pay(hash(7)).domain, verifyingContract: addr(0xe0c) } };
  for (let i = 0; i < 2; i++) await s.signer(agent).signTypedData(other as never);
  assert.equal(w.logs.filter((l) => /signs transfers of the token/.test(l)).length, 1);
  assert.ok(!w.logs.some((l) => /nobody has looked/.test(l)));
  w.clock.t += 3_500;
  for (let i = 0; i < 2; i++) await s.signer(agent).signTypedData(pay(hash(8 + i)) as never);
  assert.equal(w.logs.filter((l) => /nobody has looked at the chain yet: was start\(\) called/.test(l)).length, 1);
  assert.deepEqual(w.kinds(), ["setup"]);
  w.logs.length = 0;
  await s.round();
  w.clock.t += 3_500;
  const again = w.make(), first = again.round(); // one that has just been started is looking already
  await again.signer(agent).signTypedData(pay(hash(10)) as never);
  await first;
  assert.ok(!w.logs.some((l) => /nobody has looked/.test(l)));
});

test("only woken now and then: it says that nothing counts yet, and with a longer gap it does", async () => {
  const w = world({ over: {} });
  for (let i = 0; i < 30; i++) (await w.make().round(), (w.clock.t += 600));
  assert.ok(w.told.some((t) => t.kind === "blind" && /started again and again/.test(t.error)));
  const often = world(); // started over twice, hours apart: that is ordinary
  for (let i = 0; i < 2; i++) (await often.pass(often.make(), 300), (often.clock.t += 600));
  await often.make().round();
  assert.deepEqual(often.kinds(), []);
  const gap = world({ over: { limits: { gap: 1_200 } } });
  for (let i = 0; i < 30; i++) (await gap.make().round(), (gap.clock.t += 600));
  assert.deepEqual(gap.kinds(), []);
  gap.leave(hash(1), THIEF, 5n, hash(66));
  const s = gap.make();
  await s.round();
  gap.clock.t += 600;
  await s.round();
  assert.ok(s.stopped());
});

test("a pause while the second node is being asked about a theft doesn't make it less of one", async () => {
  const w = world(), s = w.make();
  await w.pass(s, 40);
  w.chain.secondKnows = false;
  w.leave(hash(1), THIEF, 5n, hash(66));
  await w.pass(s, 2);
  w.clock.t += 600;
  w.chain.secondKnows = true;
  const again = w.make();
  await w.pass(again, 2);
  assert.ok(again.stopped());
});

test("a pause after an older copy was put back doesn't shorten the time it only tells", async () => {
  const w = world({ over: { restored: T0 } });
  w.store.state.set("guard", "longest", "86400");
  const s = w.make();
  await w.pass(s, 60);
  w.clock.t += 400;
  const again = w.make();
  await w.pass(again, 60);
  w.leave(hash(1), SHOP, 5_000_000n, hash(99)); // signed after the copy was made
  await w.pass(again, 10);
  assert.ok(!again.stopped());
});

test("a decoy that wallets() gives too counts at once all the same", async () => {
  const D = addr(0xdec0), w = world({ over: { wallets: () => [{ address: agent.address }, { address: D }], decoys: () => [{ address: D }] } }), s = w.make();
  await w.pass(s, 4);
  w.leave(hash(1), THIEF, 5n, undefined, D);
  await w.pass(s, 4);
  assert.match(s.stopped()!.why, /^the decoy/);
});

test("the latch can't be written: one alarm for the first theft, and a person is called when the money can't be got out", async () => {
  const w = world({ over: { recover: async () => { throw new Error("no"); } } }), s = w.make();
  await w.pass(s, 30);
  mkdirSync(w.file);
  for (let i = 1; i <= 12; i++) (w.leave(hash(i), THIEF, 5n, hash(600 + i)), await w.pass(s, 2), (w.clock.t += 600));
  assert.equal(w.kinds().filter((k) => k === "latched").length, 1);
  assert.deepEqual(w.told.flatMap((t) => (t.kind === "recover-failed" ? [t.last] : [])), [false, true]);
});

test("a latch that is a link: whoever reads what it points to sees the stop", () => {
  const dir = mkdtempSync(join(tmpdir(), "selflatch-")), real = join(dir, "shared", "latch.json"), link = join(dir, "latch.json");
  mkdirSync(join(dir, "shared"));
  writeFileSync(real, '{"stops":{}}');
  symlinkSync(real, link);
  const s = world({ over: { file: link } }).make();
  s.stop("ann", "a try");
  assert.ok(latchReader(real, AREAS, { everyMs: 0 }).stopped("all"));
});

test("an old() that fails doesn't keep a payment from being signed", async () => {
  const w = world({ over: { old: () => { throw new Error("database is locked"); } } });
  assert.match(await w.make().signer(agent).signTypedData(pay(hash(1)) as never), /^0x/);
});

test("two tokens on one chain: the signers inside each other, and neither takes the other's transactions for a theft", async () => {
  const w = world(), a = w.make(), b = createSelflatch({
    client: w.client as never, second: w.second as never, token: { address: addr(0xe0c), symbol: "EURC" }, wallets: () => [{ address: agent.address }], file: join(w.dir, "b.json"), ...openStore(join(w.dir, "b.db"), { now: () => w.clock.t }),
    now: () => w.clock.t, log: () => {}, tell: () => {},
  });
  const both = async (rounds: number) => { for (let i = 0; i < rounds; i++) ((w.clock.t += 120), await a.round(), await b.round()); };
  await both(15);
  await b.signer(a.signer(agent)).signTransaction({ ...plain, nonce: 0 } as never);
  w.chain.number = 1;
  await both(3);
  assert.deepEqual([a.stopped(), b.stopped()], [undefined, undefined]);
  await a.signer(agent).signTransaction({ ...plain, nonce: 1, chainId: 1 } as never); // for another chain: it explains nothing here
  w.chain.number = 2;
  await both(3);
  assert.ok(a.stopped() && b.stopped());
});

test("several processes that open the same new store, or one from 0.1.0, at the same moment", async () => {
  for (const old of [false, true]) {
    const path = join(mkdtempSync(join(tmpdir(), "selflatch-")), "s.db");
    if (old) {
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE selflatch_signed (wallet TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, paid TEXT, PRIMARY KEY (wallet, what)) WITHOUT ROWID");
      db.close();
    }
    const at = Date.now() + 700;
    const ends = await Promise.all(Array.from({ length: 6 }, () => new Promise((done) => spawn(process.execPath, ["--input-type=module", "-e", `import { openStore } from ${JSON.stringify(new URL("../src/sqlite.ts", import.meta.url).href)}; while (Date.now() < ${at}); openStore(${JSON.stringify(path)}).ledger.sent("0x1", "0x2", 3);`], { stdio: ["ignore", "ignore", "inherit"] }).on("exit", done))));
    assert.deepEqual(ends, Array(6).fill(0));
  }
});

test("a service of another user stops too: the file can be read by everybody, and one that can't be read counts as stopped", () => {
  const dir = mkdtempSync(join(tmpdir(), "latch-")), file = join(dir, "latch.json");
  const before = latchReader(file, AREAS, { everyMs: 0 });
  assert.equal(before.stopped("all"), undefined);
  changeLatch(file, AREAS, (s) => ({ stops: { ...s.stops, all: { at: 1, by: "x", why: "y" } } }), 0o644);
  assert.equal(statSync(file).mode & 0o444, 0o444);
  assert.equal(before.stopped("all")?.by, "x");
  rmSync(file);
  assert.equal(before.stopped("all"), undefined);
  mkdirSync(file); // can't be read, as when it belongs to somebody else
  assert.ok(before.stopped("all"));
  rmSync(file, { recursive: true });
  assert.equal(before.stopped("all"), undefined); // and not for ever
  const umask = process.umask(0o077);
  changeLatch(file, AREAS, () => ({ stops: {} }), 0o644);
  process.umask(umask);
  assert.deepEqual([before.stopped("all"), statSync(file).mode & 0o777], [undefined, 0o644]);
  rmSync(file);
  mkdirSync(file);
  const w = world();
  w.make().stop("x", "y");
  assert.equal(statSync(w.file).mode & 0o777, 0o644); // as createSelflatch writes it
  assert.ok(before.stopped("all")); // it said that nothing is stopped; now it says something nobody can read
});

test("the watcher of the example outlives whatever anybody sends it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "example-")), port = 20_000 + Math.floor(Math.random() * 20_000);
  const code = readFileSync(new URL("../example/outside-node.ts", import.meta.url), "utf8").replace(/"selflatch\/(\w+)"/g, (_, n) => JSON.stringify(new URL(`../src/${n}.ts`, import.meta.url).href)).replace("/data/outside.db", join(dir, "o.db"));
  const file = fileURLToPath(new URL(`../example/zz-${process.pid}.ts`, import.meta.url)); // beside the original, so that it finds viem
  writeFileSync(file, code);
  const p = spawn(process.execPath, [file], { env: { ...process.env, PORT: String(port), RPC_URL: "http://127.0.0.1:1", SECOND_RPC_URL: "http://127.0.0.1:1", OUTSIDE_KEY: "11".repeat(32), OWNER_KEY: "22".repeat(32), COLD_WALLET: addr(1), NTFY_TOPIC: "x" }, stdio: "ignore" });
  t.after(() => (p.kill(), rmSync(file, { force: true })));
  const send = (text: string) => new Promise<string>((done) => {
    const c = connect(port, "127.0.0.1", () => c.end(text));
    let got = "";
    c.on("data", (d) => (got += d)).on("error", () => done("no")).on("close", () => done(got));
  });
  for (let i = 0; i < 100 && (await send("GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n")) === "no"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(await send("GET / HTTP/1.1\r\nhost: x\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx"), /^HTTP\/1.1 405/);
  await send("TRACE / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
  await send("POST / HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\nabc");
  assert.match(await send("POST / HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"), /^HTTP\/1.1 401/);
  assert.equal(p.exitCode, null);
});

test("a canary that wallets() gives too: its drill stops nothing", async () => {
  const w = world({ over: { canary: { wallet: agent.address, every: 86_400 } } }), s = w.make();
  await s.round();
  assert.equal(w.logs.filter((l) => /gives the canary/.test(l)).length, 1);
  w.clock.t += 7_200;
  w.leave(hash(9), THIEF, 1n, hash(66));
  w.clock.t += 120;
  await s.round();
  assert.equal(s.stopped(), undefined);
});

test("how it is set up leaves somebody unprotected: that is told, and not only written to the log", async () => {
  const none = world({ over: { wallets: () => [] } }), s = none.make();
  await none.pass(s, 6);
  assert.deepEqual(none.told.map((t) => t.kind === "setup" && /gives no wallet/.test(t.what)), [true]);

  const odd = world({ over: { wallets: () => [1n, { address: "0x12" }, { address: agent.address }] as never, old: () => [undefined] as never } }), o = odd.make();
  await o.signer(agent).signTypedData(pay(hash(1)));
  await odd.pass(o, 6);
  assert.deepEqual([odd.kinds(), o.status().chain.ok], [["setup", "setup"], odd.clock.t]); // wallets() and old(), each once, and the round goes on
  assert.ok(odd.told.some((t) => t.kind === "setup" && /gives 2 of 3 that are no wallets, the first in place 1/.test(t.what)));
  assert.ok(!JSON.stringify([odd.told, odd.logs]).includes("0x12\"")); // what stands there may be a key
  odd.clock.t += 3_600;
  odd.leave(hash(50), THIEF);
  await odd.pass(o, 8);
  assert.ok(o.stopped()); // the one that is right was watched all the time

  const broken = world(), b = broken.make(), get = broken.store.state.get;
  broken.store.state.get = () => { throw new Error("database disk image is malformed"); };
  await broken.pass(b, 60);
  assert.deepEqual(broken.kinds(), ["blind"]); // its own memory can't be read: told like any other outage
  broken.store.state.get = get;

  const dead = world(), d = dead.make();
  dead.chain.down = true;
  await dead.pass(d, 6);
  assert.deepEqual([dead.kinds(), d.status().chain.ok], [["blind"], 0]); // it has never worked: nobody waits twenty minutes for that
});

test("a name that doesn't exist, or a choice nobody made, is refused at once: whoever writes brakes: { daily } believes in a limit that isn't there", () => {
  const say = (over: object) => () => world({ over: over as never }).make();
  assert.throws(say({ brakes: { daily: 5n } }), /there is no brakes\.daily/);
  assert.throws(say({ brakes: { newTo: { wait: 60 } } }), /newTo needs both/);
  assert.throws(say({ limits: { quite: 5 } }), /there is no limits\.quite/);
  assert.throws(say({ tell: undefined }), /tell is missing/);
  assert.throws(say({ outside: { url: "https://w", key: "ab".repeat(32) } }), /whenUnreachable must be/);
  assert.throws(() => createOutside({ key: "ab".repeat(32), whenUnreachable: "sign", token: { address: USDC } } as never), /whenSilent: "stop" or "tell"/);
});
