// Database backup: the gzipped copy opens and contains the data; pruning by count and total size limits, the newest
// copies always stay. Disk monitoring: a single warning at the threshold.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { openMcpDatabase } from "../src/sqlite.ts";
import { backupName, runBackup, vacuumIntoInWorker } from "../src/backup.ts";
import { createDiskMonitor } from "../src/disk.ts";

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
