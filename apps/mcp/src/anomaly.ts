// Olağandışı davranış izleyicisi (her zaman açık). İki seviye:
//   bilgi/uyarı (warn)  orkestratöre araç sonucunda, kullanıcıya panelde gösterilir; ödemeler sürer
//   duraklatma (pause)  uyarı + o alt agent DURAKLATILIR: kullanıcı panelden "devam" diyene kadar her ödemesi onaya düşer
// Diğer alt agent'lar etkilenmez. Para kararı yine LLM'de değil: duraklatma sunucuda uygulanır.
//
// Süreye dayalı duraklatma YOK (2026-11-22 kararı): alt agent'ın payı zaten kesin sınırdır; hızlı harcamak ek para riski
// yaratmaz, sadece hızlı çalışan meşru agent'ı cezalandırırdı. Asıl risk israftır ve israf süreyle değil, ne alındığıyla
// anlaşılır. Duraklatma sadece satıcı kaynaklı ya da kural dışı durumlarda.
//
// Örüntüler (varsayılanlar ayarlanabilir):
//   budget     payın %50 / %80 / %100'ü harcandı (süreden bağımsız)   bilgi       her eşikte bir kez
//   duplicate  aynı içerik farklı adreslerden tekrar satın alındı       uyarı       10 dk'da ≥ 3 farklı adres
//   repeat     aynı adresi tekrar tekrar satın alma                     uyarı       10 dk'da ≥ 5
//   burst      kısa sürede çok ücretli istek                            uyarı       60 sn'de ≥ 30
//   share      payını aşmaya çalışan ardışık ödemeler                   duraklatma  10 dk'da ≥ 3 ret
//   unpaid     imzalanıp tahsil edilmeyen ödemeler                      duraklatma  10 dk'da ≥ 3 (satıcı çek toplayıp teslim etmiyor olabilir)
//   seller     kara listede ceza puanı olan satıcı                     duraklatma  ≥ 1 etkin puan

import { formatUnits } from "viem";
import { MemoryAnomalyStore, type AnomalyStore } from "./store.ts";

export type AnomalyKind = "budget" | "duplicate" | "burst" | "repeat" | "share" | "unpaid" | "seller";
export type Severity = "warn" | "pause";
export type Alert = { agent: string; kind: AnomalyKind; severity: Severity; message: string; at: number };

type Rule = { count: number; windowSec: number };
export type AnomalyOptions = {
  now?: () => number;
  burst?: Rule;
  repeat?: Rule;
  duplicate?: Rule;
  milestones?: number[]; // pay yüzdeleri, artan sırada
  store?: AnomalyStore; // duraklatılanlar, kilometre taşları ve son uyarılar kalıcı (kayan pencereler değil)
  share?: Rule;
  unpaid?: Rule;
};

type Ev = { agent: string; kind: "attempt" | "paid" | "unpaid" | "share" | "content"; url?: string; hash?: string; at: number };

export class AnomalyMonitor {
  readonly #now: () => number;
  readonly #rules: { burst: Rule; repeat: Rule; duplicate: Rule; share: Rule; unpaid: Rule };
  readonly #milestones: number[];
  #crossed = new Map<string, number>(); // agent → geçilen en yüksek pay yüzdesi eşiği
  #events: Ev[] = [];
  #paused = new Map<string, Alert>();
  #alerts: Alert[] = [];
  readonly #store: AnomalyStore;

