// What a purchase leaves on the disk. Some of its writes don't wait for the disk (sqlite.ts "light"): these tests take the file as it was after
// the last write that did, which is all a power cut would leave, and go on from there.

import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { parseUnits, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { HEADERS, decodeHeader, encodeHeader, type PaymentPayload } from "@allotrxyz/shared";
import { AllocationBook } from "../src/book.ts";
import { LotCredit } from "../src/credit.ts";
import { openSqliteStores, type McpStores } from "../src/sqlite.ts";
import { createTools } from "../src/tools.ts";

const u = (s: string) => parseUnits(s, 6);
const dir = mkdtempSync(join(tmpdir(), "power-cut-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const NOW = 1_800_000_000;

/** Copies the file after every write that waits for the disk. `kept()`: what a power cut now would leave. */
function disk(path: string) {
  let level = "FULL", inside = false, n = 0, copy = "", waited = 0;
  const wrote = () => {
    if (inside || level !== "FULL") return;
    waited++;
    copy = join(dir, `cut-${path.split("/").at(-1)}-${++n}.db`);
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
  };
  const exec = DatabaseSync.prototype.exec, run = StatementSync.prototype.run;
  const spies = [
    mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      const m = /^PRAGMA synchronous = (\w+)$/.exec(sql);
      if (/^BEGIN/.test(sql)) inside = true;
      const r = exec.call(this, sql);
      if (m) level = m[1]!;
      if (sql === "COMMIT") (inside = false), wrote();
      if (sql === "ROLLBACK") inside = false;
      return r;
    }),
    mock.method(StatementSync.prototype, "run", function (this: StatementSync, ...a: Parameters<StatementSync["run"]>) {
      const r = run.apply(this, a);
      wrote();
      return r;
    }),
  ];
  return { kept: () => copy, waited: () => waited, level: () => level, stop: () => spies.forEach((s) => s.mock.restore()) };
}

function account(st: McpStores, o: { now?: number; seller?: (signed: PaymentPayload | undefined) => Response | Promise<Response>; used?: boolean } = {}) {
  const now = () => o.now ?? NOW;
  const credit = new LotCredit(st.kv), book = new AllocationBook({ maxTaskBudget: u("1"), store: st.book, now });
  const tools = createTools({
    book, stores: st, credit,
    apiBase: "http://localhost:4021", signer: privateKeyToAccount(generatePrivateKey()), policy: { assets: [BASE_SEPOLIA_USDC] }, now,
    isAuthorizationUsed: async () => o.used ?? false,
    externalFetch: async (_url, init) => {
      const h = new Headers(init?.headers).get(HEADERS.paymentSignature);
      return o.seller!(h ? decodeHeader<PaymentPayload>(h) : undefined);
    },
  });
  return { tools, credit, book };
}
const payTo = privateKeyToAccount(generatePrivateKey()).address, tx = `0x${"ab".repeat(32)}` as Hex;
const offer = () => new Response("{}", { status: 402, headers: { [HEADERS.paymentRequired]: encodeHeader({ x402Version: 2, resource: { url: "https://shop.example/x" }, accepts: [{ scheme: "exact", network: "eip155:84532", amount: "10000", asset: BASE_SEPOLIA_USDC.asset, payTo, maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" } }] }) } });
const paid = () => new Response('{"ok":1}', { headers: { "content-type": "application/json", [HEADERS.paymentResponse]: encodeHeader({ success: true, transaction: tx, network: "eip155:84532" }) } });

async function start(name: string, seller: (signed: PaymentPayload | undefined) => Response | Promise<Response>) {
  const path = join(dir, name), st = openSqliteStores(path, "a", { now: () => NOW });
  const w = account(st, { seller });
  w.credit.addLot("spend:1", payTo, u("0.50"));
  await w.tools.start_task({ title: "t", budget_usdc: "0.50" });
  await w.tools.allocate_budget({ agent: "r", amount_usdc: "0.20" });
  return { ...w, st, path, d: disk(path), buy: () => w.tools.paid_fetch({ agent: "r", url: "https://shop.example/x?q=1" }) };
}
/** The account's state in a file as it was found after the power cut. */
function reopened(path: string, o: { now?: number; used?: boolean } = {}) {
  const st = openSqliteStores(path, "a", { now: () => o.now ?? NOW });
  const w = account(st, o);
  const a = () => w.book.list(1)[0]!;
  return { ...w, st, now: () => ({ credit: w.credit.get(), spent: a().spent, pending: a().pending, payments: st.history.list({ kind: "payment" }).length, open: st.pending.load().size }) };
}

test("before a signed payment is sent, everything needed to settle it is on the disk", async () => {
  let cut = "";
  const w = await start("sent.db", (signed) => (signed ? ((cut = w.d.kept()), paid()) : offer()));
  try {
    await w.buy(); // the second one is looked at: the first one of a task writes more
    assert.match((await w.buy()).text, /HTTP 200 · paid 0\.01 USDC/);
  } finally {
    w.d.stop();
    w.st.close();
  }
  // The power went out while the request was on its way: the share is charged and the check is known
  const r = reopened(cut);
  assert.deepEqual(r.now(), { credit: u("0.49"), spent: u("0.01"), pending: u("0.01"), payments: 1, open: 1 });
  assert.deepEqual((await r.st.ledger.load()).map((e) => `${e.status} ${e.amount} ${e.payTo}`).sort(), [`reserved 10000 ${payTo}`, `spent 10000 ${payTo}`]); // same second: in any order
  r.st.close();
  // …and it is settled from the chain, once
  const later = reopened(cut, { now: NOW + 3600, used: true });
  await later.tools.reconcile();
  await later.tools.reconcile();
  assert.deepEqual(later.now(), { credit: u("0.48"), spent: u("0.02"), pending: 0n, payments: 2, open: 0 });
  later.st.close();
});

test("a paid purchase is on the disk when the agent gets its answer; it waits for the disk twice", async () => {
  const w = await start("paid.db", (signed) => (signed ? paid() : offer()));
  let cut = "", waited = 0;
  try {
    await w.buy(); // the first one of a task also keeps the task's title and its first milestones
    waited = w.d.waited();
    await w.buy();
    waited = w.d.waited() - waited;
    cut = w.d.kept();
    assert.equal(w.d.level(), "FULL");
  } finally {
    w.d.stop();
    w.st.close();
  }
  assert.equal(waited, 2);
  const r = reopened(cut);
  assert.deepEqual(r.now(), { credit: u("0.48"), spent: u("0.02"), pending: 0n, payments: 2, open: 0 });
  assert.deepEqual((await r.st.ledger.load()).map((e) => e.status), ["spent", "spent"]);
  r.st.close();
});

test("a seller that answers without a receipt: its answer and the open check are on the disk", async () => {
  const w = await start("unpaid.db", (signed) => (signed ? new Response("no", { status: 500 }) : offer()));
  let cut = "";
  try {
    assert.match((await w.buy()).text, /payment not settled/);
    cut = w.d.kept();
  } finally {
    w.d.stop();
    w.st.close();
  }
  const r = reopened(cut);
  assert.deepEqual(r.now(), { credit: u("0.50"), spent: 0n, pending: u("0.01"), payments: 0, open: 1 });
  assert.match((await r.st.ledger.load())[0]!.note!, /HTTP 500/);
  r.st.close();
});

test("counting a payment is all or nothing: a write that fails in the middle leaves the check open, and it is counted once later", async () => {
  const w = await start("half.db", (signed) => (signed ? paid() : offer()));
  w.d.stop();
  const add = w.st.history.add;
  w.st.history.add = () => { throw new Error("disk full"); };
  await w.buy();
  w.st.history.add = add;
  w.st.close();
  const r = reopened(w.path);
  assert.deepEqual(r.now(), { credit: u("0.50"), spent: 0n, pending: u("0.01"), payments: 0, open: 1 }); // the credit was already lowered when it failed
  await r.tools.reconcile();
  await r.tools.reconcile();
  assert.deepEqual(r.now(), { credit: u("0.49"), spent: u("0.01"), pending: 0n, payments: 1, open: 0 });
  r.st.close();
});

test("a transaction inside another one is part of it", () => {
  const st = openSqliteStores(join(dir, "nested.db"), "a");
  assert.throws(() => st.together(() => {
    st.kv.set("x", "1", "a");
    st.kv.set("x", "2", "b", true);
    st.kv.purgeBelow("y", 1); // a transaction of its own
    throw new Error("no");
  }), /no/);
  assert.deepEqual(st.kv.keys("x"), []);
  st.together(() => st.kv.set("x", "3", "c"));
  assert.equal(st.kv.get("x", "3"), "c");
  st.close();
});
