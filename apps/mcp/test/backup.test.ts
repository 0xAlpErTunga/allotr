// Veritabanı yedeği: gzip'li kopya açılabilir ve verileri içerir; budama sayı ve toplam boyut sınırıyla, en yeni
// kopyalar her durumda kalır. Disk izleme: eşikte bir kez uyarı.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { openMcpDatabase } from "../src/sqlite.ts";
import { backupName, runBackup } from "../src/backup.ts";
import { createDiskMonitor } from "../src/disk.ts";

test("yedek: gzip'li tutarlı kopya açılır ve veriyi içerir; en yeni N kopya tutulur; ara dosya kalmaz", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    const db = openMcpDatabase(join(dir, "mcp.db"));
    db.accounts.create({ id: "hesap-1", email: "a@example.com" });
    db.storesFor("hesap-1").kv.set("credit", "spend:1", "123");
    let t = Date.UTC(2026, 10, 26, 10, 0, 0);
    const now = () => new Date((t += 3600_000));
    const bdir = join(dir, "backups");
    const paths: string[] = [];
    for (let i = 0; i < 6; i++) paths.push(await runBackup({ backup: db.backup, dir: bdir, keep: 3, minKeep: 2, now }));
    assert.deepEqual(readdirSync(bdir).sort(), paths.slice(3).map((p) => p.split("/").pop()).sort()); // .tmp yok
    const restored = join(dir, "restored.db");
    writeFileSync(restored, gunzipSync(readFileSync(paths[5]!)));
    const copy = openMcpDatabase(restored);
    assert.equal(copy.accounts.get("hesap-1")?.email, "a@example.com");
    assert.equal(copy.storesFor("hesap-1").kv.get("credit", "spend:1"), "123");
    copy.close();
    db.close();
    assert.equal(backupName(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), "mcp-20260102T030405Z.db.gz");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("yedek budama: toplam boyut sınırı aşılınca en eskiler silinir ama en yeni minKeep kopya kalır; eski .db yedekleri de sayılır; başka dosyalara dokunulmaz", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-bak-"));
  try {
    // Eski biçim yedekler + ilgisiz dosya
    writeFileSync(join(dir, "mcp-20260101T000000Z.db"), Buffer.alloc(5000));
    writeFileSync(join(dir, "mcp-20260101T060000Z.db"), Buffer.alloc(5000));
    writeFileSync(join(dir, "notlar.txt"), "dokunma");
    let t = Date.UTC(2026, 10, 26, 10, 0, 0);
    const now = () => new Date((t += 3600_000));
    const fake = (size: number) => (p: string) => writeFileSync(p, Buffer.from(Array.from({ length: size }, (_, i) => (i * 7919) % 251)));
    // Sınır 1 bayt: hep aşılır → sadece en yeni minKeep (3) kalır
    for (let i = 0; i < 3; i++) await runBackup({ backup: fake(4000), dir, keep: 28, minKeep: 3, maxBytes: () => 1, now });
    const left = readdirSync(dir).sort();
    assert.equal(left.filter((f) => f.startsWith("mcp-")).length, 3);
    assert.ok(left.every((f) => !f.endsWith(".db"))); // eski .db'ler budandı
    assert.ok(left.includes("notlar.txt"));
    // Sınır geniş: sayı sınırına kadar birikir
    for (let i = 0; i < 3; i++) await runBackup({ backup: fake(4000), dir, keep: 28, minKeep: 3, maxBytes: () => 10_000_000, now });
    assert.equal(readdirSync(dir).filter((f) => f.startsWith("mcp-")).length, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disk izleme: eşikte bir kez uyarı, düzelince bilgi; ölçüm hatası 'dolu' sayılmaz", () => {
  const logs: string[] = [];
  let free = 900;
  let fail = false;
  const m = createDiskMonitor({ path: "/data", warnPct: 70, log: (l) => logs.push(l), read: () => { if (fail) throw new Error("statfs"); return { total: 1000e6, free: free * 1e6 }; } });
  assert.equal(m.check().usedPct, 10);
  free = 250; // %75
  assert.equal(m.check().low, true);
  m.check();
  free = 400; // %60
  assert.equal(m.check().low, false);
  fail = true;
  const s = m.check();
  assert.equal(s.low, false);
  assert.ok(s.error);
  assert.equal(logs.length, 2);
  assert.match(logs[0]!, /%75 dolu/);
});
