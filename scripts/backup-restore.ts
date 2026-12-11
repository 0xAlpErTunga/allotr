// Opens an off-machine (R2) backup: encrypted .enc → an un-gzipped SQLite file.
//   npm run backup:restore -- <backup.db.gz.enc> <output.db> [private key file]
// Private key: a file path (default ~/allotr-offsite-backup.key) or the MCP_OFFSITE_PRIVATE_KEY environment variable.
// The file's format picks the key: backups made before 2026-12-11 (format 1) need the old X25519 key, later ones (format 2,
// post-quantum hybrid) the "v2." key; the error says which one is needed.
// Downloading from R2: Cloudflare dashboard → R2 → bucket → object → Download (or any S3-compatible tool).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { decryptBackup } from "../apps/mcp/src/offsite.ts";

const [input, output, keyFile = join(homedir(), "allotr-offsite-backup.key")] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: npm run backup:restore -- <backup.db.gz.enc> <output.db> [private key file]");
  process.exit(1);
}
if (existsSync(output)) {
  console.error(`${output} already exists; not overwritten`);
  process.exit(1);
}
const privateKey = process.env.MCP_OFFSITE_PRIVATE_KEY ?? readFileSync(keyFile, "utf8").trim();
const db = gunzipSync(decryptBackup(readFileSync(input), privateKey));
writeFileSync(output, db, { flag: "wx" });
// Verify it opens and check its integrity
const check = new DatabaseSync(output, { readOnly: true });
const ok = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
let accounts: number | undefined;
try {
  accounts = (check.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n;
} catch {
  // old schema / local mode: there may be no accounts table
}
check.close();
console.log(`opened: ${output} (${Math.round(db.length / 1e3)} KB, integrity: ${ok}${accounts !== undefined ? `, ${accounts} accounts` : ""})`);
