// The spending history's encryption (src/history-seal.ts), the way from a readable database to an encrypted one and back, and looking at it
// by command (src/history-look.ts).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getAddress, type Address } from "viem";
import { backupName, runBackup } from "../src/backup.ts";
import { lookAt, lookLines, recordLines } from "../src/history-look.ts";
import { forgetReadable, HistoryKeyError, HistorySeal, historyState } from "../src/history-seal.ts";
import { SignerClient } from "../src/remote-signer.ts";
import { openMcpDatabase } from "../src/sqlite.ts";
import { payerKey, payerMark } from "@allotrxyz/shared/payer-mark";
import { DiscoveryStore } from "@allotrxyz/facilitator-app/discovery";
import { localSigner, SERVER_KEY } from "../../signer/test/local.ts";

const K1 = "11".repeat(32), K2 = "22".repeat(32), NOW = 1_800_000_000;
const SHOP = getAddress("0x00000000000000000000000000000000000ca5e1");
const SECRETS = ["secret-shop", "researcher-zebra", "0xfeed01", "quarterly plan", SHOP, SHOP.toLowerCase(), "why i bought", "body-words", "reported-words", "task words"];
const file = () => join(mkdtempSync(join(tmpdir(), "seal-")), "mcp.db");
const open = (path: string, key?: string | HistorySeal) => openMcpDatabase(path, { now: () => NOW, ...(key ? { history: typeof key === "string" ? new HistorySeal({ key }) : key } : {}) });

/** One account with something in every place where the history leaves a trace. */
async function fill(path: string, key?: string) {
  const db = open(path, key), id = db.accounts.create({ id: "acc-1", email: "a@test.com" }).id, s = db.storesFor(id);
  const url = "https://api.secret-shop.com/v1/data";
  for (let i = 0; i < 5; i++) s.history.add({ kind: "payment", at: NOW - 100 + i, amount: 1_000n, taskId: 1, agent: "researcher-zebra", url, payTo: SHOP, tx: `0xfeed01${i}` });
  s.history.add({ kind: "topup", at: NOW - 200, amount: 9_000n, source: "spend:4" });
  s.book.saveTask({ id: 1, title: "quarterly plan", budget: 5n, createdAt: NOW } as never, 1);
  s.book.saveAllocation(1, { agent: "researcher-zebra", allocated: 5n, spent: 1n, pending: 0n });
  s.approvals.save({ id: 1, agent: "researcher-zebra", url, amount: 5n, reason: "why i bought", status: "pending", createdAt: NOW, payTo: SHOP, method: "POST", sent: "0xabc", body: "body-words" } as never);
  s.pending.set("e1", { agent: "researcher-zebra", taskId: 1, amount: 5n });
  await s.ledger.save([{ id: "e1", status: "reserved", createdAt: NOW, url, payTo: SHOP } as never]);
  await s.blocklist.save([{ kind: "host", value: "api.secret-shop.com", strikes: [{ at: NOW, reason: "r", evidence: { url, nonce: "0x1" } }] } as never]);
  s.kv.set("unlocked", "api.secret-shop.com", "1");
  s.kv.set("seller-ok", `https://api.secret-shop.com ${SHOP}`, "1");
  s.kv.set("anomaly", "state", JSON.stringify({ agent: "researcher-zebra" }));
  s.kv.set("task-title", "1", "task words");
  const reports = db.buyerReports();
  reports.add(id, s.history.list({ kind: "payment" })[0]!.id, "wrong", "reported-words");
  return { db, s, id };
}
type Opened = ReturnType<typeof open>;
async function all(db: Opened) {
  const s = db.storesFor("acc-1");
  return {
    history: s.history.list(), facets: s.history.facets(), sum: s.history.summary({ host: "SECRET-shop", agent: "researcher-zebra" }), spending: s.history.spending({ edges: [0, NOW + 1] }), from: s.history.boughtFrom(SHOP, { until: NOW, atLeast: 1n }),
    book: s.book.load(), approvals: s.approvals.load(), pending: s.pending.load(), ledger: await s.ledger.load(), blocklist: await s.blocklist.load(),
    kv: [s.kv.keys("unlocked"), s.kv.keys("seller-ok"), s.kv.get("unlocked", "api.secret-shop.com"), s.kv.get("anomaly", "state"), s.kv.get("task-title", "1")], reports: db.buyerReports().list(),
  };
}
/** Everything the database has on the disk, as a thief would search it. */
const onDisk = (path: string) => readdirSync(join(path, "..")).map((f) => readFileSync(join(path, "..", f)).toString("latin1")).join("\n").toLowerCase();
const found = (text: string) => SECRETS.filter((w) => text.includes(w.toLowerCase()));

