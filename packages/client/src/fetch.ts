// createPaidFetch: normal fetch gibi kullanılan, 402 cevaplarını politikaya göre otomatik ödeyen fonksiyon.
//
//   const paidFetch = createPaidFetch({ signer: account, policy: { assets: [BASE_SEPOLIA_USDC], maxPerRequest: usdc("0.05") } });
//   const res = await paidFetch("http://localhost:4021/api/joke");
//
// Akış:
//   1. İsteği normal gönder. 402 değilse cevabı olduğu gibi döndür.
//   2. PAYMENT-REQUIRED'ı çöz → politikaya uyan şartı seç (uymuyorsa PolicyRejectedError).
//   3. Onay eşiği varsa sor (hayır → PolicyRejectedError).
//   4. Bütçeden ayır (yetmiyorsa BudgetExceededError). İmza ancak bundan SONRA atılır.
//   5. Çeki imzala, aynı isteği PAYMENT-SIGNATURE ile tekrarla.
//   6. PAYMENT-RESPONSE success → deftere "spent". Değilse "reserved" kalır; süre dolunca reconcile() karar verir.

import { getAddress, type Address, type Hex, type TypedDataDomain } from "viem";
import {
  HEADERS, X402_VERSION, authorizationTypes, decodeHeader, encodeHeader, randomNonce,
  type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettleResponse,
} from "@allotr/shared";
import { selectRequirement, type Policy, type Rejection } from "./policy.ts";
import { Ledger, type AuthorizationChecker, type LedgerEntry, type LedgerStore, type ReconcileResult, type SettlementVerifier } from "./ledger.ts";
import { Blocklist, describeBan, type StrikeOutcome } from "./blocklist.ts";
import type { SpendingWallet } from "./spending-wallet.ts";

// İmza atabilen herhangi bir şey. viem'in privateKeyToAccount() çıktısı bunu karşılar; ileride bir
// donanım cüzdanı ya da yönetilen cüzdan (KMS, CDP) da aynı arayüzle takılabilir.
export type Signer = {
  address: Address;
  signTypedData(args: {
    domain: TypedDataDomain;
    types: typeof authorizationTypes;
    primaryType: "TransferWithAuthorization";
    message: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
  }): Promise<Hex>;
};

export class PolicyRejectedError extends Error {
  readonly url: string;
  readonly rejections: Rejection[];
  constructor(url: string, rejections: Rejection[], message?: string) {
    super(message ?? `ödeme politikası reddetti (${url}): ${rejections.map((r) => r.reason).join("; ") || "uygun seçenek yok"}`);
    this.name = "PolicyRejectedError";
    this.url = url;
    this.rejections = rejections;
  }
}

export type PaymentEvent =
  | { type: "payment-required"; url: string; paymentRequired: PaymentRequired }
  | { type: "signed"; url: string; entry: LedgerEntry }
  | { type: "paid"; url: string; entry: LedgerEntry; receipt: SettleResponse; status: number }
  | { type: "unpaid"; url: string; entry: LedgerEntry; status: number; receipt?: SettleResponse }
  | { type: "strike"; outcome: StrikeOutcome; entry: LedgerEntry };

export type PaidFetchOptions = {
  signer: Signer;
  policy: Policy;
  ledgerStore?: LedgerStore;
  isAuthorizationUsed?: AuthorizationChecker; // reconcile() için zincir okuyucu
  verifySettlement?: SettlementVerifier; // reconcile(): sunucunun "işlem yolda" kanıtını zincirde doğrular
  fetch?: typeof fetch; // testlerde sahte fetch vermek için
  onEvent?: (e: PaymentEvent) => void;
  now?: () => number;
  blocklist?: Blocklist; // verilmezse bellekte bir tane oluşturulur
  autoBlock?: boolean; // kanıtsız tahsilatta sunucuya ceza puanı ver (varsayılan: true)
  // İsteğe bağlı: imzadan önce harcama cüzdanında yeterli bakiye olduğundan emin ol (gerekirse doldur).
  // ensure() bir serbest bırakma fonksiyonu döndürebilir: ödeme sonuçlanınca çağrılır ("yoldaki" tutar düşer).
  spendingWallet?: { ensure(amount: bigint): Promise<(() => void) | void> };
};

