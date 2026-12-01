// Harcama cüzdanı (isteğe bağlı eklenti): agent'ın kendi adresindeki küçük bakiye ("cepteki harçlık").
//
// Ödemeden önce bakiyeye bakar; yetmiyorsa ya da eşiğin altına düşecekse DOLDURUR, sonra ödeme
// normal EIP-3009 ile bu bakiyeden yapılır. Doldurmanın NASIL yapıldığını bilmez: dışarıdan bir
// fonksiyon alır (delegasyonla kullanıcının cüzdanından, bir hazineden, elle...). Bu sayede istemci
// kütüphanesi hiçbir servise ya da cüzdan türüne bağımlı değildir.

export type SpendingWalletOptions = {
  balanceOf: () => Promise<bigint>; // harcama cüzdanının güncel bakiyesi (zincirden)
  // Doldur ve zincirde onaylanınca dön. Kaynak istenenden AZ aktarabiliyorsa (ör. birden çok izne bölünen doldurmada
  // biri başarısız oldu) gerçekte aktarılan tutarı `amount` ile bildirir; ödemeye yetmezse ödeme reddedilir.
  // `fee`: kaynağın aldığı gönderim ücreti (bilgi için; bakiyeye girmez, onTopUp'a iletilir).
  topUp: (amount: bigint) => Promise<{ txHash: string; via?: string; amount?: bigint; fee?: bigint }>;
  threshold: bigint; // ödemeden sonra bakiye bunun altına düşecekse önceden doldur
  // Doldurma miktarı (ikisi birlikte de verilebilir; büyük olan geçerli):
  //   target      ödemeden sonraki bakiyeyi bu seviyeye tamamla ("tampon hedefi"; önerilen: doldurma sayısı ve gas azalır)
  //   topUpAmount her doldurmada en az bu kadar
  target?: bigint;
  topUpAmount?: bigint;
  maxTopUp?: bigint; // tek doldurmada en fazla (güvenlik sınırı)
  // İsteğe bağlı arka plan doldurması: ödemeden sonra bakiye eşiğin üstünde kalıyor ama bunun altına düşüyorsa ödeme
  // BEKLEMEDEN yapılır ve doldurma arka planda başlar (≥ threshold olmalı). Verilmezse doldurma sadece ödemenin önünde.
  prefillBelow?: bigint;
  onBackgroundError?: (e: Error) => void; // arka plan doldurması başarısız oldu (ödeme etkilenmez)
  // İsteğe bağlı: kaynaktan şu an en fazla ne kadar doldurulabilir (ör. zincirdeki iznin günlük kalanı).
  // Verilirse doldurma bununla sınırlanır; ödemeye yetmiyorsa doldurma denenmeden reddedilir.
  maxAvailable?: () => Promise<bigint>;
  onTopUp?: (info: { amount: bigint; txHash: string; via?: string; fee?: bigint; balanceBefore: bigint }) => void;
  // İsteğe bağlı: kalan parayı sahibine geri gönder (refundAll için). Nasıl gönderildiğini bilmez.
  // Kısmi iade yapılabildiyse gerçekte iade edilen tutar `amount` ile bildirilir. Kaynak iadeden bir ücret kestiyse
  // (ör. relay'in birikmiş kullanım ücreti) `fee` ile: cüzdandan çıkan = amount + fee.
  refund?: (amount: bigint) => Promise<{ txHash: string; amount?: bigint; fee?: bigint }>;
};

export type RefundOutcome =
  | { refunded: true; amount: bigint; txHash: string; fee?: bigint }
  | { refunded: false; reason: string };

export class TopUpError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "TopUpError";
    this.cause = cause;
  }
}

// Bir ödeme için ayrılan bakiyeyi serbest bırakır (ödeme bittiğinde çağrılır; birden çok çağrı zararsız).
export type Release = () => void;

export type SpendingWalletLimits = Pick<SpendingWalletOptions, "threshold" | "target" | "topUpAmount" | "maxTopUp" | "prefillBelow">;

