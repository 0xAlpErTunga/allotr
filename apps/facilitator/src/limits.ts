// Basit sabit pencereli hız sınırlayıcı (tek süreç, bellek içi). Barındırılan facilitator'da IP ve anahtar başına.
// Yeniden başlatmada sıfırlanır; tek makine varsayımı (docs/design/hosted-facilitator.md → "Hız sınırları").

export class RateLimiter {
  #hits = new Map<string, { start: number; count: number }>();
  #limit: number;
  #windowMs: number;
  #now: () => number;
  #lastSweep = 0;

  constructor(limit: number, windowMs: number, now: () => number = Date.now) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Bu anahtar için bir istek say; sınır aşıldıysa kalan bekleme süresi (sn), değilse 0. */
  hit(key: string): number {
    const t = this.#now();
    if (t - this.#lastSweep > this.#windowMs) this.#sweep(t);
    const e = this.#hits.get(key);
    if (!e || t - e.start >= this.#windowMs) {
      this.#hits.set(key, { start: t, count: 1 });
      return 0;
    }
    e.count++;
    return e.count > this.#limit ? Math.ceil((e.start + this.#windowMs - t) / 1000) : 0;
  }

  #sweep(t: number) {
    this.#lastSweep = t;
    for (const [k, e] of this.#hits) if (t - e.start >= this.#windowMs) this.#hits.delete(k);
  }
}

export type FacilitatorLimits = {
  /** İstemci IP'si (vekil arkasında vekilin eklediği başlıktan; doğrudan bağlantıda sabit "local"). */
  clientIp: (req: Request) => string;
  perIpPerMinute?: number; // /verify, /supported, /pricing (varsayılan 120)
  badAuthPerIpPerMinute?: number; // geçersiz anahtarla /settle denemesi (varsayılan 30)
  settlePerKeyPerSecond?: number; // (varsayılan 10)
  settlePerKeyPerMinute?: number; // (varsayılan 300)
  now?: () => number;
};