export type PaidFetch = ((input: string | URL, init?: RequestInit) => Promise<Response>) & {
  ledger: Ledger;
  blocklist: Blocklist;
  reconcile(): Promise<ReconcileResult & { strikes: StrikeOutcome[] }>;
};

export function createPaidFetch(opts: PaidFetchOptions): PaidFetch {
  const baseFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const ledger = new Ledger({ store: opts.ledgerStore, budget: opts.policy.budget, now });
  const blocklist = opts.blocklist ?? new Blocklist({ now });
  const emit = opts.onEvent ?? (() => {});

  const paidFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.body instanceof ReadableStream)
      throw new Error("ödemeli isteklerde gövde tekrar gönderilebilmeli (string/bytes); stream desteklenmiyor");

    // ── 1. Normal istek ───────────────────────────────────────────────────
    const first = await baseFetch(url, init);
    if (first.status !== 402) return first;
    const header = first.headers.get(HEADERS.paymentRequired);
    if (!header) return first; // x402 olmayan bir 402

    let pr: PaymentRequired;
    try {
      pr = decodeHeader<PaymentRequired>(header);
    } catch {
      return first;
    }
    if (pr.x402Version !== X402_VERSION) return first;
    emit({ type: "payment-required", url, paymentRequired: pr });

    // ── 2. Kara liste + politika ──────────────────────────────────────────
    const blockedRejections: Rejection[] = [];
    const candidates: PaymentRequirements[] = [];
    for (const r of pr.accepts ?? []) {
      const hit = await blocklist.check(url, r.payTo);
      if (hit)
        blockedRejections.push({
          requirement: r,
          reason: `kara listede (${hit.kind} ${hit.value}, ${hit.strikes.length} olay, yasak: ${describeBan(hit.bannedUntil, now())})`,
        });
      else candidates.push(r);
    }
    const sel = selectRequirement(candidates, url, opts.policy);
    if (!sel.ok) throw new PolicyRejectedError(url, [...blockedRejections, ...sel.rejections]);
    const { requirement, asset, amount } = sel;

    // ── 3. Onay eşiği ─────────────────────────────────────────────────────
    const c = opts.policy.confirmAbove;
    if (c && amount > c.threshold && !(await c.confirm({ url, requirement, amount, asset }))) {
      throw new PolicyRejectedError(url, [{ requirement, reason: "onay verilmedi" }], `ödeme onaylanmadı (${url})`);
    }

    // ── 4. Bütçeden ayır (imzadan önce!) ──────────────────────────────────
    const t = now();
    const validity = Math.min(requirement.maxTimeoutSeconds, opts.policy.maxValiditySeconds ?? 120);
    const nonce = randomNonce();
    const payTo = getAddress(requirement.payTo);
    const entry = await ledger.reserve({
      id: `${opts.signer.address.toLowerCase()}:${nonce}`,
      payer: opts.signer.address,
      nonce,
      network: requirement.network,
      asset: asset.asset,
      payTo,
      amount: amount.toString(),
      url,
      validBefore: t + validity,
    });

    // ── 4b. Harcama cüzdanı (isteğe bağlı): bakiye yetmiyorsa doldur ─────
    // Bütçe ayrıldıktan SONRA (bütçe yetmiyorsa boşuna doldurma yapılmasın), imzadan ÖNCE.
    // Doldurma başarısız olursa henüz bir şey imzalanmadı: ayırma güvenle geri alınır.
    let releaseWallet: (() => void) | void = undefined;
    if (opts.spendingWallet) {
      try {
        releaseWallet = await opts.spendingWallet.ensure(amount);
      } catch (e) {
        await ledger.cancel(entry.id);
        throw e;
      }
    }

    // ── 5. İmzala ve tekrar dene ──────────────────────────────────────────
    let res: Response;
    try {
      const payload = await sign(opts.signer, requirement, asset.chainId, { payTo, amount, nonce, validBefore: t + validity });
      emit({ type: "signed", url, entry });
      const headers = new Headers(init?.headers);
      headers.set(HEADERS.paymentSignature, encodeHeader(payload));
      res = await baseFetch(url, { ...init, headers });
    } finally {
      releaseWallet?.(); // sonuç geldi (ya da istek koptu): bu tutar artık "yolda" değil
    }

    // ── 6. Sonucu deftere işle ────────────────────────────────────────────
    const receiptHeader = res.headers.get(HEADERS.paymentResponse);
    const receipt = receiptHeader ? safeDecode<SettleResponse>(receiptHeader) : undefined;
    if (receipt?.success) {
      await ledger.markSpent(entry.id, receipt.transaction);
      emit({ type: "paid", url, entry: { ...entry, status: "spent", txHash: receipt.transaction }, receipt, status: res.status });
    } else {
      // Para gitmemiş olabilir ama çek hâlâ geçerli: "reserved" kalır, reconcile() süre dolunca karar verir.
      // Sunucu "işlem yolda" diye bir hash verdiyse (settlement_pending) kanıt olarak saklanır.
      await ledger.note(entry.id, `HTTP ${res.status}${receipt?.errorReason ? ` (${receipt.errorReason})` : ""}`, receipt?.transaction || undefined);
      emit({ type: "unpaid", url, entry, status: res.status, receipt });
    }
    return res;
  };

  return Object.assign(paidFetch, {
    ledger,
    blocklist,
    async reconcile() {
      if (!opts.isAuthorizationUsed) throw new Error("reconcile için isAuthorizationUsed (zincir okuyucu) gerekli");
      const result = await ledger.reconcile(opts.isAuthorizationUsed, opts.verifySettlement);
      const strikes: StrikeOutcome[] = [];
      // result.spent: makbuz da kanıt da yokken zincirde kullanılmış çekler → host'a ve payTo'ya birer ceza puanı.
      // (result.settledLate, yani kanıtı doğrulanan geç tahsilatlar ceza ALMAZ.)
      if (opts.autoBlock !== false) {
        for (const e of result.spent) {
          const strike = { reason: e.note ?? "makbuz vermeden ödemeyi tahsil etti", evidence: { nonce: e.nonce, url: e.url, amount: e.amount } };
          const targets: ["host" | "payTo", string][] = [["payTo", e.payTo]];
          try {
            targets.unshift(["host", new URL(e.url).hostname]);
          } catch {
            // URL çözülemezse sadece payTo cezalandırılır
          }
          for (const [kind, value] of targets) {
            const outcome = await blocklist.addStrike(kind, value, strike);
            strikes.push(outcome);
            emit({ type: "strike", outcome, entry: e });
          }
        }
      }
      return { ...result, strikes };
    },
  });
}

async function sign(
  signer: Signer,
  req: PaymentRequirements,
  chainId: number,
  a: { payTo: Address; amount: bigint; nonce: Hex; validBefore: number },
): Promise<PaymentPayload> {
  const message = { from: signer.address, to: a.payTo, value: a.amount, validAfter: 0n, validBefore: BigInt(a.validBefore), nonce: a.nonce };
  const signature = await signer.signTypedData({
    domain: { name: req.extra!.name!, version: req.extra!.version!, chainId, verifyingContract: getAddress(req.asset) },
    types: authorizationTypes,
    primaryType: "TransferWithAuthorization",
    message,
  });
  return {
    x402Version: X402_VERSION,
    accepted: req,
    payload: {
      signature,
      authorization: {
        from: message.from, to: message.to, value: message.value.toString(),
        validAfter: "0", validBefore: message.validBefore.toString(), nonce: message.nonce,
      },
    },
  };
}

function safeDecode<T>(v: string): T | undefined {
  try {
    return decodeHeader<T>(v);
  } catch {
    return undefined;
  }
}
