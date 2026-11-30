// Ortak itibar (docs/design/trusted-sellers.md, aşama T4).
//
// Kaynak: barındırılan MCP'deki her hesabın kara listesi (blocklist tablosu). Oradaki her ceza puanı ZİNCİRDE KANITLI bir
// olaydır: MCP satıcıya isteği kendisi attı, makbuz gelmedi, çek zincirde bozduruldu (kanıtlı geç tahsilat ceza almaz).
// İstek sunucudan atıldığı için bir kullanıcı rakip satıcı hakkında sahte puan üretemez; puan için o satıcıya gerçekten
// ödemesi ve satıcının gerçekten makbuz vermemesi gerekir.
//
// Kararlar (proje sahibi, 2026-11-29):
//   - Herkese uygulanır: dizine kayıtlı olmayan sunucular ve payTo adresleri de bildirilebilir.
//   - Eşik: 30 günde en az 5 FARKLI hesaptan puan (aynı hesabın birden çok puanı tek sayılır).
//   - Bildirim kendiliğinden KALKMAZ: satıcı itiraz eder (alan adını dizinde kanıtlamış olmalı) ya da yönetici kendisi
//     inceler; kararı yönetici verir (panelde yönetim bölümü, cüzdan imzası). Kaldırılan bildirimde o ana kadarki puanlar
//     bir daha sayılmaz.
//   - Etki (tools.ts sellerRule): bildirilmiş satıcı "askıda" gibi: açık modda kullanıcının askı ayarı (uyar / onay /
//     engelle), doğrulanmış modda ret.

import type { DatabaseSync } from "node:sqlite";
import { getAddress, isAddress } from "viem";

export const REPORT_WINDOW_SECONDS = 30 * 24 * 3600;
export const REPORT_THRESHOLD = 5;

export type FlagKind = "host" | "payTo";
export type ReportFlag = {
  kind: FlagKind;
  value: string; // host (küçük harf) ya da checksum'lı adres
  status: "flagged" | "cleared";
  flaggedAt: number;
  accounts: number; // bildirildiği andaki (ya da son hesaplamadaki) farklı hesap sayısı
  countFrom: number; // bu andan önceki puanlar sayılmaz (son kaldırma)
  clearedAt: number | null;
  clearedBy: string | null; // karar veren yönetici hesabı
  note: string | null; // yöneticinin notu
  appealText: string | null;
  appealAt: number | null;
  appealAccount: string | null;
};
/** Herkese açık görünüm. */
export type PublicFlag = { kind: FlagKind; value: string; since: number };

export type Evidence = { account: string; at: number; reason: string; url?: string; amount?: string; nonce?: string };

export class ReputationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const normalizeTarget = (kind: FlagKind, value: string): string => {
  if (kind === "payTo") {
    if (!isAddress(value, { strict: false })) throw new ReputationError("geçerli bir adres değil");
    return getAddress(value);
  }
  return value.trim().toLowerCase();
};

