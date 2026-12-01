// OAuth ve giriş durumunun SQLite deposu (şema v3).
//
// Gizli değerler (yetki kodu, erişim/yenileme jetonu, tarayıcı oturumu, e-posta kodu, istemci sırrı) ASLA düz
// saklanmaz: veritabanında sadece SHA-256 hash'leri vardır. Veritabanı sızsa bile jeton üretilemez/kullanılamaz.
// Rastgele değerler 32 bayt (256 bit) olduğundan tuzsuz SHA-256 yeterli (kaba kuvvet imkânsız); 6 haneli e-posta
// kodu ise kısa olduğu için hesap başına deneme sınırıyla korunur (bkz. login.ts).

import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,                      -- DCR: rastgele; CIMD: istemci meta veri belgesinin https adresi
  kind TEXT NOT NULL,                       -- 'dcr' | 'cimd'
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,              -- JSON dizi
  auth_method TEXT NOT NULL,                -- 'none' | 'client_secret_basic' | 'client_secret_post'
  secret_hash TEXT,
  created_at INTEGER NOT NULL,
  refreshed_at INTEGER NOT NULL,            -- CIMD: belgenin son çekildiği an (önbellek)
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_requests (  -- /authorize ile başlayan, kullanıcının giriş + onayını bekleyen istek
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
  family TEXT NOT NULL,                     -- bir yetki kodundan doğan tüm jetonlar (yeniden kullanımda hepsi iptal)
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,                          -- yenileme jetonu kullanıldı (rotation)
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family);
CREATE INDEX IF NOT EXISTS oauth_tokens_account ON oauth_tokens (account, client_id);
CREATE TABLE IF NOT EXISTS sessions (       -- tarayıcı oturumu (giriş sayfası, ileride panel)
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
  sent_window_start INTEGER NOT NULL,       -- gönderim hız sınırı penceresi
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

export type EmailCodeRecord = { email: string; codeHash: string; expiresAt: number; attempts: number; sentWindowStart: number; sentCount: number };

export interface AuthStore {
  // istemciler
  client(id: string): OAuthClient | undefined;
  saveClient(c: OAuthClient): void;
  touchClient(id: string, at: number): void;
  deleteStaleClients(kind: "dcr", unusedSince: number): number;
  // bekleyen yetki istekleri ve kodlar (tek kullanımlık: take = oku + sil)
  putRequest(id: string, data: unknown, expiresAt: number): void;
  getRequest<T>(id: string, now: number): T | undefined;
  updateRequest(id: string, data: unknown): void;
  deleteRequest(id: string): void;
  putCode(hash: string, data: unknown, expiresAt: number): void;
  takeCode<T>(hash: string, now: number): T | undefined;
  // jetonlar
  putToken(t: TokenRecord): void;
  token(hash: string): TokenRecord | undefined;
  markUsed(hash: string, at: number): boolean; // daha önce kullanılmadıysa true
  revokeToken(hash: string): void;
  revokeFamily(family: string): void;
  revokeClientTokens(account: string, clientId: string): void;
  /** Hesabın bağlantısı süren istemcileri: iptal edilmemiş ve süresi dolmamış (now'dan sonra biten) bir jetonu olanlar. */
  clientsOf(account: string, now: number): { clientId: string; lastUsed: number; firstUsed: number }[];
  // tarayıcı oturumları
  putSession(hash: string, account: string, csrf: string, createdAt: number, expiresAt: number): void;
  session(hash: string, now: number): { account: string; csrf: string } | undefined;
  deleteSession(hash: string): void;
  // e-posta kodları
  emailCode(email: string): EmailCodeRecord | undefined;
  saveEmailCode(r: EmailCodeRecord): void;
  deleteEmailCode(email: string): void;
  /** Süresi dolmuş kayıtları siler. */
  purge(now: number): void;
}

export function authStore(db: DatabaseSync, tx: <T>(fn: () => T) => T): AuthStore {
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
        db.prepare("DELETE FROM oauth_codes WHERE hash = ?").run(hash); // tek kullanımlık: süresi dolmuş olsa da silinir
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
    // Süresi dolmuş jetonu olan istemci listede kalmaz (eskiden iptal edilmemiş her jeton sayılıyordu: 30 günlük yenileme
    // jetonu bitse de "bağlı" görünüyordu). firstUsed: bu hesapla ilk jeton = bağlantının kurulduğu an.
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
      const r = db.prepare("SELECT account, csrf, expires_at FROM sessions WHERE hash = ?").get(hash) as { account: string; csrf: string; expires_at: number } | undefined;
      return r && Number(r.expires_at) >= now ? { account: r.account, csrf: r.csrf } : undefined;
    },
    deleteSession: (hash) => void db.prepare("DELETE FROM sessions WHERE hash = ?").run(hash),

    emailCode: (email) => {
      const r = db.prepare("SELECT * FROM email_codes WHERE email = ?").get(email) as
        | { email: string; code_hash: string; expires_at: number; attempts: number; sent_window_start: number; sent_count: number }
        | undefined;
      return r && { email: r.email, codeHash: r.code_hash, expiresAt: Number(r.expires_at), attempts: Number(r.attempts), sentWindowStart: Number(r.sent_window_start), sentCount: Number(r.sent_count) };
    },
    saveEmailCode: (r) =>
      void db
        .prepare(
          `INSERT INTO email_codes (email, code_hash, expires_at, attempts, sent_window_start, sent_count) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = excluded.attempts,
             sent_window_start = excluded.sent_window_start, sent_count = excluded.sent_count`,
        )
        .run(r.email, r.codeHash, r.expiresAt, r.attempts, r.sentWindowStart, r.sentCount),
    deleteEmailCode: (email) => void db.prepare("DELETE FROM email_codes WHERE email = ?").run(email),

    purge: (now) =>
      tx(() => {
        db.prepare("DELETE FROM oauth_requests WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
        db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now - 86400); // bir gün tut: yeniden kullanım tespiti için
        db.prepare("DELETE FROM email_codes WHERE expires_at < ? AND sent_window_start < ?").run(now, now - 3600);
      }),
  };
}
