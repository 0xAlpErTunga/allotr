// A small copy of what changed about accounts lately, kept beside the full backups (backup.ts, offsite.ts).
//
// The full copies are hours apart. Most of what happens in between is on the blockchain or can be done again, but two things aren't:
//   - the agent's key of an account opened since: it exists only in the database, and there may already be USDC in its wallet;
//   - what a user took away since: a deleted account, an unlinked wallet, a revoked seller key would all work again.
// So whenever one of these changes, everything about them from the last days is written once more as one small file: locally into the
// backup folder, off the machine encrypted like the backups. Each file replaces the ones before it; a restore needs the full copy and
// the newest of these (scripts/backup-restore.ts).
//
// The agents' keys in it are encrypted exactly as in the database.

import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

const FORMAT = "allotr-accounts-1";
const DAY = 86_400;
const COVERS_DAYS = 8; // every full copy that is still on the machine (a week) can be completed with the newest file
const NOTES_DAYS = 40;
const COLUMNS = ["id", "email", "google_sub", "created_at", "terms_version", "terms_at", "terms_method", "terms_proof"] as const;

type AccountRow = Record<(typeof COLUMNS)[number], string | number | null> & { id: string };
type CopiedAccount = AccountRow & {
  wallets: { address: string; priority: number; added_at: number }[];
  orchestrator: { address: string; key_enc: string; created_at: number } | null;
};
export type AccountCopy = { format: string; at: number; since: number; accounts: CopiedAccount[]; deleted: string[]; revokedKeys: { id: string; at: number }[] };

const has = (db: DatabaseSync, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);

