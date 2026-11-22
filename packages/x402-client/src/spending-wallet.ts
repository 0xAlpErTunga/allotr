// Harcama cüzdanı (isteğe bağlı eklenti): agent'ın kendi adresindeki küçük bakiye ("cepteki harçlık").
//
// Ödemeden önce bakiyeye bakar; yetmiyorsa ya da eşiğin altına düşecekse DOLDURUR, sonra ödeme
// normal EIP-3009 ile bu bakiyeden yapılır. Doldurmanın NASIL yapıldığını bilmez: dışarıdan bir
// fonksiyon alır (delegasyonla kullanıcının cüzdanından, bir hazineden, elle...). Bu sayede istemci
// kütüphanesi hiçbir servise ya da cüzdan türüne bağımlı değildir.

export type SpendingWalletOptions = {
  balanceOf: () => Promise<bigint>; // harcama cüzdanının güncel bakiyesi (zincirden)
  topUp: (amount: bigint) => Promise<{ txHash: string; via?: string }>; // doldur ve zincirde onaylanınca dön
  threshold: bigint; // ödemeden sonra bakiye bunun altına düşecekse önceden doldur
  topUpAmount: bigint; // her doldurmada en az bu kadar
  maxTopUp?: bigint; // tek doldurmada en fazla (güvenlik sınırı)
  onTopUp?: (info: { amount: bigint; txHash: string; via?: string; balanceBefore: bigint }) => void;
  // İsteğe bağlı: kalan parayı sahibine geri gönder (refundAll için). Nasıl gönderildiğini bilmez.
  refund?: (amount: bigint) => Promise<{ txHash: string }>;
};

export type RefundOutcome =
  | { refunded: true; amount: bigint; txHash: string }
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

export function createSpendingWallet(opts: SpendingWalletOptions) {
  // Aynı anda gelen ödemeler "kontrol et → doldur → ayır" adımlarını sırayla yapar.
  let lock: Promise<unknown> = Promise.resolve();
  // Yoldaki ödemeler: imzalanmış (ya da imzalanmak üzere) ama sonucu henüz gelmemiş tutarlar.
  // Zincirdeki bakiye bunları henüz göstermez; saymazsak eşzamanlı üç ödeme aynı 0.019'u "yeterli" görür
  // ve birlikte 0.03 imzalar (canlıda yaşandı: biri insufficient_funds, biri tahsilatta revert).
  let inFlight = 0n;

  async function ensureUnlocked(amount: bigint): Promise<Release> {
    const balance = await opts.balanceOf();
    const available = balance - inFlight; // başka ödemelere söz verilmemiş kısım
    const after = available - amount;
    if (after < opts.threshold) {
      // Eksik + eşik kadar doldur; ama en az topUpAmount.
      let need = opts.threshold - after;
      if (need < opts.topUpAmount) need = opts.topUpAmount;
      if (opts.maxTopUp !== undefined && need > opts.maxTopUp) {
        if (available + opts.maxTopUp < amount) throw new TopUpError(`ödeme (${amount}) tek doldurma sınırını aşıyor`, null);
        need = opts.maxTopUp;
      }
      try {
        const r = await opts.topUp(need);
        opts.onTopUp?.({ amount: need, txHash: r.txHash, via: r.via, balanceBefore: balance });
      } catch (e) {
        throw new TopUpError(`doldurma başarısız: ${(e as Error).message}`, e);
      }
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
    inFlight: () => inFlight,
    // Kalan bakiyeyi sahibine iade eder; `maxAmount` verilirse en fazla o kadar (ör. sadece bu izinden gelip
    // harcanmamış tutar — cüzdana başka kaynaktan gelen para iznin sahibine gitmesin). Aynı kilit altında çalışır:
    // iade sürerken yeni bir ödeme "bakiye yeterli" deyip imza atamaz; yolda ödeme varsa iade yapılmaz.
    refundAll(maxAmount?: bigint): Promise<RefundOutcome> {
      const run = async (): Promise<RefundOutcome> => {
        if (!opts.refund) return { refunded: false, reason: "iade yöntemi yapılandırılmamış" };
        if (inFlight > 0n) return { refunded: false, reason: "sonucu beklenen ödeme var" };
        const balance = await opts.balanceOf();
        const amount = maxAmount !== undefined && maxAmount < balance ? maxAmount : balance;
        if (amount <= 0n) return { refunded: false, reason: balance <= 0n ? "cüzdan boş" : "iade edilecek tutar yok" };
        const r = await opts.refund(amount);
        return { refunded: true, amount, txHash: r.txHash };
      };
      const p = lock.then(run, run);
      lock = p.catch(() => {});
      return p;
    },
  };
}

export type SpendingWallet = ReturnType<typeof createSpendingWallet>;