/** What the script says about a database, without a key. */
const stateOf = (path: string) => {
  const raw = new DatabaseSync(path, { readOnly: true }), s = historyState(raw);
  raw.close();
  return s;
};

test("sealed and opened: the same text again is the same, another account's or kind's isn't, lengths are rounded", () => {
  const seal = new HistorySeal({ key: K1, log: () => {} }), a = seal.seal("a", "url", "https://x.com/");
  assert.equal(seal.seal("a", "url", "https://x.com/"), a);
  assert.notEqual(seal.seal("b", "url", "https://x.com/"), a);
  assert.notEqual(seal.seal("a", "text", "https://x.com/"), a);
  assert.equal(seal.seal("a", "url", "https://another-long-address.example.com/").length, a.length);
  for (const t of ["", "x", "€ş 日本", "h1:fake", "a".repeat(63), "b".repeat(64), "c\u0080".repeat(500)]) assert.equal(seal.open("a", "text", seal.seal("a", "text", t)), t);
  for (const t of ["", "0x", "0xab", `0x${"cd".repeat(19)}`, `0x${"cd".repeat(21)}`, "0xabc", "0xABCD", `0x${"ab".repeat(32)}`, "5KtP…solana", "\u0001"]) assert.equal(seal.open("a", "tx", seal.seal("a", "tx", t)), t);
  assert.equal(seal.seal("a", "agent", "x").length, seal.seal("a", "agent", "a-longer-name-of-a-sub-agent").length);
  assert.equal(seal.open("a", "payTo", seal.seal("a", "payTo", SHOP.toLowerCase())), SHOP);
  assert.equal(seal.seal("a", "payTo", SHOP.toLowerCase()), seal.seal("a", "payTo", SHOP));
  assert.equal(seal.open("a", "url", "https://old.com/"), "https://old.com/", "what was never sealed is read as it is");
});

test("a value put into another account's row, or changed, doesn't open; the log says so once", () => {
  const lines: string[] = [], seal = new HistorySeal({ key: K1, log: (l) => lines.push(l) }), a = seal.seal("a", "url", "https://x.com/");
  assert.equal(seal.open("b", "url", a), "unreadable");
  assert.equal(seal.open("a", "agent", a), "unreadable");
  assert.equal(seal.open("a", "url", a.slice(0, 50) + (a[50] === "A" ? "B" : "A") + a.slice(51)), "unreadable");
  assert.equal(new HistorySeal({ key: K2, log: () => {} }).open("a", "url", a), "unreadable");
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes("x.com"));
  assert.throws(() => new HistorySeal({ key: "abc" }), HistoryKeyError);
  assert.equal(HistorySeal.fromEnv({}), undefined);
});

