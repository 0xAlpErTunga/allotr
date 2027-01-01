// Database backup: at intervals a consistent copy of the running database is taken (SQLite `VACUUM INTO`),
// compressed with gzip (SQLite files compress well) and the newest N copies are kept.
//
// Pruning happens in one place (the loop below), on three conditions, whichever comes first:
//   - copies older than the newest `keep` (default 28 = 7 days),
//   - the oldest ones if the total size of the backups exceeds `maxBytes` (default 40% of the disk);
//   - copies from before the spending history was encrypted (`readableBefore`),
//   but the newest `minKeep` copies (default 4) always stay: even if the disk fills up the latest backups aren't deleted.
// Old uncompressed `.db` backups are counted in the same loop and pruned when their turn comes.
//
// This local copy guards against accidental deletion / data corruption; it doesn't help if the disk (Fly volume) is lost
// entirely. Against that, Fly's daily volume snapshots are used; copies can also be sent off-machine
// (e.g. to S3-compatible storage) (docs/self-hosting.md). Restore: `gunzip -k mcp-….db.gz`.
//
// ⚠️ Orchestrator keys in the backup are encrypted; without the master key (MCP_MASTER_KEY) they can't be decrypted
// even if the backup is restored. The master key must be kept SEPARATE from the backup, somewhere safe.

import { createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const NAME_RE = /^mcp-(\d{8}T\d{6}Z)\.db(\.gz)?$/;

export function backupName(at: Date): string {
  return `mcp-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.db.gz`;
}

export type BackupOptions = {
  backup: (path: string) => void | Promise<void>;
  dir: string;
  keep: number;
  minKeep?: number; // number of newest copies kept even if the size limit is exceeded (default 4)
  maxBytes?: () => number | undefined; // total size limit for backups (count only if omitted)
  readableBefore?: () => number | undefined; // copies from before then (unix s) hold the spending history unencrypted: they go as soon as `minKeep` newer ones are there
  now?: () => Date;
};

/** Takes a (compressed) backup and prunes old copies; returns the path of the created file. */
export async function runBackup(o: BackupOptions): Promise<string> {
  mkdirSync(o.dir, { recursive: true });
  const path = join(o.dir, backupName(o.now?.() ?? new Date()));
  // Intermediate files have FIXED names: if the process crashes midway the leftover file doesn't count as a backup (NAME_RE doesn't match) and is
  // reused by the next backup (doesn't pile up). VACUUM INTO doesn't write to an existing file, so it's removed first.
  const raw = join(o.dir, ".backup.db.tmp");
  const gz = join(o.dir, ".backup.gz.tmp");
  rmSync(raw, { force: true });
  try {
    await o.backup(raw);
    await pipeline(createReadStream(raw), createGzip({ level: 6 }), createWriteStream(gz));
    renameSync(gz, path); // the backup only becomes visible once complete
  } finally {
    // A failed run (disk full, a crashed worker) doesn't leave a database-sized temporary file on the volume.
    rmSync(raw, { force: true });
    rmSync(gz, { force: true });
  }

  // Pruning (one place): starting from the oldest, while the count or total size limit is exceeded; the newest minKeep copies stay.
  const files = readdirSync(o.dir).filter((f) => NAME_RE.test(f)).sort(); // ISO timestamp → lexical order = time order
  const sizes = files.map((f) => statSync(join(o.dir, f)).size);
  let total = sizes.reduce((a, b) => a + b, 0);
  const max = o.maxBytes?.();
  const minKeep = Math.max(1, o.minKeep ?? 4), before = o.readableBefore?.();
  const readable = (f: string) => before !== undefined && f.replace(NAME_RE, "$1") < backupName(new Date(before * 1000)).replace(NAME_RE, "$1");
  for (let i = 0, left = files.length; i < files.length && left > minKeep; i++, left--) {
    if (left <= o.keep && !readable(files[i]!) && (max === undefined || total <= max)) break;
    rmSync(join(o.dir, files[i]!), { force: true });
    total -= sizes[i]!;
  }
  return path;
}

/** Periodic backup; returns a stop function. `after`: after each successful backup (e.g. sending off-machine). */
export function scheduleBackups(o: BackupOptions & { everySeconds: number; log: (line: string) => void; after?: (path: string) => Promise<void>; firstAfterSeconds?: number }): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const p = await runBackup(o);
      o.log(`backup taken: ${p} (${Math.round(statSync(p).size / 1e3)} KB)`);
      await o.after?.(p).catch((e) => o.log(`post-backup job error: ${(e as Error).message}`));
    } catch (e) {
      o.log(`backup error: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  const t = setInterval(() => void tick(), o.everySeconds * 1000);
  t.unref();
  // The first backup shortly after startup (so the backup and off-machine send are tried right after a deploy; the off-machine
  // send is limited to once a day, so frequent deploys don't fill R2).
  const first = setTimeout(() => void tick(), (o.firstAfterSeconds ?? 60) * 1000);
  first.unref();
  return () => {
    clearInterval(t);
    clearTimeout(first);
  };
}

// Runs in a worker thread (CommonJS eval): its own connection to the file, so the copy doesn't block the server's event loop.
// WAL mode lets it read a consistent snapshot while the server keeps writing.
const VACUUM_WORKER = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.db, { readOnly: true });
try {
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("VACUUM INTO ?").run(workerData.out);
} finally {
  db.close();
}
`;

/** `VACUUM INTO out` of the database file at `dbPath`, in a worker thread. */
export function vacuumIntoInWorker(dbPath: string, out: string, timeoutMs = 10 * 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const w = new Worker(VACUUM_WORKER, { eval: true, workerData: { db: dbPath, out } });
    // A copy that hangs (a lock never released, a stuck disk) must not hold the "backup running" flag forever: every later
    // backup would be skipped. The worker is stopped and this round counts as failed.
    const timer = setTimeout(() => {
      void w.terminate();
      reject(new Error(`backup worker didn't finish within ${Math.round(timeoutMs / 60_000)} min`));
    }, timeoutMs);
    timer.unref();
    w.once("error", (e) => (clearTimeout(timer), reject(e)));
    w.once("exit", (code) => (clearTimeout(timer), code === 0 ? resolve() : reject(new Error(`backup worker exited with code ${code}`))));
  });
}