/** Notes that something in this account's identity changed (its row, its wallets, its agent key, or that it is gone). */
export function noteAccountChange(db: DatabaseSync, id: string, now: number): void {
  db.prepare("INSERT INTO kv (account, ns, key, value) VALUES ('_global', 'account-change', ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(id, String(now));
  db.prepare("DELETE FROM kv WHERE account = '_global' AND ns = 'account-change' AND CAST(value AS INTEGER) < ?").run(now - NOTES_DAYS * DAY);
}

/**
 * Puts the account's agent key aside, so that the account gets a new agent (AccountService.ensureOrchestrator), for when somebody else may
 * have read the old one. The old key is kept: there may still be USDC in its wallet. What the account's books say about that wallet goes.
 */
export function setAgentAside(db: DatabaseSync, account: string, now: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS old_agents (
    address TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, key_enc TEXT NOT NULL, created_at INTEGER NOT NULL, replaced_at INTEGER NOT NULL)`);
  db.prepare("INSERT OR IGNORE INTO old_agents SELECT address, account, key_enc, created_at, ? FROM orchestrators WHERE account = ?").run(now, account);
  db.prepare("DELETE FROM orchestrators WHERE account = ?").run(account);
  db.prepare("DELETE FROM kv WHERE account = ? AND ns IN ('credit', 'credit-lots', 'open-ops', 'gateway', 'gateway-open', 'surplus')").run(account);
  noteAccountChange(db, account, now);
}

/** Everything that changed since `since` (unix seconds), as it is now. */
export function readAccountCopy(db: DatabaseSync, since: number, now: number): AccountCopy {
  const changed = (db.prepare("SELECT key FROM kv WHERE account = '_global' AND ns = 'account-change' AND CAST(value AS INTEGER) >= ? ORDER BY key").all(since) as { key: string }[]).map((r) => r.key);
  const rows = db.prepare(`SELECT ${COLUMNS.join(", ")} FROM accounts WHERE created_at >= ? OR id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(since, JSON.stringify(changed)) as AccountRow[];
  const wallets = db.prepare("SELECT address, priority, added_at FROM wallets WHERE account = ? ORDER BY priority, added_at");
  const key = db.prepare("SELECT address, key_enc, created_at FROM orchestrators WHERE account = ?");
  const there = new Set(rows.map((r) => r.id));
  return {
    format: FORMAT, at: now, since,
    accounts: rows.map((r) => ({ ...r, wallets: wallets.all(r.id) as CopiedAccount["wallets"], orchestrator: (key.get(r.id) as CopiedAccount["orchestrator"]) ?? null })),
    deleted: changed.filter((id) => !there.has(id)),
    revokedKeys: has(db, "fac_api_keys") ? (db.prepare("SELECT id, revoked_at AS at FROM fac_api_keys WHERE revoked_at >= ? ORDER BY id").all(since) as AccountCopy["revokedKeys"]) : [],
  };
}

/** Brings an older database up to a copy. Deleted accounts are the caller's to delete first (McpDatabase.completeFrom). */
export function writeAccountCopy(db: DatabaseSync, copy: AccountCopy): void {
  // First everything these accounts hold is let go: an address or a wallet may have moved from one to another
  for (const a of copy.accounts) {
    db.prepare("DELETE FROM wallets WHERE account = ?").run(a.id);
    db.prepare("UPDATE accounts SET email = NULL, google_sub = NULL WHERE id = ?").run(a.id);
  }
  for (const a of copy.accounts) {
    db.prepare(`INSERT INTO accounts (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")}) ON CONFLICT (id) DO UPDATE SET ${COLUMNS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`)
      .run(...COLUMNS.map((c) => a[c] ?? null));
    for (const w of a.wallets) db.prepare("INSERT INTO wallets (address, account, priority, added_at) VALUES (?, ?, ?, ?)").run(w.address, a.id, w.priority, w.added_at);
    const o = a.orchestrator;
    if (!o) continue;
    const mine = db.prepare("SELECT address, created_at FROM orchestrators WHERE account = ?").get(a.id) as { address: string; created_at: number } | undefined;
    if (mine && mine.address !== o.address && Number(mine.created_at) < o.created_at) setAgentAside(db, a.id, copy.at); // it got a new agent since
    else if (mine && mine.address !== o.address) throw new Error(`account ${a.id} has another agent wallet in the copy (${o.address}) than in the database (${mine.address})`);
    db.prepare("INSERT INTO orchestrators (account, address, key_enc, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (account) DO UPDATE SET key_enc = excluded.key_enc").run(a.id, o.address, o.key_enc, o.created_at);
  }
  if (has(db, "fac_api_keys")) for (const k of copy.revokedKeys) db.prepare("UPDATE fac_api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(k.at, k.id);
}

/** After a restore: whoever had signed out, been disconnected or used up an approval since the copy was made must not get that back. */
export function dropOpenAccess(db: DatabaseSync): void {
  db.exec(`DELETE FROM sessions; DELETE FROM oauth_tokens; DELETE FROM oauth_codes; DELETE FROM oauth_requests; DELETE FROM email_codes;
    UPDATE approvals SET status = 'expired' WHERE status IN ('pending', 'approved');`);
  db.exec("DELETE FROM kv WHERE account = '_global' AND ns = 'signer'"); // what the signer signed after this copy was made isn't in it (agent-vault.ts)
  if (has(db, "email_code_browsers")) db.exec("DELETE FROM email_code_browsers");
}

export function parseAccountCopy(json: string): AccountCopy {
  const c = JSON.parse(json) as AccountCopy;
  if (c?.format !== FORMAT || !Array.isArray(c.accounts) || !Array.isArray(c.deleted) || !Array.isArray(c.revokedKeys)) throw new Error("not a copy of accounts made by Allotr");
  return c;
}

export const LOCAL_ACCOUNT_COPY = "accounts-latest.json.gz";
const ALERT_AFTER_MS = 15 * 60_000;
const BYTES_PER_SECOND = 10_000; // a large file is written less often, so a rush of sign-ups can't fill the bucket: this is under 1 GB a day at most

/**
 * Looks every few seconds whether anything changed (`tick`) and writes the copy when it did. An upload that fails is tried again on the
 * next look, with whatever has changed by then; one that keeps failing is reported once.
 */
export function createAccountCopier(o: {
  read: (since: number) => AccountCopy;
  dir: string; // the backup folder
  upload?: (name: string, data: Buffer) => Promise<unknown>;
  lastFull?: () => number | undefined; // ms: the last full copy off the machine; the small ones reach back to before it
  log: (line: string) => void;
  now?: () => number; // ms
}) {
  const now = o.now ?? Date.now;
  let local: string | undefined; // what was last written, by its hash
  let sent: string | undefined;
  let failingSince: number | undefined;
  let told = false;
  let running = false;
  let notBefore = 0;

  async function tick(): Promise<void> {
    if (running || now() < notBefore) return;
    running = true;
    try {
      const t = now();
      // Whole days: a border that moves with the clock would make a new file each time an old change falls behind it
      const back = Math.min(t, o.lastFull?.() ?? t) / 1000 - COVERS_DAYS * DAY;
      const copy = o.read(Math.floor(back / DAY) * DAY);
      const hash = createHash("sha256").update(JSON.stringify({ ...copy, at: 0 })).digest("hex");
      if (hash === local && (hash === sent || !o.upload)) return;
      const data = gzipSync(JSON.stringify(copy));
      notBefore = t + Math.min(3600, data.length / BYTES_PER_SECOND) * 1000;
      if (hash !== local) {
        mkdirSync(o.dir, { recursive: true });
        const tmp = join(o.dir, ".accounts.tmp");
        writeFileSync(tmp, data, { mode: 0o600 });
        renameSync(tmp, join(o.dir, LOCAL_ACCOUNT_COPY));
        local = hash;
      }
      if (o.upload) {
        await o.upload(`accounts-${new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.json.gz`, data);
        sent = hash;
      }
      failingSince = undefined;
      told = false;
    } catch (e) {
      failingSince ??= now();
      if (told || now() - failingSince < ALERT_AFTER_MS) return;
      told = true;
      o.log(`!!! accounts opened lately have no copy outside this database (tried for ${Math.round((now() - failingSince) / 60_000)} min, still trying): ${(e as Error).message.slice(0, 160)}`);
    } finally {
      running = false;
    }
  }
  return { tick };
}