test("a readable database is encrypted when it's opened with a key: everything reads the same, and nothing of it is left on the disk or in a backup", async () => {
  const path = file(), first = await fill(path), before = await all(first.db);
  assert.ok(before.history.length === 6 && before.reports.length === 1 && before.sum.count === 5 && before.from.length === 1);
  first.db.close();
  assert.ok(found(onDisk(path)).length >= 8);
  const before0 = stateOf(path);
  assert.ok(before0.encrypted === 0 && before0.readable > 10 && !before0.due);
  const db = open(path, K1);
  assert.deepEqual(stateOf(path), { encrypted: before0.readable, readable: 0, due: true });
  assert.ok(db.history.brought.changed > 10 && db.history.seal.on && db.history.sealed() && db.history.sealedAt() === NOW);
  assert.deepEqual(await all(db), before);
  assert.ok(db.history.cleaningDue());
  assert.equal(db.history.forgetReadable(), "done");
  assert.equal(db.history.cleaningDue(), false);
  const copy = join(mkdtempSync(join(tmpdir(), "seal-")), "copy.db");
  db.backup(copy);
  assert.deepEqual(found(onDisk(path)), []);
  assert.deepEqual(found(onDisk(copy)), []);
  db.close();
  const again = open(path, K1);
  assert.equal(again.history.brought.changed, 0);
  assert.deepEqual(await all(again), before);
  again.close();
});

test("written with a key from the start: nothing readable ever reaches the disk, and what is readable is what the limits need", async () => {
  const path = file(), { db } = await fill(path, K1);
  assert.deepEqual(found(onDisk(path)), []);
  const raw = new DatabaseSync(path, { readOnly: true });
  assert.equal((raw.prepare("SELECT SUM(CAST(amount AS INTEGER)) AS n FROM history WHERE kind = 'payment' AND at > ?").get(NOW - 1000) as { n: number }).n, 5_000);
  raw.close();
  db.close();
});

test("lines an older version wrote in between are encrypted at the next start; the same setting written twice stays one", async () => {
  const path = file();
  (await fill(path, K1)).db.close();
  const old = open(path), s = old.storesFor("acc-1"); // an older version knows nothing of the key
  s.history.add({ kind: "payment", at: NOW, amount: 1n, url: "https://secret-shop.com/later", payTo: SHOP, tx: "0xfeed019" });
  s.kv.set("unlocked", "api.secret-shop.com", "1");
  old.close();
  const db = open(path, K1);
  assert.equal(db.history.brought.changed, 2);
  assert.equal(db.storesFor("acc-1").history.list()[0]!.url, "https://secret-shop.com/later");
  assert.deepEqual(db.storesFor("acc-1").kv.keys("unlocked"), ["api.secret-shop.com"]);
  db.close();
});

test("another key is refused before anything is touched; a changed one takes everything over, also after a stop in the middle", async () => {
  const path = file(), first = await fill(path, K1), before = await all(first.db);
  first.db.close();
  assert.throws(() => open(path, K2), HistoryKeyError);
  assert.deepEqual(await (async () => { const d = open(path, K1), x = await all(d); d.close(); return x; })(), before);
  // Stopped after a few lines: some have the new key, some the old one
  const both = new HistorySeal({ key: K2, old: K1 }), raw = new DatabaseSync(path);
  raw.prepare("UPDATE kv SET value = ? WHERE ns = 'meta' AND key = 'history-key'").run(JSON.stringify({ marks: [new HistorySeal({ key: K1 }).mark, both.mark], at: 0 }));
  const r = raw.prepare("SELECT seq, url FROM history WHERE url IS NOT NULL LIMIT 1").get() as { seq: number; url: string };
  raw.prepare("UPDATE history SET url = ? WHERE seq = ?").run(both.seal("acc-1", "url", both.open("acc-1", "url", r.url)), r.seq);
  raw.close();
  assert.throws(() => open(path, K1), HistoryKeyError, "half of it has the new key");
  assert.throws(() => open(path, K2), HistoryKeyError, "half of it has the old one");
  const db = open(path, both);
  assert.deepEqual(await all(db), before);
  db.close();
  const last = open(path, K2);
  assert.equal(last.history.brought.changed, 0);
  assert.deepEqual(await all(last), before);
  last.close();
});

