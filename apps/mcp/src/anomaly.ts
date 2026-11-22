// Olağandışı davranış izleyicisi (her zaman açık). Bir alt agent'ta şüpheli bir örüntü görülünce:
//   1. uyarı oluşturulur (orkestratöre araç sonucunda, kullanıcıya panelde gösterilir)
//   2. o alt agent DURAKLATILIR: kullanıcı panelden "devam" diyene kadar her ödemesi kullanıcı onayına düşer.
// Diğer alt agent'lar etkilenmez. Para kararı yine LLM'de değil: duraklatma sunucuda uygulanır.
//
// Örüntüler (varsayılanlar ayarlanabilir):
//   burst        kısa sürede çok ücretli istek            (60 sn'de ≥ 10)
//   repeat       aynı URL'yi tekrar tekrar satın alma      (10 dk'da ≥ 3)
//   share        payını aşmaya çalışan ardışık ödemeler     (10 dk'da ≥ 3 ret)
//   unpaid       imzalanıp tahsil edilmeyen ödemeler        (10 dk'da ≥ 3; satıcı çek toplayıp teslim etmiyor olabilir)
//   seller       kara listede ceza puanı olan satıcı       (≥ 1 etkin puan)

export type AnomalyKind = "burst" | "repeat" | "share" | "unpaid" | "seller";
export type Alert = { agent: string; kind: AnomalyKind; message: string; at: number };

type Rule = { count: number; windowSec: number };
export type AnomalyOptions = {
  now?: () => number;
  burst?: Rule;
  repeat?: Rule;
  share?: Rule;
  unpaid?: Rule;
};

export class AnomalyMonitor {
  readonly #now: () => number;
  readonly #rules: Required<Omit<AnomalyOptions, "now">>;
  #events: { agent: string; kind: "attempt" | "paid" | "unpaid" | "share"; url?: string; at: number }[] = [];
  #paused = new Map<string, Alert>();
  #alerts: Alert[] = [];

  constructor(o: AnomalyOptions = {}) {
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#rules = {
      burst: o.burst ?? { count: 10, windowSec: 60 },
      repeat: o.repeat ?? { count: 3, windowSec: 600 },
      share: o.share ?? { count: 3, windowSec: 600 },
      unpaid: o.unpaid ?? { count: 3, windowSec: 600 },
    };
  }

  #count(agent: string, kind: string, windowSec: number, url?: string) {
    const since = this.#now() - windowSec;
    return this.#events.filter((e) => e.agent === agent && e.kind === kind && e.at > since && (url === undefined || e.url === url)).length;
  }

  #push(agent: string, kind: "attempt" | "paid" | "unpaid" | "share", url?: string) {
    const t = this.#now();
    this.#events.push({ agent, kind, url, at: t });
    // eski olayları at (en uzun pencereden eski)
    const keep = t - Math.max(...Object.values(this.#rules).map((r) => r.windowSec));
    if (this.#events.length > 2000) this.#events = this.#events.filter((e) => e.at > keep);
  }

  #raise(agent: string, kind: AnomalyKind, message: string): Alert {
    const alert = { agent, kind, message, at: this.#now() };
    this.#alerts.push(alert);
    if (!this.#paused.has(agent)) this.#paused.set(agent, alert);
    return alert;
  }

  /** Ödeme denemesi (imzadan önce): burst kontrolü. */
  attempt(agent: string): Alert | null {
    this.#push(agent, "attempt");
    const r = this.#rules.burst;
    const n = this.#count(agent, "attempt", r.windowSec);
    return n === r.count ? this.#raise(agent, "burst", `${r.windowSec} sn içinde ${n} ücretli istek`) : null;
  }

  paid(agent: string, url: string): Alert | null {
    this.#push(agent, "paid", url);
    const r = this.#rules.repeat;
    const n = this.#count(agent, "paid", r.windowSec, url);
    return n === r.count ? this.#raise(agent, "repeat", `aynı adres ${Math.round(r.windowSec / 60)} dk içinde ${n} kez satın alındı: ${url}`) : null;
  }

  unpaid(agent: string, url: string): Alert | null {
    this.#push(agent, "unpaid", url);
    const r = this.#rules.unpaid;
    const n = this.#count(agent, "unpaid", r.windowSec);
    return n === r.count ? this.#raise(agent, "unpaid", `${Math.round(r.windowSec / 60)} dk içinde ${n} ödeme imzalandı ama tahsil edilmedi (son: ${url})`) : null;
  }

  shareRejected(agent: string): Alert | null {
    this.#push(agent, "share");
    const r = this.#rules.share;
    const n = this.#count(agent, "share", r.windowSec);
    return n === r.count ? this.#raise(agent, "share", `payını aşmaya çalışan ${n} ödeme ${Math.round(r.windowSec / 60)} dk içinde reddedildi`) : null;
  }

  seller(agent: string, url: string, strikes: number): Alert | null {
    return strikes > 0 ? this.#raise(agent, "seller", `satıcının kara listede ${strikes} etkin ceza puanı var: ${url}`) : null;
  }

  isPaused(agent: string): Alert | undefined {
    return this.#paused.get(agent);
  }

  resume(agent: string): boolean {
    return this.#paused.delete(agent);
  }

  paused(): Alert[] {
    return [...this.#paused.values()];
  }

  alerts(limit = 20): Alert[] {
    return this.#alerts.slice(-limit).reverse();
  }
}
