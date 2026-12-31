// Putting a restored database into service. The file waits as `restore.db` beside the database (scripts/backup-restore.ts makes it);
// start-stack calls this before it starts any service, so nothing has the database open.
//
// Copying a file over mcp.db by hand goes wrong easily: the old `mcp.db-wal` left beside it belongs to the old file, and SQLite then
// mixes the two. Here all of the old database steps aside together, and it is kept, in case the restored one isn't what was wanted.

import { accessSync, chmodSync, constants, copyFileSync, existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const PARTS = ["", "-wal", "-shm"];

/** Swaps a waiting `<dir>/restore.db` in for `dbPath`; a file that isn't a sound account database is put aside and the old one stays. */
export function putRestoredInPlace(dbPath: string, waiting: string, log: (line: string) => void, now = new Date()): "swapped" | "refused" | "none" {
  if (!existsSync(waiting)) return "none";
  try {
    // Uploaded by another user of the machine (sftp signs in as root): this program can read it but not write to it. A copy is its own.
    try {
      accessSync(waiting, constants.R_OK | constants.W_OK);
    } catch {
      copyFileSync(waiting, `${waiting}.own`);
      chmodSync(`${waiting}.own`, 0o600);
      renameSync(`${waiting}.own`, waiting);
    }
    const db = new DatabaseSync(waiting);
    try {
      const { integrity_check: found } = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      if (found !== "ok") throw new Error(`damaged: ${found.slice(0, 120)}`);
      db.prepare("SELECT COUNT(*) FROM accounts").get();
      db.exec("BEGIN IMMEDIATE; CREATE TABLE writable_check (x); ROLLBACK"); // one that can't be written to would stop every service
    } finally {
      db.close();
    }
  } catch (e) {
    renameSync(waiting, `${waiting}.refused`);
    log(`!!! ${waiting} was not put in place, the service runs on with the database it had: ${(e as Error).message}`);
    return "refused";
  }
  const aside = `${dbPath}.replaced-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`;
  for (const p of PARTS) if (existsSync(dbPath + p)) renameSync(dbPath + p, aside + p);
  renameSync(waiting, dbPath);
  log(`${waiting} is now the database; the one before it is kept as ${aside}`);
  return "swapped";
}
