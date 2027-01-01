// Turns a backup into a database that can go into service.
//   npm run backup:restore -- <backup> <output.db> [private key file] [--accounts <accounts file>]
// <backup>: an off-machine (R2) copy, mcp-….db.gz.enc, or one from the volume, /data/backups/mcp-….db.gz (no key needed).
// --accounts: the NEWEST accounts-….json.gz.enc of the bucket, or /data/backups/accounts-latest.json.gz. It holds what changed about
// accounts after the backup was made: without it, accounts opened since are gone together with their agents' keys, and deleted accounts,
// unlinked wallets and revoked seller keys work again.
// Private key: a file path (default ~/allotr-offsite-backup.key) or the MCP_OFFSITE_PRIVATE_KEY environment variable.
// The file's format picks the key: backups made before 2026-12-11 (format 1) need the old X25519 key, later ones (format 2,
// post-quantum hybrid) the "v2." key; the error says which one is needed.
// Downloading from R2: Cloudflare dashboard → R2 → bucket → object → Download (or any S3-compatible tool).
//
// Every session, AI tool connection and open approval in the restored database is ended: people sign in again.

import { chownSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { decryptBackup } from "../apps/mcp/src/offsite.ts";
import { parseAccountCopy } from "../apps/mcp/src/account-copy.ts";
import { HistorySeal } from "../apps/mcp/src/history-seal.ts";
import { openMcpDatabase } from "../apps/mcp/src/sqlite.ts";

const args = process.argv.slice(2);
const at = args.indexOf("--accounts");
const [accountsFile] = at < 0 ? [] : args.splice(at, 2).slice(1);
const [input, output, keyFile = join(homedir(), "allotr-offsite-backup.key")] = args;
if (!input || !output || (at >= 0 && !accountsFile)) {
  console.error("usage: npm run backup:restore -- <backup.db.gz[.enc]> <output.db> [private key file] [--accounts <accounts file>]");
  process.exit(1);
}
if (existsSync(output)) {
  console.error(`${output} already exists; not overwritten`);
  process.exit(1);
}
const open = (path: string) => gunzipSync(path.endsWith(".enc") ? decryptBackup(readFileSync(path), process.env.MCP_OFFSITE_PRIVATE_KEY ?? readFileSync(keyFile, "utf8").trim()) : readFileSync(path));
const accounts = accountsFile ? parseAccountCopy(open(accountsFile).toString("utf8")) : undefined;
const db = open(input);
writeFileSync(output, db, { flag: "wx", mode: 0o600 });
// Run as root on the server: the file must belong to whoever owns the folder, or the service can't open it
if (process.getuid?.() === 0) {
  const { uid, gid } = statSync(dirname(resolve(output)));
  chownSync(output, uid, gid);
}
// Verify it opens and check its integrity
const check = new DatabaseSync(output, { readOnly: true });
const ok = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
const taken = (check.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get() ? 1 : 0) === 1;
check.close();
console.log(`opened: ${output} (${Math.round(db.length / 1e3)} KB, integrity: ${ok})`);
if (ok !== "ok") process.exit(1);
if (taken) {
  // With the key in the environment, what the backup still holds readable is encrypted here; otherwise when the server starts on it
  const history = HistorySeal.fromEnv(process.env), m = openMcpDatabase(output, history ? { history } : {});
  const done = m.completeFrom(accounts);
  m.close();
  if (accounts) console.log(`accounts: brought up to ${new Date(accounts.at * 1000).toISOString()} (${done.accounts} opened or changed lately, ${done.deleted} deleted again, ${accounts.revokedKeys.length} revoked seller keys)`);
  const made = /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(basename(input));
  const from = made ? Date.UTC(+made[1]!, +made[2]! - 1, +made[3]!, +made[4]!, +made[5]!, +made[6]!) / 1000 : undefined;
  if (accounts && from !== undefined && from < accounts.since)
    console.log(`!!! this backup is older than what the accounts file reaches back to: accounts opened or changed between ${new Date(from * 1000).toISOString()} and ${new Date(accounts.since * 1000).toISOString()} are in neither of them. Take a newer backup if there is one`);
  if (!accounts) console.log("⚠ without --accounts: accounts opened after this backup are missing, and deleted accounts, unlinked wallets and revoked seller keys from after it work again");
  const n = new DatabaseSync(output, { readOnly: true });
  console.log(`${(n.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n} accounts; every sign-in, AI tool connection and open approval is ended`);
  n.close();
}
console.log("Next: put it on the server as /data/restore.db and restart; it is swapped in at the start and the old database is kept (docs/self-hosting.md, Backups)");