  constructor(o: AnomalyOptions = {}) {
    this.#store = o.store ?? new MemoryAnomalyStore();
    const snap = this.#store.load();
    if (snap) {
      this.#paused = new Map(snap.paused.map((a) => [a.agent, a]));
      this.#crossed = new Map(snap.crossed);
      this.#alerts = snap.alerts;
    }
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#rules = {
      burst: o.burst ?? { count: 30, windowSec: 60 },
      repeat: o.repeat ?? { count: 5, windowSec: 600 },
      duplicate: o.duplicate ?? { count: 3, windowSec: 600 },
      share: o.share ?? { count: 3, windowSec: 600 },
      unpaid: o.unpaid ?? { count: 3, windowSec: 600 },
    };
    this.#milestones = o.milestones ?? [50, 80, 100];
  }

  #recent(agent: string, kind: Ev["kind"], windowSec: number, url?: string): Ev[] {
    const since = this.#now() - windowSec;
    return this.#events.filter((e) => e.agent === agent && e.kind === kind && e.at > since && (url === undefined || e.url === url));
  }

  #push(e: Omit<Ev, "at">) {
    const t = this.#now();
    this.#events.push({ ...e, at: t });
    // eski olayları at (en uzun pencereden eski)
    const keep = t - Math.max(...Object.values(this.#rules).map((r) => r.windowSec));
    if (this.#events.length > 2000) this.#events = this.#events.filter((x) => x.at > keep);
  }

  #raise(agent: string, kind: AnomalyKind, severity: Severity, message: string): Alert {
    const alert = { agent, kind, severity, message, at: this.#now() };
    this.#alerts.push(alert);
    if (this.#alerts.length > 200) this.#alerts = this.#alerts.slice(-200);
    if (severity === "pause" && !this.#paused.has(agent)) this.#paused.set(agent, alert);
    this.#save();
    return alert;
  }

  /** Ödeme denemesi (imzadan önce): burst kontrolü (sadece uyarı). */
  attempt(agent: string): Alert | null {
    this.#push({ agent, kind: "attempt" });
    const r = this.#rules.burst;
    const n = this.#recent(agent, "attempt", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "burst", "warn", `${r.windowSec} sn içinde ${n} ücretli istek`) : null;
  }

  /** Tahsil edilen ödeme: aynı adresi tekrar satın alma (uyarı). */
  paid(agent: string, url: string): Alert | null {
    this.#push({ agent, kind: "paid", url });
    const r = this.#rules.repeat;
    const n = this.#recent(agent, "paid", r.windowSec, url).length;
    return n === r.count ? this.#raise(agent, "repeat", "warn", `aynı adres ${Math.round(r.windowSec / 60)} dk içinde ${n} kez satın alındı: ${url}`) : null;
  }

  /** Ödenen cevabın içerik özeti: aynı içerik farklı adreslerden tekrar alınıyorsa israf (uyarı). */
  content(agent: string, url: string, hash: string): Alert | null {
    const r = this.#rules.duplicate;
    const urlsWithSame = () => new Set(this.#recent(agent, "content", r.windowSec).filter((e) => e.hash === hash).map((e) => e.url));
    const before = urlsWithSame();
    this.#push({ agent, kind: "content", url, hash });
    // Sadece yeni bir adres sayıyı eşiğe ulaştırdığında bir kez uyar (aynı adresin tekrarı "repeat" kuralının işi).
    if (before.has(url) || before.size + 1 !== r.count) return null;
    return this.#raise(agent, "duplicate", "warn", `aynı içerik ${Math.round(r.windowSec / 60)} dk içinde ${r.count} farklı adresten satın alındı (son: ${url})`);
  }

  /**
   * Pay kilometre taşı: harcanan / pay yeni bir eşiği geçtiyse bilgi. Süreden bağımsız; orkestratör "beklenen bu muydu?"
   * diye karar verir. Pay büyütülüp oran eşiğin altına inerse eşik yeniden geçildiğinde tekrar bildirilir.
   */
  milestone(agent: string, spent: bigint, share: bigint, detail?: string): Alert | null {
    if (share <= 0n) return null;
    const pct = Number((spent * 100n) / share);
    const reached = this.#milestones.filter((m) => pct >= m).at(-1) ?? 0;
    const prev = this.#crossed.get(agent) ?? 0;
    if (reached !== prev) (this.#crossed.set(agent, reached), this.#save());
    if (reached <= prev) return null;
    return this.#raise(agent, "budget", "warn", `payının %${pct}'ini harcadı (${formatUnits(spent, 6)} / ${formatUnits(share, 6)} USDC${detail ? `; ${detail}` : ""})`);
  }

  unpaid(agent: string, url: string): Alert | null {
    this.#push({ agent, kind: "unpaid", url });
    const r = this.#rules.unpaid;
    const n = this.#recent(agent, "unpaid", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "unpaid", "pause", `${Math.round(r.windowSec / 60)} dk içinde ${n} ödeme imzalandı ama tahsil edilmedi (son: ${url})`) : null;
  }

  shareRejected(agent: string): Alert | null {
    this.#push({ agent, kind: "share" });
    const r = this.#rules.share;
    const n = this.#recent(agent, "share", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "share", "pause", `payını aşmaya çalışan ${n} ödeme ${Math.round(r.windowSec / 60)} dk içinde reddedildi`) : null;
  }

  seller(agent: string, url: string, strikes: number): Alert | null {
    return strikes > 0 ? this.#raise(agent, "seller", "pause", `satıcının kara listede ${strikes} etkin ceza puanı var: ${url}`) : null;
  }

  isPaused(agent: string): Alert | undefined {
    return this.#paused.get(agent);
  }

  resume(agent: string): boolean {
    const r = this.#paused.delete(agent);
    if (r) this.#save();
    return r;
  }

  #save() {
    this.#store.save({ paused: [...this.#paused.values()], crossed: [...this.#crossed], alerts: this.#alerts.slice(-50) });
  }

  paused(): Alert[] {
    return [...this.#paused.values()];
  }

  alerts(limit = 20): Alert[] {
    return this.#alerts.slice(-limit).reverse();
  }
}