test("lines that were deleted before the encryption are still due to be cleaned out after a restart, and a full disk isn't made fuller", async () => {
  const path = file();
  (await fill(path)).db.close();
  const raw = new DatabaseSync(path), put = raw.prepare("INSERT INTO ledger (account, id, status, created_at, data) VALUES ('acc-1', ?, 'spent', 1, ?)");
  for (let i = 0; i < 500; i++) put.run(`old-${i}`, JSON.stringify({ url: `https://secret-shop.com/${i}` }));
  raw.exec("DELETE FROM ledger WHERE id LIKE 'old-%'");
  raw.close();
  open(path, K1).close(); // stopped before it was cleaned
  assert.ok(onDisk(path).includes("secret-shop"));
  const db = open(path, K1);
  assert.ok(db.history.brought.changed === 0 && db.history.cleaningDue());
  const other = new DatabaseSync(path);
  assert.equal(forgetReadable(other, () => 1e6), "no room");
  other.exec("BEGIN; SELECT COUNT(*) FROM history;");
  db.storesFor("acc-1").kv.set("x", "y", "z");
  assert.equal(db.history.forgetReadable(), "busy");
  assert.ok(db.history.cleaningDue());
  other.exec("COMMIT");
  assert.equal(db.history.forgetReadable(), "done");
  other.close();
  assert.deepEqual(found(onDisk(path)), []);
  db.close();
  const last = open(path, K1);
  assert.equal(last.history.cleaningDue(), false);
  last.close();
});

test("a changed key doesn't make the encrypted backups count as readable, and a line that doesn't open is left as it was", async () => {
  const path = file();
  (await fill(path, K1)).db.close();
  const raw = new DatabaseSync(path), bad = new HistorySeal({ key: "33".repeat(32) }).seal("acc-1", "record", "{}");
  raw.prepare("INSERT INTO ledger (account, id, status, created_at, data) VALUES ('acc-1', 'bad', 'spent', 1, ?)").run(bad);
  const db = openMcpDatabase(path, { now: () => NOW + 9_999, history: new HistorySeal({ key: K2, old: K1, log: () => {} }) });
  assert.ok(db.history.brought.changed > 10);
  assert.equal(db.history.brought.broken, 1);
  assert.equal(db.history.sealedAt(), NOW);
  assert.equal((raw.prepare("SELECT data FROM ledger WHERE id = 'bad'").get() as { data: string }).data, bad);
  raw.close();
  db.close();
});

test("reported sites and who paid a listed address don't lead back to an account", async () => {
  const path = file(), { db } = await fill(path), index = new DiscoveryStore(path, { now: () => NOW }), agent = `0x${"ab".repeat(20)}`, mark = payerMark(payerKey(K1));
  db.buyerReports().reviewed("api.secret-shop.com", "admin");
  index.addCall(7, agent);
  index.addCall(7, `0x${"cd".repeat(20)}`);
  index.close();
  db.close();
  const sealed = open(path, K1), again = new DiscoveryStore(path, { now: () => NOW, payer: mark });
  again.addCall(7, agent.toUpperCase().replace("0X", "0x"));
  assert.deepEqual(again.quality([7], 0).get(7), { calls: 3, payers: 2, lastCalledAt: NOW });
  const raw = new DatabaseSync(path), rows = (t: string) => JSON.stringify(raw.prepare(`SELECT * FROM ${t}`).all());
  assert.ok(!rows("fac_discovery_calls").includes("abab") && !rows("buyer_report_sites").includes("secret-shop"));
  assert.equal(sealed.buyerReports().list()[0]!.reviewedAt, NOW);
  sealed.buyerReports().prune();
  assert.equal(raw.prepare("SELECT * FROM buyer_report_sites").all().length, 1);
  raw.close();
  again.close();
  sealed.close();
});