function checkLimits(l: SpendingWalletLimits) {
  if (l.threshold < 0n) throw new RangeError("eşik negatif olamaz");
  if (l.prefillBelow !== undefined && l.prefillBelow < l.threshold) throw new RangeError("arka plan doldurma eşiği, doldurma eşiğinden küçük olamaz");
  if (l.target !== undefined && l.target < l.threshold) throw new RangeError("tampon hedefi eşikten küçük olamaz");
  if (l.maxTopUp !== undefined && l.target !== undefined && l.target > l.maxTopUp) throw new RangeError("tampon hedefi tek doldurma sınırını aşamaz");
}

export function createSpendingWallet(options: SpendingWalletOptions) {
  checkLimits(options);
  // Ayarlar çalışırken değiştirilebilir (setLimits): ör. kullanıcı panelden tampon hedefini büyütür.
  const opts = { ...options };
  // Aynı anda gelen ödemeler "kontrol et → doldur → ayır" adımlarını sırayla yapar.
  let lock: Promise<unknown> = Promise.resolve();
  // Yoldaki ödemeler: imzalanmış (ya da imzalanmak üzere) ama sonucu henüz gelmemiş tutarlar.
  // Zincirdeki bakiye bunları henüz göstermez; saymazsak eşzamanlı üç ödeme aynı 0.019'u "yeterli" görür
  // ve birlikte 0.03 imzalar (canlıda yaşandı: biri insufficient_funds, biri tahsilatta revert).
  let inFlight = 0n;
  // Arka planda süren doldurma (en fazla bir tane). Bitince (başarılı ya da değil) undefined olur.
  let background: Promise<void> | undefined;

  /**
   * Doldurma miktarı: ödemeden sonraki bakiye (`after`) en az eşik olsun; hedef verildiyse hedefe tamamla; en az
   * topUpAmount. Hedef modeli: tampon bitene kadar doldurma yok → doldurma (ve gas) sayısı tampon / harcama oranında azalır.
   * `required`: ödemenin kendisi için şart olan kısım (arka plan doldurmasında 0). Sınırlar yetmiyorsa TopUpError.
   */
  async function topUpAmountFor(after: bigint, required: bigint, amount: bigint): Promise<bigint> {
    let need = opts.threshold - after;
    if (opts.target !== undefined && opts.target - after > need) need = opts.target - after;
    if (opts.topUpAmount !== undefined && need < opts.topUpAmount) need = opts.topUpAmount;
    if (opts.maxTopUp !== undefined && need > opts.maxTopUp) {
      if (opts.maxTopUp < required) throw new TopUpError(`ödeme (${amount}) tek doldurma sınırını aşıyor`, null);
      need = opts.maxTopUp;
    }
    if (opts.maxAvailable) {
      const cap = await opts.maxAvailable();
      if (need > cap) {
        if (cap < required) throw new TopUpError(`izin limiti yetmiyor: şu an en fazla ${cap} doldurulabilir, bu ödeme için ${required} gerekli`, null);
        need = cap;
      }
    }
    return need;
  }

  async function runTopUp(need: bigint, balance: bigint): Promise<bigint> {
    const r = await opts.topUp(need);
    const got = r.amount ?? need;
    opts.onTopUp?.({ amount: got, txHash: r.txHash, via: r.via, ...(r.fee !== undefined ? { fee: r.fee } : {}), balanceBefore: balance });
    return got;
  }

  /** Ödemeyi bekletmeden doldurmayı başlatır (zaten süren varsa bir şey yapmaz). */
  function startBackground(after: bigint, balance: bigint) {
    if (background) return;
    background = (async () => {
      try {
        const need = await topUpAmountFor(after, 0n, 0n);
        if (need > 0n) await runTopUp(need, balance);
      } catch (e) {
        opts.onBackgroundError?.(e as Error);
      } finally {
        background = undefined;
      }
    })();
  }

  async function ensureUnlocked(amount: bigint): Promise<Release> {
    let balance = await opts.balanceOf();
    let available = balance - inFlight; // başka ödemelere söz verilmemiş kısım
    let after = available - amount;
    if (after < opts.threshold && background) {
      // Arka planda zaten doldurma var: ikincisini başlatmak yerine onu bekle, bakiyeyi yeniden oku.
      await background;
      balance = await opts.balanceOf();
      available = balance - inFlight;
      after = available - amount;
    }
    if (after < opts.threshold) {
      const required = amount > available ? amount - available : 0n;
      const need = await topUpAmountFor(after, required, amount);
      try {
        const got = await runTopUp(need, balance);
        if (got < required) throw new TopUpError(`doldurma kısmi kaldı: ${got} aktarıldı, bu ödeme için ${required} gerekli`, null);
      } catch (e) {
        if (e instanceof TopUpError) throw e;
        throw new TopUpError(`doldurma başarısız: ${(e as Error).message}`, e);
      }
    } else if (opts.prefillBelow !== undefined && after < opts.prefillBelow) {
      startBackground(after, balance); // ödeme beklemez; bakiye eşiğin altına düşmeden tampon tazelenir
    }
    // Bu ödemenin tutarını ayır; sonuç gelince (başarılı ya da değil) serbest bırakılır.
    // Başarılıysa para zaten zincirde bakiyeden düşmüştür; başarısızsa bakiye duruyordur. İkisinde de
    // artık "yoldaki" saymaya gerek yok. (Başarısız bir çek sonradan bozdurulursa bakiye kendiliğinden
    // azalır; en kötü sonuç sonraki bir ödemenin erken doldurma yapmasıdır, para kaybı değil.)
    inFlight += amount;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      inFlight -= amount;
    };
  }

  return {
    // Bu tutarı ödemeye yetecek bakiyeyi garantiler (gerekirse doldurur) ve tutarı "yolda" olarak ayırır.
    // Dönen fonksiyon ödeme sonuçlanınca çağrılmalı.
    ensure(amount: bigint): Promise<Release> {
      const run = () => ensureUnlocked(amount);
      const p = lock.then(run, run);
      lock = p.catch(() => {});
      return p;
    },
    balance: () => opts.balanceOf(),
    limits: (): SpendingWalletLimits => ({ threshold: opts.threshold, target: opts.target, topUpAmount: opts.topUpAmount, maxTopUp: opts.maxTopUp, prefillBelow: opts.prefillBelow }),
    // Ayarları değiştirir (geçersizse RangeError, eski ayarlar kalır). Sıradaki ödemelerden itibaren geçerli.
    setLimits(l: Partial<SpendingWalletLimits>): void {
      const next = { threshold: opts.threshold, target: opts.target, topUpAmount: opts.topUpAmount, maxTopUp: opts.maxTopUp, prefillBelow: opts.prefillBelow, ...l };
      checkLimits(next);
      Object.assign(opts, next);
    },
    inFlight: () => inFlight,
    // Arka planda süren doldurma bitene kadar bekler (yoksa hemen döner).
    settled: async (): Promise<void> => {
      while (background) await background;
    },
    // Kalan bakiyeyi sahibine iade eder; `maxAmount` verilirse en fazla o kadar (ör. sadece bu izinden gelip
    // harcanmamış tutar — cüzdana başka kaynaktan gelen para iznin sahibine gitmesin). Aynı kilit altında çalışır:
    // iade sürerken yeni bir ödeme "bakiye yeterli" deyip imza atamaz; yolda ödeme varsa iade yapılmaz.
    refundAll(maxAmount?: bigint): Promise<RefundOutcome> {
      const run = async (): Promise<RefundOutcome> => {
        if (!opts.refund) return { refunded: false, reason: "iade yöntemi yapılandırılmamış" };
        if (inFlight > 0n) return { refunded: false, reason: "sonucu beklenen ödeme var" };
        while (background) await background; // arka plan doldurması bitmeden bakiye okunmaz (gelen parayı da kapsasın)
        const balance = await opts.balanceOf();
        const amount = maxAmount !== undefined && maxAmount < balance ? maxAmount : balance;
        if (amount <= 0n) return { refunded: false, reason: balance <= 0n ? "cüzdan boş" : "iade edilecek tutar yok" };
        const r = await opts.refund(amount);
        return { refunded: true, amount: r.amount ?? amount, txHash: r.txHash, ...(r.fee ? { fee: r.fee } : {}) };
      };
      const p = lock.then(run, run);
      lock = p.catch(() => {});
      return p;
    },
  };
}

export type SpendingWallet = ReturnType<typeof createSpendingWallet>;
