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
};

export class TopUpError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "TopUpError";
    this.cause = cause;
  }
}

export function createSpendingWallet(opts: SpendingWalletOptions) {
  // Aynı anda gelen iki ödeme ikişer kez doldurmasın diye "kontrol et → doldur" sıraya konur.
  let lock: Promise<unknown> = Promise.resolve();

  async function ensureUnlocked(amount: bigint) {
    const balance = await opts.balanceOf();
    const after = balance - amount;
    if (after >= opts.threshold) return; // yeterli, doldurma yok

    // Eksik + eşik kadar doldur; ama en az topUpAmount.
    let need = opts.threshold - after;
    if (need < opts.topUpAmount) need = opts.topUpAmount;
    if (opts.maxTopUp !== undefined && need > opts.maxTopUp) {
      if (balance + opts.maxTopUp < amount) throw new TopUpError(`ödeme (${amount}) tek doldurma sınırını aşıyor`, null);
      need = opts.maxTopUp;
    }
    try {
      const r = await opts.topUp(need);
      opts.onTopUp?.({ amount: need, txHash: r.txHash, via: r.via, balanceBefore: balance });
    } catch (e) {
      throw new TopUpError(`doldurma başarısız: ${(e as Error).message}`, e);
    }
  }

  return {
    // Bu tutarı ödemeye yetecek bakiyeyi garantiler (gerekirse doldurur).
    ensure(amount: bigint): Promise<void> {
      const run = () => ensureUnlocked(amount);
      const p = lock.then(run, run);
      lock = p.catch(() => {});
      return p;
    },
    balance: () => opts.balanceOf(),
  };
}

export type SpendingWallet = ReturnType<typeof createSpendingWallet>;
