// Database backup: the gzipped copy opens and contains the data; pruning by count and total size limits, the newest
// copies always stay. Disk monitoring: a single warning at the threshold.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { BillingStore } from "@allotrxyz/facilitator-app/billing";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AccountService } from "../src/accounts.ts";
import { AesGcmVault } from "../src/keys.ts";
import { backupName, runBackup, vacuumIntoInWorker } from "../src/backup.ts";
import { createDiskMonitor } from "../src/disk.ts";
import { createAccountCopier, LOCAL_ACCOUNT_COPY, parseAccountCopy } from "../src/account-copy.ts";
import { putRestoredInPlace } from "../src/restore.ts";
import { decryptBackup, encryptBackup, generateOffsiteKeys } from "../src/offsite.ts";

test("backup: a consistent gzipped copy opens and contains the data; the newest N copies are kept; no temp file is left", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    const db = openMcpDatabase(join(dir, "mcp.db"));
    db.accounts.create({ id: "account-1", email: "a@example.com" });
    db.storesFor("account-1").kv.set("credit", "spend:1", "123");
    let t = Date.UTC(2026, 10, 26, 10, 0, 0);
    const now = () => new Date((t += 3600_000));
    const bdir = join(dir, "backups");
    const paths: string[] = [];
    for (let i = 0; i < 6; i++) paths.push(await runBackup({ backup: db.backup, dir: bdir, keep: 3, minKeep: 2, now }));
    assert.deepEqual(readdirSync(bdir).sort(), paths.slice(3).map((p) => basename(p)).sort()); // no .tmp
    const restored = join(dir, "restored.db");
    writeFileSync(restored, gunzipSync(readFileSync(paths[5]!)));
    const copy = openMcpDatabase(restored);
    assert.equal(copy.accounts.get("account-1")?.email, "a@example.com");
    assert.equal(copy.storesFor("account-1").kv.get("credit", "spend:1"), "123");
    copy.close();
    db.close();
    assert.equal(backupName(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), "mcp-20260102T030405Z.db.gz");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup in a worker thread: its own connection copies the live (WAL) database; a failed run leaves no temporary file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    const dbPath = join(dir, "mcp.db");
    const db = openMcpDatabase(dbPath);
    db.accounts.create({ id: "account-1", email: "w@example.com" });
    const bdir = join(dir, "backups");
    const p = await runBackup({ backup: (out) => vacuumIntoInWorker(dbPath, out), dir: bdir, keep: 3 });
    const restored = join(dir, "restored.db");
    writeFileSync(restored, gunzipSync(readFileSync(p)));
    const copy = openMcpDatabase(restored);
    assert.equal(copy.accounts.get("account-1")?.email, "w@example.com"); // written by the server's connection, still in the WAL
    copy.close();
    // A failing copy: the error surfaces and no .tmp file stays behind
    await assert.rejects(runBackup({ backup: (out) => (writeFileSync(out, "partial"), Promise.reject(new Error("disk full"))), dir: bdir, keep: 3 }), /disk full/);
    assert.deepEqual(readdirSync(bdir).filter((f) => f.startsWith(".")), []);
    // A copy that doesn't finish in time: the worker is stopped and the round fails (the next one isn't blocked)
    await assert.rejects(vacuumIntoInWorker(dbPath, join(dir, "slow.db"), 1), /didn't finish/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup pruning: over the total size limit the oldest are deleted but the newest minKeep copies stay; old .db backups count too; other files are untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    // Old-format backups + an unrelated file
    writeFileSync(join(dir, "mcp-20260101T000000Z.db"), Buffer.alloc(5000));
    writeFileSync(join(dir, "mcp-20260101T060000Z.db"), Buffer.alloc(5000));
    writeFileSync(join(dir, "notes.txt"), "don't touch");
    let t = Date.UTC(2026, 10, 26, 10, 0, 0);
    const now = () => new Date((t += 3600_000));
    const fake = (size: number) => (p: string) => writeFileSync(p, Buffer.from(Array.from({ length: size }, (_, i) => (i * 7919) % 251)));
    // Limit of 1 byte: always exceeded → only the newest minKeep (3) stay
    for (let i = 0; i < 3; i++) await runBackup({ backup: fake(4000), dir, keep: 28, minKeep: 3, maxBytes: () => 1, now });
    const left = readdirSync(dir).sort();
    assert.equal(left.filter((f) => f.startsWith("mcp-")).length, 3);
    assert.ok(left.every((f) => !f.endsWith(".db"))); // old .db files pruned
    assert.ok(left.includes("notes.txt"));
    // Wide limit: accumulates up to the count limit
    for (let i = 0; i < 3; i++) await runBackup({ backup: fake(4000), dir, keep: 28, minKeep: 3, maxBytes: () => 10_000_000, now });
    assert.equal(readdirSync(dir).filter((f) => f.startsWith("mcp-")).length, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disk monitoring: one warning at the threshold, info when it recovers; a measurement error doesn't count as 'full'", () => {
  const logs: string[] = [];
  let free = 900;
  let fail = false;
  const m = createDiskMonitor({ path: "/data", warnPct: 70, log: (l) => logs.push(l), read: () => { if (fail) throw new Error("statfs"); return { total: 1000e6, free: free * 1e6 }; } });
  assert.equal(m.check().usedPct, 10);
  free = 250; // 75%
  assert.equal(m.check().low, true);
  m.check();
  free = 400; // 60%
  assert.equal(m.check().low, false);
  fail = true;
  const s = m.check();
  assert.equal(s.low, false);
  assert.ok(s.error);
  assert.equal(logs.length, 2);
  assert.match(logs[0]!, /75% full/);
});

test("accounts between two backups: a new one's agent key survives a restore, and what was taken away stays taken away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-acc-"));
  try {
    const W = (n: number) => `0x${String(n).padStart(40, "0")}` as `0x${string}`;
    const db = openMcpDatabase(join(dir, "mcp.db"));
    for (const [id, n] of [["old", 1], ["leaves", 2]] as const) {
      db.accounts.create({ id, email: `${id}@example.com` });
      db.accounts.linkWallet(id, W(n));
      db.accounts.setOrchestrator(id, W(10 + n), `v1:key-of-${id}`);
    }
    db.accounts.linkWallet("old", W(5));
    db.auth.putSession("hash", "old", "csrf", 1, 9_999_999_999);
    const facilitatorKeys = new BillingStore(join(dir, "mcp.db"));
    const sellerKey = facilitatorKeys.createKey("old", "shop").key;
    const bdir = join(dir, "backups");
    const full = await runBackup({ backup: db.backup, dir: bdir, keep: 3 });
    // After the backup: an account is opened, one is deleted (its address goes to the new one), a wallet is unlinked
    db.deleteAccount("leaves");
    db.accounts.create({ id: "new", email: "leaves@example.com" });
    db.accounts.linkWallet("new", W(2));
    db.accounts.setOrchestrator("new", W(13), "v1:key-of-new");
    assert.equal(db.accounts.unlinkWallet("old", W(5)), true);
    assert.equal(facilitatorKeys.revokeKey("old", sellerKey.id), true);
    db.auth.deleteSession("hash");

    const keys = generateOffsiteKeys();
    const sent: [string, Buffer][] = [];
    const lines: string[] = [];
    let t = Date.now();
    let down = true;
    const copier = createAccountCopier({
      read: db.accountCopy, dir: bdir, log: (l) => lines.push(l), now: () => t,
      upload: async (name, data) => (down ? Promise.reject(new Error("no route")) : sent.push([name, encryptBackup(data, keys.publicKey)])),
    });
    await copier.tick();
    assert.equal(statSync(join(bdir, LOCAL_ACCOUNT_COPY)).mode & 0o777, 0o600);
    for (let i = 0; i < 3; i++) (t += 8 * 60_000), await copier.tick();
    assert.equal(lines.length, 1); // one report while it lasts, the next look tries again
    assert.match(lines[0]!, /^!!! /);
    down = false;
    t += 15_000;
    await copier.tick();
    t += 15_000;
    await copier.tick(); // nothing changed: no second file
    assert.equal(sent.length, 1);
    facilitatorKeys.close();
    db.close();

    const enc = join(dir, "accounts.json.gz.enc");
    const key = join(dir, "backup.key");
    writeFileSync(enc, sent[0]![1]);
    writeFileSync(key, keys.privateKey);
    assert.equal(parseAccountCopy(gunzipSync(decryptBackup(readFileSync(enc), keys.privateKey)).toString()).accounts.length, 2);
    const out = join(dir, "restore.db");
    execFileSync(process.execPath, ["scripts/backup-restore.ts", full, out, key, "--accounts", enc], { cwd: new URL("../../..", import.meta.url), stdio: "pipe" });
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const back = openMcpDatabase(out);
    assert.equal(back.accounts.orchestrator("new")?.keyEnc, "v1:key-of-new");
    assert.equal(back.accounts.orchestrator("old")?.keyEnc, "v1:key-of-old");
    assert.equal(back.accounts.get("leaves"), undefined);
    assert.equal(back.accounts.findByEmail("leaves@example.com")?.id, "new");
    assert.equal(back.accounts.findByWallet(W(5)), undefined);
    assert.equal(back.accounts.findByWallet(W(1))?.id, "old");
    assert.equal(back.auth.session("hash", 2), undefined);
    back.close();
    const raw = new DatabaseSync(out, { readOnly: true });
    assert.ok(raw.prepare("SELECT revoked_at FROM fac_api_keys WHERE id = ?").get(sellerKey.id)?.revoked_at);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restored database is swapped in with the old one's journal out of the way; a damaged file changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-swap-"));
  try {
    const live = join(dir, "mcp.db");
    const waiting = join(dir, "restore.db");
    const lines: string[] = [];
    assert.equal(putRestoredInPlace(live, waiting, (l) => lines.push(l)), "none");
    const old = openMcpDatabase(live);
    old.accounts.create({ id: "now", email: "now@example.com" });
    // As after a crash: the journal is still there
    for (const p of ["-wal", "-shm"]) writeFileSync(join(dir, `keep${p}`), readFileSync(live + p));
    old.close();
    for (const p of ["-wal", "-shm"]) writeFileSync(live + p, readFileSync(join(dir, `keep${p}`)));

    writeFileSync(waiting, "not a database, but long enough to look at".repeat(200));
    assert.equal(putRestoredInPlace(live, waiting, (l) => lines.push(l)), "refused");
    assert.match(lines.at(-1)!, /^!!! /);
    assert.ok(existsSync(`${live}-wal`) && !existsSync(waiting));

    const copy = openMcpDatabase(waiting);
    copy.accounts.create({ id: "then", email: "then@example.com" });
    copy.close();
    assert.equal(putRestoredInPlace(live, waiting, (l) => lines.push(l), new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), "swapped");
    assert.ok(!existsSync(`${live}-wal`));
    assert.ok(existsSync(`${live}.replaced-20260102T030405Z`));
    const db = new DatabaseSync(live);
    assert.deepEqual(db.prepare("SELECT id FROM accounts").all().map((r) => r.id), ["then"]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore: a file that somebody else put there, readable but not writable, is taken over as a copy of our own", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-restore-own-"));
  try {
    const live = join(dir, "mcp.db"), waiting = join(dir, "restore.db");
    openMcpDatabase(live).close();
    openMcpDatabase(waiting).close();
    chmodSync(waiting, 0o444);
    assert.equal(putRestoredInPlace(live, waiting, () => {}), "swapped");
    const db = openMcpDatabase(live);
    db.accounts.create({ id: "new" });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new agents: every account gets another agent key, the books of the old wallet go, and a restore of an older copy follows", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-agents-"));
  try {
    const path = join(dir, "mcp.db"), old = join(dir, "old.db");
    const master = "11".repeat(32);
    let t = 1_800_000_000;
    const db = openMcpDatabase(path, { now: () => t });
    const a = new AccountService(db.accounts, new AesGcmVault(master)).create({ email: "a@example.com" });
    const before = db.accounts.orchestrator(a.id)!.address;
    db.storesFor(a.id).kv.set("credit-lots", "lots", JSON.stringify([{ grant: "spend:1", owner: "0x1", amount: "5" }]));
    db.storesFor(a.id).kv.set("settings", "x", "1");
    db.backup(old);
    t += 60;
    db.setAgentAside(a.id);
    const after = new AccountService(db.accounts, new AesGcmVault(master)).ensureOrchestrator(a.id).toLowerCase();
    assert.notEqual(after, before);
    assert.equal(db.storesFor(a.id).kv.get("credit-lots", "lots"), undefined);
    assert.equal(db.storesFor(a.id).kv.get("settings", "x"), "1");
    const copy = db.accountCopy(0);
    db.close();
    const restored = openMcpDatabase(old, { now: () => t });
    restored.completeFrom(copy);
    assert.equal(restored.accounts.orchestrator(a.id)!.address, after);
    assert.equal(restored.storesFor(a.id).kv.get("credit-lots", "lots"), undefined);
    restored.deleteAccount(a.id); // the key put aside goes with the account
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
