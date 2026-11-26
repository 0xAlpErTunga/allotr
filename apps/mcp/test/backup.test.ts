// Veritabanı yedeği: kopya açılabilir ve verileri içerir; en yeni N kopya tutulur.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpDatabase } from "../src/sqlite.ts";
import { backupName, runBackup } from "../src/backup.ts";

test("yedek: tutarlı kopya açılır ve veriyi içerir; eski kopyalar budanır", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    const db = openMcpDatabase(join(dir, "mcp.db"));
    db.accounts.create({ id: "hesap-1", email: "a@example.com" });
    db.storesFor("hesap-1").kv.set("credit", "spend:1", "123");
    let t = Date.UTC(2026, 10, 26, 10, 0, 0);
    const now = () => new Date((t += 3600_000));
    const paths = Array.from({ length: 5 }, () => runBackup({ backup: db.backup, dir: join(dir, "backups"), keep: 3, now }));
    assert.deepEqual(readdirSync(join(dir, "backups")).sort(), paths.slice(2).map((p) => p.split("/").pop()).sort());
    const copy = openMcpDatabase(paths[4]);
    assert.equal(copy.accounts.get("hesap-1")?.email, "a@example.com");
    assert.equal(copy.storesFor("hesap-1").kv.get("credit", "spend:1"), "123");
    copy.close();
    db.close();
    assert.equal(backupName(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), "mcp-20260102T030405Z.db");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