test("back to a version that knows nothing of it: MCP_HISTORY=open makes everything readable again", async () => {
  const path = file(), first = await fill(path, K1), before = await all(first.db);
  first.db.close();
  const back = openMcpDatabase(path, { now: () => NOW, history: HistorySeal.fromEnv({ MCP_HISTORY_KEY: K1, MCP_HISTORY: "open" })! });
  assert.ok(back.history.brought.changed > 10 && !back.history.seal.on && !back.history.sealed());
  assert.deepEqual(await all(back), before);
  back.close();
  const old = open(path);
  assert.deepEqual(await all(old), before);
  old.close();
  assert.equal(stateOf(path).encrypted, 0);
  const raw = new DatabaseSync(path);
  for (const t of ["history", "tasks", "allocations", "approvals", "pending_checks", "ledger", "blocklist", "buyer_reports", "kv"]) assert.ok(!JSON.stringify(raw.prepare(`SELECT * FROM ${t}`).all()).includes("h1:"), t);
  raw.close();
});

test("without the key an encrypted database can be seen to be one", async () => {
  const path = file();
  (await fill(path, K1)).db.close();
  const db = open(path);
  assert.equal(db.history.sealed(), true);
  db.close();
});

test("a deleted account: what is kept is under the number nobody can trace back, and reads as the site alone", async () => {
  const path = file(), { db, id } = await fill(path, K1);
  db.deleteAccount(id);
  const raw = new DatabaseSync(path, { readOnly: true }), rows = raw.prepare("SELECT account, url, agent, pay_to, tx FROM history WHERE kind = 'payment'").all() as { account: string; url: string; agent: null; pay_to: null; tx: null }[];
  assert.ok(rows.length === 5 && rows.every((r) => r.account.startsWith("deleted-") && r.url.startsWith("h1:") && r.agent === null && r.pay_to === null && r.tx === null));
  raw.close();
  assert.equal(db.storesFor(rows[0]!.account).history.list({ kind: "payment" })[0]!.url, "https://api.secret-shop.com");
  assert.equal((await db.storesFor(rows[0]!.account).blocklist.load())[0]!.value, "api.secret-shop.com");
  db.close();
});

test("copies from before the encryption go once four newer ones are there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seal-")), at = (h: number) => new Date((NOW + h * 3600) * 1000);
  for (let h = -60; h < 0; h += 6) (writeFileSync(join(dir, backupName(at(h))), "x"), utimesSync(join(dir, backupName(at(h))), at(h), at(h)));
  const run = (h: number) => runBackup({ dir, keep: 28, now: () => at(h), readableBefore: () => NOW, backup: (out) => writeFileSync(out, "db") });
  for (const h of [1, 7, 13]) await run(h);
  assert.equal(readdirSync(dir).length, 4, "the newest four always stay");
  await run(19);
  assert.deepEqual(readdirSync(dir).sort(), [1, 7, 13, 19].map((h) => backupName(at(h))));
});