export const REPUTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reputation_flags (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  status TEXT NOT NULL,
  flagged_at INTEGER NOT NULL,
  accounts INTEGER NOT NULL,
  count_from INTEGER NOT NULL DEFAULT 0,
  cleared_at INTEGER,
  cleared_by TEXT,
  note TEXT,
  appeal_text TEXT,
  appeal_at INTEGER,
  appeal_account TEXT,
  PRIMARY KEY (kind, value)
);
`;

type FlagRow = {
  kind: string; value: string; status: string; flagged_at: number; accounts: number; count_from: number; cleared_at: number | null;
  cleared_by: string | null; note: string | null; appeal_text: string | null; appeal_at: number | null; appeal_account: string | null;
};
const toFlag = (r: FlagRow): ReportFlag => ({
  kind: r.kind as FlagKind, value: r.value, status: r.status as ReportFlag["status"], flaggedAt: r.flagged_at, accounts: r.accounts,
  countFrom: r.count_from, clearedAt: r.cleared_at, clearedBy: r.cleared_by, note: r.note, appealText: r.appeal_text, appealAt: r.appeal_at, appealAccount: r.appeal_account,
});

type StoredStrike = { at: number; reason: string; evidence?: { nonce: string; url: string; amount: string } };

export class Reputation {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #threshold: number;
  readonly #window: number;
  readonly #notify: (f: ReportFlag) => void;

  constructor(o: { db: DatabaseSync; now?: () => number; threshold?: number; windowSeconds?: number; notify?: (f: ReportFlag) => void }) {
    this.#db = o.db;
    this.#db.exec(REPUTATION_SCHEMA);
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#threshold = o.threshold ?? REPORT_THRESHOLD;
    this.#window = o.windowSeconds ?? REPORT_WINDOW_SECONDS;
    this.#notify = o.notify ?? (() => {});
  }

  get(kind: FlagKind, value: string): ReportFlag | undefined {
    const r = this.#db.prepare("SELECT * FROM reputation_flags WHERE kind = ? AND value = ?").get(kind, normalizeTarget(kind, value)) as FlagRow | undefined;
    return r && toFlag(r);
  }

  /** Tüm hesapların kara listelerinden (kind, value) → puan veren hesaplar ve kanıtlar. `since` öncesi sayılmaz. */
  #reports(): Map<string, { kind: FlagKind; value: string; evidence: Evidence[] }> {
    const from = this.#now() - this.#window;
    const out = new Map<string, { kind: FlagKind; value: string; evidence: Evidence[] }>();
    const rows = this.#db.prepare("SELECT account, kind, value, data FROM blocklist WHERE account != 'local'").all() as { account: string; kind: string; value: string; data: string }[];
    for (const r of rows) {
      if (r.kind !== "host" && r.kind !== "payTo") continue;
      let strikes: StoredStrike[];
      try {
        strikes = (JSON.parse(r.data) as { strikes?: StoredStrike[] }).strikes ?? [];
      } catch {
        continue;
      }
      let value: string;
      try {
        value = normalizeTarget(r.kind, r.value);
      } catch {
        continue;
      }
      const key = `${r.kind}|${value}`;
      for (const s of strikes) {
        if (!(s.at >= from)) continue;
        const e = out.get(key) ?? { kind: r.kind as FlagKind, value, evidence: [] };
        e.evidence.push({ account: r.account, at: s.at, reason: s.reason, ...(s.evidence ? { url: s.evidence.url, amount: s.evidence.amount, nonce: s.evidence.nonce } : {}) });
        out.set(key, e);
      }
    }
    return out;
  }

  /** Bildirimi etkileyen (son kaldırmadan sonraki) kanıtlar. */
  evidence(kind: FlagKind, value: string): Evidence[] {
    const v = normalizeTarget(kind, value);
    const cf = this.get(kind, v)?.countFrom ?? 0;
    return (this.#reports().get(`${kind}|${v}`)?.evidence ?? []).filter((e) => e.at >= cf).sort((a, b) => b.at - a.at);
  }

  /**
   * Eşiği aşanları bildirir (yeni bildirimler döner). Bildirilmiş olanlar kendiliğinden kalkmaz; sadece hesap sayısı
   * güncellenir. Kaldırılmış (cleared) olanlar, kaldırmadan SONRAKİ puanlarla yeniden eşiği aşarsa tekrar bildirilir.
   */
  recompute(): ReportFlag[] {
    const now = this.#now();
    const fresh: ReportFlag[] = [];
    for (const { kind, value, evidence } of this.#reports().values()) {
      const cur = this.get(kind, value);
      const cf = cur?.countFrom ?? 0;
      const accounts = new Set(evidence.filter((e) => e.at >= cf).map((e) => e.account)).size;
      if (cur?.status === "flagged") {
        if (accounts > cur.accounts) this.#db.prepare("UPDATE reputation_flags SET accounts = ? WHERE kind = ? AND value = ?").run(accounts, kind, value);
        continue;
      }
      if (accounts < this.#threshold) continue;
      this.#db.prepare(
        `INSERT INTO reputation_flags (kind, value, status, flagged_at, accounts, count_from) VALUES (?, ?, 'flagged', ?, ?, ?)
         ON CONFLICT(kind, value) DO UPDATE SET status = 'flagged', flagged_at = excluded.flagged_at, accounts = excluded.accounts,
           cleared_at = NULL, cleared_by = NULL, note = NULL, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL`,
      ).run(kind, value, now, accounts, cf);
      const f = this.get(kind, value)!;
      fresh.push(f);
      this.#notify(f);
    }
    return fresh;
  }

  /** Bu host ya da payTo şu an bildirilmiş mi? (Ödeme anında; ucuz, sadece bayrak tablosu.) */
  check(host: string | undefined, payTo?: string): PublicFlag[] {
    const out: PublicFlag[] = [];
    const add = (kind: FlagKind, value: string) => {
      const f = this.get(kind, value);
      if (f?.status === "flagged") out.push({ kind, value: f.value, since: f.flaggedAt });
    };
    if (host) add("host", host);
    if (payTo && isAddress(payTo, { strict: false })) add("payTo", payTo);
    return out;
  }

  /** Satıcı itirazı. Çağıran (panel) alan adının/adresin bu hesaba ait olduğunu doğrulamış olmalı. */
  appeal(account: string, kind: FlagKind, value: string, text: string): ReportFlag {
    const f = this.get(kind, value);
    if (!f || f.status !== "flagged") throw new ReputationError("bu kayıt için açık bir bildirim yok", 404);
    const t = text.trim();
    if (t.length < 10 || t.length > 2000) throw new ReputationError("itiraz metni 10–2000 karakter olmalı");
    this.#db.prepare("UPDATE reputation_flags SET appeal_text = ?, appeal_at = ?, appeal_account = ? WHERE kind = ? AND value = ?").run(t, this.#now(), account, f.kind, f.value);
    return this.get(kind, value)!;
  }

  /**
   * Yönetici kararı. "clear": bildirim kalkar, o ana kadarki puanlar bir daha sayılmaz. "keep": bildirim kalır, not ve
   * itiraz yanıtı kaydedilir (itiraz kapanır). İtiraz olmadan da verilebilir (yönetici kendisi inceler).
   */
  decide(admin: string, kind: FlagKind, value: string, decision: "clear" | "keep", note: string): ReportFlag {
    const f = this.get(kind, value);
    if (!f || f.status !== "flagged") throw new ReputationError("bu kayıt için açık bir bildirim yok", 404);
    const n = note.trim().slice(0, 1000) || null;
    const now = this.#now();
    if (decision === "clear")
      this.#db.prepare("UPDATE reputation_flags SET status = 'cleared', cleared_at = ?, cleared_by = ?, note = ?, count_from = ?, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL WHERE kind = ? AND value = ?")
        .run(now, admin, n, now + 1, f.kind, f.value);
    else this.#db.prepare("UPDATE reputation_flags SET note = ?, cleared_by = ?, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL WHERE kind = ? AND value = ?").run(n, admin, f.kind, f.value);
    return this.get(kind, value)!;
  }

  /** Yönetim listesi: itirazlılar önce, sonra en yeni bildirimler. */
  list(o: { status?: "flagged" | "cleared"; limit?: number } = {}): ReportFlag[] {
    const rows = this.#db
      .prepare(`SELECT * FROM reputation_flags WHERE status = ? ORDER BY (appeal_at IS NULL), appeal_at, flagged_at DESC LIMIT ?`)
      .all(o.status ?? "flagged", o.limit ?? 200) as FlagRow[];
    return rows.map(toFlag);
  }

  /** Eşiğe yaklaşanlar (bildirilmemiş, en az 1 hesap): yöneticinin kendiliğinden inceleyebilmesi için. */
  watchlist(limit = 50): { kind: FlagKind; value: string; accounts: number; last: number }[] {
    const out: { kind: FlagKind; value: string; accounts: number; last: number }[] = [];
    for (const { kind, value, evidence } of this.#reports().values()) {
      const cur = this.get(kind, value);
      if (cur?.status === "flagged") continue;
      const ev = evidence.filter((e) => e.at >= (cur?.countFrom ?? 0));
      if (!ev.length) continue;
      out.push({ kind, value, accounts: new Set(ev.map((e) => e.account)).size, last: Math.max(...ev.map((e) => e.at)) });
    }
    return out.sort((a, b) => b.accounts - a.accounts || b.last - a.last).slice(0, limit);
  }
}
