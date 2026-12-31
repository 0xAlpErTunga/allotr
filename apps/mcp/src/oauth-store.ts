// SQLite store for OAuth and sign-in state (schema v3).
//
// Secret values (authorization code, access/refresh token, browser session, email code, client secret) are NEVER stored
// in plain form: the database only has SHA-256 hashes. Even if the database leaks, tokens can't be produced/used.
// Random values are 32 bytes (256 bits) so unsalted SHA-256 is enough (brute force is impossible); the 6-digit email
// code is short, so it's protected by a per-account attempt limit (see login.ts).

import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,                      -- DCR: random; CIMD: https URL of the client metadata document
  kind TEXT NOT NULL,                       -- 'dcr' | 'cimd'
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,              -- JSON dizi
  auth_method TEXT NOT NULL,                -- 'none' | 'client_secret_basic' | 'client_secret_post'
  secret_hash TEXT,
  created_at INTEGER NOT NULL,
  refreshed_at INTEGER NOT NULL,            -- CIMD: when the document was last fetched (cache)
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_requests (  -- a request started at /authorize, waiting for the user's sign-in + consent
  id TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                       -- 'access' | 'refresh'
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  family TEXT NOT NULL,                     -- all tokens born from one authorization code (all revoked on reuse)
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,                          -- refresh token used (rotation)
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family);
CREATE INDEX IF NOT EXISTS oauth_tokens_account ON oauth_tokens (account, client_id);
CREATE TABLE IF NOT EXISTS sessions (       -- browser session (sign-in page, panel)
  hash TEXT PRIMARY KEY,
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  sent_window_start INTEGER NOT NULL,       -- send rate limit window
  sent_count INTEGER NOT NULL
);
`;

export type OAuthClient = {
  id: string;
  kind: "dcr" | "cimd";
  name: string;
  redirectUris: string[];
  authMethod: "none" | "client_secret_basic" | "client_secret_post";
  secretHash?: string;
  createdAt: number;
  refreshedAt: number;
  lastUsedAt?: number;
};

export type TokenRecord = {
  hash: string;
  kind: "access" | "refresh";
  account: string;
  clientId: string;
  scope: string;
  resource: string;
  family: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  revoked: boolean;
};

export type EmailCodeRecord = {
  email: string; codeHash: string; expiresAt: number; attempts: number; sentWindowStart: number; sentCount: number;
  failWindowStart?: number; failCount?: number; // wrong codes for this address in the current 24 h window (across codes)
};

/** The code one browser asked for, for one address. `key` is a hash of (address, browser id): no address is stored here. */
export type BrowserCodeRecord = {
  key: string; codeHash: string; expiresAt: number; attempts: number;
  failWindowStart: number; failCount: number; // wrong codes from this browser for this address in the current 24 h window
};

// Created on every open (not tied to the schema version, so an older build still opens the file).
const BROWSER_CODES = `
CREATE TABLE IF NOT EXISTS email_code_browsers (
  key TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  fail_window_start INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0
);
`;

/** One approved connection of an AI tool: every token of the `family` belongs to it. */
export type ConnectionRecord = { family: string; account: string; startedAt: number; approvedBy?: string };

// Created on every open like the table above. A family without a row was connected before this table existed.
const CONNECTIONS = `
CREATE TABLE IF NOT EXISTS oauth_connections (
  family TEXT PRIMARY KEY,
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  approved_by TEXT,                         -- the wallet that signed the approval (lowercase); NULL = not known
  started_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_connections_account ON oauth_connections (account);
`;

export interface AuthStore {
  // clients
  client(id: string): OAuthClient | undefined;
  saveClient(c: OAuthClient): void;
  touchClient(id: string, at: number): void;
  deleteStaleClients(kind: OAuthClient["kind"], unusedSince: number): number;
  // pending authorization requests and codes (one-time: take = read + delete)
  putRequest(id: string, data: unknown, expiresAt: number): void;
  getRequest<T>(id: string, now: number): T | undefined;
  updateRequest(id: string, data: unknown): void;
  deleteRequest(id: string): void;
  putCode(hash: string, data: unknown, expiresAt: number): void;
  takeCode<T>(hash: string, now: number): T | undefined;
  // tokens
  putToken(t: TokenRecord): void;
  token(hash: string): TokenRecord | undefined;
  markUsed(hash: string, at: number): boolean; // true if not used before
  revokeToken(hash: string): void;
  revokeFamily(family: string): void;
  revokeClientTokens(account: string, clientId: string): void;
  saveConnection(c: ConnectionRecord): void;
  connection(family: string): ConnectionRecord | undefined;
  /** Ends the connections this wallet approved or whose approver isn't known, and the account's codes not exchanged yet. */
  revokeApprovedBy(account: string, wallet: string): number;
  /** The account's connected clients: those with a token that isn't revoked and hasn't expired (ends after now). */
  clientsOf(account: string, now: number): { clientId: string; lastUsed: number; firstUsed: number }[];
  // browser sessions
  putSession(hash: string, account: string, csrf: string, createdAt: number, expiresAt: number): void;
  session(hash: string, now: number): { account: string; csrf: string; createdAt: number; expiresAt: number } | undefined;
  /** Moves an existing session's expiry (sliding sessions). */
  extendSession(hash: string, expiresAt: number): void;
  deleteSession(hash: string): void;
  /** Every browser session of the account ("sign out everywhere"); returns how many were deleted. */
  deleteAccountSessions(account: string): number;
  deleteOtherSessions(account: string, keepHash: string): number;
  // email codes
  emailCode(email: string): EmailCodeRecord | undefined;
  saveEmailCode(r: EmailCodeRecord): void;
  deleteEmailCode(email: string): void;
  /** The code a browser asked for (email_codes keeps the per-address send and wrong-code counters). */
  browserCode(key: string): BrowserCodeRecord | undefined;
  saveBrowserCode(r: BrowserCodeRecord): void;
  /** Deletes expired records. */
  purge(now: number): void;
}

const MAX_UNUSED_CLIENTS = 10_000; // clients nobody ever connected with: registered ones and cached documents each

export function authStore(db: DatabaseSync, tx: <T>(fn: () => T) => T): AuthStore {
  db.exec(BROWSER_CODES);
  db.exec(CONNECTIONS);
  type ClientRow = {
    id: string; kind: string; name: string; redirect_uris: string; auth_method: string; secret_hash: string | null;
    created_at: number; refreshed_at: number; last_used_at: number | null;
  };
  type TokenRow = {
    hash: string; kind: string; account: string; client_id: string; scope: string; resource: string; family: string;
    created_at: number; expires_at: number; used_at: number | null; revoked: number;
  };
  const toClient = (r: ClientRow): OAuthClient => ({
    id: r.id, kind: r.kind as OAuthClient["kind"], name: r.name, redirectUris: JSON.parse(r.redirect_uris) as string[],
    authMethod: r.auth_method as OAuthClient["authMethod"], createdAt: Number(r.created_at), refreshedAt: Number(r.refreshed_at),
    ...(r.secret_hash ? { secretHash: r.secret_hash } : {}), ...(r.last_used_at !== null ? { lastUsedAt: Number(r.last_used_at) } : {}),
  });
  const toToken = (r: TokenRow): TokenRecord => ({
    hash: r.hash, kind: r.kind as TokenRecord["kind"], account: r.account, clientId: r.client_id, scope: r.scope, resource: r.resource,
    family: r.family, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), revoked: r.revoked === 1,
    ...(r.used_at !== null ? { usedAt: Number(r.used_at) } : {}),
  });

  return {
    client: (id) => {
      const r = db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as ClientRow | undefined;
      return r && toClient(r);
    },
    saveClient: (c) =>
      void db
        .prepare(
          `INSERT INTO oauth_clients (id, kind, name, redirect_uris, auth_method, secret_hash, created_at, refreshed_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, auth_method = excluded.auth_method,
             secret_hash = excluded.secret_hash, refreshed_at = excluded.refreshed_at`,
        )
        .run(c.id, c.kind, c.name, JSON.stringify(c.redirectUris), c.authMethod, c.secretHash ?? null, c.createdAt, c.refreshedAt, c.lastUsedAt ?? null),
    touchClient: (id, at) => void db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").run(at, id),
    deleteStaleClients: (kind, since) =>
      Number(
        db.prepare("DELETE FROM oauth_clients WHERE kind = ? AND COALESCE(last_used_at, created_at) < ? AND id NOT IN (SELECT client_id FROM oauth_tokens WHERE revoked = 0)").run(kind, since)
          .changes,
      ),

    putRequest: (id, data, exp) => void db.prepare("INSERT INTO oauth_requests (id, data, expires_at) VALUES (?, ?, ?)").run(id, JSON.stringify(data), exp),
    getRequest: <T>(id: string, now: number) => {
      const r = db.prepare("SELECT data, expires_at FROM oauth_requests WHERE id = ?").get(id) as { data: string; expires_at: number } | undefined;
      return r && Number(r.expires_at) >= now ? (JSON.parse(r.data) as T) : undefined;
    },
    updateRequest: (id, data) => void db.prepare("UPDATE oauth_requests SET data = ? WHERE id = ?").run(JSON.stringify(data), id),
    deleteRequest: (id) => void db.prepare("DELETE FROM oauth_requests WHERE id = ?").run(id),
    putCode: (hash, data, exp) => void db.prepare("INSERT INTO oauth_codes (hash, data, expires_at) VALUES (?, ?, ?)").run(hash, JSON.stringify(data), exp),
    takeCode: <T>(hash: string, now: number) =>
      tx(() => {
        const r = db.prepare("SELECT data, expires_at FROM oauth_codes WHERE hash = ?").get(hash) as { data: string; expires_at: number } | undefined;
        if (!r) return undefined;
        db.prepare("DELETE FROM oauth_codes WHERE hash = ?").run(hash); // one-time: deleted even if expired
        return Number(r.expires_at) >= now ? (JSON.parse(r.data) as T) : undefined;
      }),

    putToken: (t) =>
      void db
        .prepare("INSERT INTO oauth_tokens (hash, kind, account, client_id, scope, resource, family, created_at, expires_at, used_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(t.hash, t.kind, t.account, t.clientId, t.scope, t.resource, t.family, t.createdAt, t.expiresAt, t.usedAt ?? null, t.revoked ? 1 : 0),
    token: (hash) => {
      const r = db.prepare("SELECT * FROM oauth_tokens WHERE hash = ?").get(hash) as TokenRow | undefined;
      return r && toToken(r);
    },
    markUsed: (hash, at) => Number(db.prepare("UPDATE oauth_tokens SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(at, hash).changes) === 1,
    revokeToken: (hash) => void db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE hash = ?").run(hash),
    revokeFamily: (family) => void db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE family = ?").run(family),
    revokeClientTokens: (account, clientId) => void db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE account = ? AND client_id = ?").run(account, clientId),
    saveConnection: (c) =>
      void db.prepare("INSERT OR IGNORE INTO oauth_connections (family, account, approved_by, started_at) VALUES (?, ?, ?, ?)")
        .run(c.family, c.account, c.approvedBy?.toLowerCase() ?? null, c.startedAt),
    connection: (family) => {
      const r = db.prepare("SELECT * FROM oauth_connections WHERE family = ?").get(family) as { family: string; account: string; approved_by: string | null; started_at: number } | undefined;
      return r && { family: r.family, account: r.account, startedAt: Number(r.started_at), ...(r.approved_by ? { approvedBy: r.approved_by } : {}) };
    },
    revokeApprovedBy: (account, wallet) =>
      tx(() => {
        // A code lives a minute: the tool of someone in the middle of connecting asks again
        db.prepare("DELETE FROM oauth_codes WHERE json_extract(data, '$.account') = ?").run(account);
        const kept = "SELECT family FROM oauth_connections WHERE account = ? AND approved_by IS NOT NULL AND approved_by != ?";
        const n = (db.prepare(`SELECT COUNT(DISTINCT family) AS n FROM oauth_tokens WHERE account = ? AND revoked = 0 AND family NOT IN (${kept})`).get(account, account, wallet.toLowerCase()) as { n: number }).n;
        db.prepare(`UPDATE oauth_tokens SET revoked = 1 WHERE account = ? AND family NOT IN (${kept})`).run(account, account, wallet.toLowerCase());
        return Number(n);
      }),
    // A client whose tokens have expired doesn't stay in the list (previously every unrevoked token counted: it looked
    // "connected" even after its 30-day refresh token ended). firstUsed: the first token with this account = when the connection was made.
    clientsOf: (account, now) =>
      (db
        .prepare(
          `SELECT client_id, MAX(created_at) AS last, MIN(created_at) AS first FROM oauth_tokens
           WHERE account = ? AND client_id IN (SELECT client_id FROM oauth_tokens WHERE account = ? AND revoked = 0 AND expires_at >= ?)
           GROUP BY client_id ORDER BY last DESC`,
        )
        .all(account, account, now) as { client_id: string; last: number; first: number }[]).map((r) => ({
        clientId: r.client_id, lastUsed: Number(r.last), firstUsed: Number(r.first),
      })),

    putSession: (hash, account, csrf, createdAt, exp) =>
      void db.prepare("INSERT INTO sessions (hash, account, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(hash, account, csrf, createdAt, exp),
    session: (hash, now) => {
      const r = db.prepare("SELECT account, csrf, created_at, expires_at FROM sessions WHERE hash = ?").get(hash) as { account: string; csrf: string; created_at: number; expires_at: number } | undefined;
      return r && Number(r.expires_at) >= now ? { account: r.account, csrf: r.csrf, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at) } : undefined;
    },
    extendSession: (hash, exp) => void db.prepare("UPDATE sessions SET expires_at = ? WHERE hash = ?").run(exp, hash),
    deleteSession: (hash) => void db.prepare("DELETE FROM sessions WHERE hash = ?").run(hash),
    deleteAccountSessions: (account) => Number(db.prepare("DELETE FROM sessions WHERE account = ?").run(account).changes),
    deleteOtherSessions: (account, keepHash) => Number(db.prepare("DELETE FROM sessions WHERE account = ? AND hash != ?").run(account, keepHash).changes),

    emailCode: (email) => {
      const r = db.prepare("SELECT * FROM email_codes WHERE email = ?").get(email) as
        | { email: string; code_hash: string; expires_at: number; attempts: number; sent_window_start: number; sent_count: number; fail_window_start: number; fail_count: number }
        | undefined;
      return r && {
        email: r.email, codeHash: r.code_hash, expiresAt: Number(r.expires_at), attempts: Number(r.attempts), sentWindowStart: Number(r.sent_window_start),
        sentCount: Number(r.sent_count), failWindowStart: Number(r.fail_window_start ?? 0), failCount: Number(r.fail_count ?? 0),
      };
    },
    saveEmailCode: (r) =>
      void db
        .prepare(
          `INSERT INTO email_codes (email, code_hash, expires_at, attempts, sent_window_start, sent_count, fail_window_start, fail_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = excluded.attempts,
             sent_window_start = excluded.sent_window_start, sent_count = excluded.sent_count,
             fail_window_start = excluded.fail_window_start, fail_count = excluded.fail_count`,
        )
        .run(r.email, r.codeHash, r.expiresAt, r.attempts, r.sentWindowStart, r.sentCount, r.failWindowStart ?? 0, r.failCount ?? 0),
    deleteEmailCode: (email) => void db.prepare("DELETE FROM email_codes WHERE email = ?").run(email),
    browserCode: (key) => {
      const r = db.prepare("SELECT * FROM email_code_browsers WHERE key = ?").get(key) as
        | { key: string; code_hash: string; expires_at: number; attempts: number; fail_window_start: number; fail_count: number }
        | undefined;
      return r && {
        key: r.key, codeHash: r.code_hash, expiresAt: Number(r.expires_at), attempts: Number(r.attempts),
        failWindowStart: Number(r.fail_window_start), failCount: Number(r.fail_count),
      };
    },
    saveBrowserCode: (r) =>
      void db
        .prepare(
          `INSERT INTO email_code_browsers (key, code_hash, expires_at, attempts, fail_window_start, fail_count) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = excluded.attempts,
             fail_window_start = excluded.fail_window_start, fail_count = excluded.fail_count`,
        )
        .run(r.key, r.codeHash, r.expiresAt, r.attempts, r.failWindowStart, r.failCount),

    purge: (now) =>
      tx(() => {
        db.prepare("DELETE FROM oauth_requests WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now - 86400); // keep a day: for reuse detection
        db.prepare("DELETE FROM oauth_connections WHERE family NOT IN (SELECT family FROM oauth_tokens)").run();
        // kept while the send window (1 h) or the wrong-code window (24 h) is still running
        db.prepare("DELETE FROM email_codes WHERE expires_at < ? AND sent_window_start < ? AND fail_window_start < ?").run(now, now - 3600, now - 86400);
        db.prepare("DELETE FROM email_code_browsers WHERE expires_at < ? AND fail_window_start < ?").run(now, now - 86400);
        // Clients nobody used for 30 days and without a live token: an AI tool that reconnects registers a new client each
        // time, and DCR is open to anyone (rate limited per IP), so these would pile up forever. The same goes for cached
        // client metadata documents (one row per client-id URL anyone asks about; "used" there also means fetched again).
        db.prepare(
          "DELETE FROM oauth_clients WHERE MAX(COALESCE(last_used_at, created_at), refreshed_at) < ? AND id NOT IN (SELECT client_id FROM oauth_tokens WHERE revoked = 0 AND expires_at >= ?)",
        ).run(now - 30 * 86400, now);
        // Of the clients nobody ever connected with, only the newest are kept: the disk is shared with the ledger.
        for (const kind of ["dcr", "cimd"])
          db.prepare(
            `DELETE FROM oauth_clients WHERE id IN (
               SELECT id FROM oauth_clients WHERE kind = ? AND last_used_at IS NULL AND id NOT IN (SELECT client_id FROM oauth_tokens)
               ORDER BY refreshed_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
          ).run(kind, MAX_UNUSED_CLIENTS);
      }),
  };
}