test("looking by command: written down at the signer and mailed first, and only then shown", async () => {
  const signer = localSigner(), client = new SignerClient({ url: "https://signer.test", key: SERVER_KEY, fetch: signer.fetch });
  const { db, id } = await fill(file(), K1);
  db.accounts.linkWallet(id, "0x00000000000000000000000000000000000000aa");
  let read = 0;
  const watched = { accounts: db.accounts, storesFor: (a: string) => (read++, db.storesFor(a)) };
  const look = (o: Partial<Parameters<typeof lookAt>[0]> = {}) => lookAt({ db: watched, client, target: id, who: "Alp", why: "the customer asked why a payment is missing", days: 30, limit: 3, now: () => NOW, ...o });
  const l = await look();
  await signer.settle();
  assert.ok(l.number === 1 && l.rows.length === 3 && l.more && l.rows.at(-1)!.url!.includes("secret-shop"));
  assert.match(lookLines(l).join("\n"), /number 1[\s\S]*researcher-zebra {2}https:\/\/api\.secret-shop\.com/);
  assert.equal(signer.mails.length, 1);
  assert.ok(signer.mails[0]!.text.includes("Who: Alp") && signer.mails[0]!.text.includes(id) && !signer.mails[0]!.text.includes("a@test.com"));
  assert.equal((await look({ target: " A@test.com" })).account, id);
  assert.equal((await look({ target: "0x00000000000000000000000000000000000000AA" as Address })).account, id);
  assert.equal(read, 3);
  for (const o of [{ who: "" }, { why: "no" }, { why: "asked by a@test.com yesterday" }, { target: "nobody" }, { limit: 0 }, { days: 0 }]) await assert.rejects(look(o));
  signer.http.broken = true;
  await assert.rejects(look(), /couldn't be written down/);
  signer.http.broken = false;
  assert.equal(read, 3, "nothing was read for the refused ones");
  assert.deepEqual((await client.looks()).map((x) => x.seq), [3, 2, 1]);
  assert.match(recordLines(await client.looks())[2]!, /^1 {2}.* {2}command {2}Alp {2}account acc-1/);
  db.close();
  signer.close();
});

test("the signer's record: asked twice it's one line, the panel's lines send no email, and a day has an end", async () => {
  const signer = localSigner(), client = new SignerClient({ url: "https://signer.test", key: SERVER_KEY, fetch: signer.fetch });
  const post = async (path: string, body: unknown, key = SERVER_KEY) => {
    const { authHeaders } = await import("@allotrxyz/signer/auth"), text = JSON.stringify(body);
    const r = await signer.fetch(`https://signer.test${path}`, { method: "POST", headers: await authHeaders(key, "POST", path, text), body: text });
    return { status: r.status, body: (await r.json()) as { seq?: number; error?: { code: string } } };
  };
  const one = { id: "00000000-0000-4000-8000-000000000001", by: "command", who: "Alp", what: "account x", why: "a real reason" };
  assert.equal((await post("/looked", one)).body.seq, 1);
  assert.equal((await post("/looked", one)).body.seq, 1);
  assert.equal((await post("/looked", one, "wrong")).status, 401);
  for (const bad of [{ id: "x" }, { by: "nobody" }, { who: "" }, { what: 5 }, { why: "short" }]) assert.equal((await post("/looked", { ...one, id: "00000000-0000-4000-8000-000000000002", ...bad })).status, 400);
  await client.looked({ by: "panel", who: "admin a", what: "1 accounts that bought from host:x.com", why: "looking at a seller on the Admin page" });
  await signer.settle();
  assert.equal(signer.mails.length, 1);
  for (let i = 1; i < 50; i++) await client.looked({ by: "command", who: "Alp", what: `account ${i}`, why: "a real reason" });
  await assert.rejects(client.looked({ by: "command", who: "Alp", what: "account 51", why: "a real reason" }), /too many looks/);
  for (const path of ["/looks/delete", "/unlook", "/forget"]) assert.equal((await post(path, { seq: 1 })).status, 404);
  signer.close();
});

test("the script refuses without a signer and says how it is used", () => {
  const run = (args: string[], env: Record<string, string> = {}) => {
    try {
      return execFileSync(process.execPath, [new URL("../../../scripts/history.ts", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH!, ...env }, stdio: "pipe" }).toString();
    } catch (e) {
      return String((e as { stderr: Buffer }).stderr);
    }
  };
  assert.match(run([]), /usage/);
  assert.match(run(["acc-1", "--who", "Alp", "--why", "a real reason"]), /MCP_SIGNER_URL/);
  const path = file();
  open(path, K1).close();
  assert.match(run(["state"], { MCP_DB_PATH: path }), /^spending history: 0 lines encrypted, 0 readable; old pages/);
  assert.match(run(["state"], { MCP_DB_PATH: `${path}-none` }), /doesn't exist/);
});
