// Doldurma ve iade göndericileri (harcama cüzdanı eklentisinin topUp/refund arayüzleriyle uyumlu).
//
//   spendRelayTopUpper  → agent TopUp imzalar, relay (Allotr bütçe hizmeti ya da aynı API'yi sunan biri) gönderir.
//                         Agent ETH tutmaz. Alıcı kontratta sabit: relay parayı başka yere yönlendiremez.
//                         Relay'in gönderim ücreti (`/info` tarifesi) imzaya girer ve izinden düşer; tarife istemcinin
//                         sınırını (`maxFee`) aşarsa imzalanmaz.
//   spendSelfTopUpper   → agent topUp'ı kendisi gönderir (biraz ETH gerekir; hiçbir servise bağımlılık yok).
//   spendRelayRefunder  → kalan parayı EIP-3009 imzasıyla iznin sahibine geri gönderir (relay gönderir).

import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from "viem";
import { authorizationTypes, randomNonce, usdcDomain } from "@allotr/shared";
import { spendControllerAbi } from "./abi.ts";
import { SPEND_CONTROLLER, feeWithin, maxAmountAfterFee, relayFee, topUpTypedData, type FeeSchedule } from "./index.ts";

export type TopUpOutcome = { txHash: Hex; amount: bigint; via: string; fee?: bigint };
export type SpendSigner = Pick<Account, "address"> & { signTypedData: NonNullable<Account["signTypedData"]> };

type RelayOpts = { url: string; grantId: bigint; agent: SpendSigner; validForSeconds?: number; fetch?: typeof fetch; now?: () => number };

async function post(http: typeof fetch, url: string, body: unknown): Promise<{ txHash?: Hex; error?: string; status: number }> {
  const res = await http(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
  const json = (await res.json().catch(() => ({}))) as { txHash?: Hex; error?: string };
  return { ...json, status: res.status };
}

/** İstemcinin varsayılan ücret sınırı: en az kısmı ≤ 0.01 USDC, yüzde ≤ %1. Relay daha fazlasını isterse imzalanmaz. */
export const DEFAULT_MAX_FEE: FeeSchedule = { min: 10_000n, bps: 100 };

/** Relay tarifesi: doldurma (min + bps) + izin/alt izin oluşturma ücreti (`grant`, sabit) + alıcı. */
export type RelayFee = FeeSchedule & { recipient: Address; grant: bigint };

/** Relay'in ilan ettiği ücret tarifesi (`/info` → fee). Tarifesi olmayan relay ücretsiz sayılır. */
export async function fetchRelayFee(url: string, http: typeof fetch = fetch): Promise<RelayFee | null> {
  const res = await http(`${url.replace(/\/$/, "")}/info`);
  if (!res.ok) throw new Error(`relay bilgisi alınamadı: HTTP ${res.status}`);
  const info = (await res.json()) as { fee?: { min?: string; bps?: number; grant?: string; recipient?: string } | null };
  return parseRelayFee(info.fee);
}

/** `/info` → fee alanını doğrular (tarayıcıda da kullanılır). null = relay ücret almıyor. */
export function parseRelayFee(f: { min?: string; bps?: number; grant?: string; recipient?: string } | null | undefined): RelayFee | null {
  if (!f) return null;
  const uint = (v: unknown) => typeof v === "string" && /^[0-9]{1,30}$/.test(v);
  if (!uint(f.min) || (f.grant !== undefined && !uint(f.grant)) || !Number.isInteger(f.bps) || f.bps! < 0 || !/^0x[0-9a-fA-F]{40}$/.test(f.recipient ?? ""))
    throw new Error("relay ücret tarifesi geçersiz");
  return { min: BigInt(f.min!), bps: f.bps!, grant: BigInt(f.grant ?? "0"), recipient: f.recipient as Address };
}

/**
 * Relay'in ücret tarifesi için paylaşılan önbellek: ilk kullanımda `/info` okunur, istemci sınırı kontrol edilir.
 * Doldurma reddedilirse `invalidate()` ile yenilenir (tarife değişmiş olabilir). Aynı relay'e giden tüm göndericiler
 * (ör. bir hesabın birden çok izni) tek kaynak paylaşır.
 */
export function relayFeeSource(o: { url: string; fetch?: typeof fetch; maxFee?: FeeSchedule }) {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const max = o.maxFee ?? DEFAULT_MAX_FEE;
  let cached: Promise<RelayFee | null> | undefined;
  const get = (): Promise<RelayFee | null> => {
    cached ??= fetchRelayFee(base, http).then(
      (f) => {
        if (f && !feeWithin(f, max))
          throw new Error(`relay ücreti istemci sınırını aşıyor (%${f.bps / 100}, en az ${f.min}; sınır %${max.bps / 100}, en az ${max.min})`);
        return f;
      },
      (e) => {
        cached = undefined;
        throw e;
      },
    );
    return cached;
  };
  return {
    get,
    invalidate: () => void (cached = undefined),
    /** Zincirdeki kalan (ücret dahil) → ücret düşüldükten sonra doldurulabilecek en büyük tutar. */
    net: async (gross: bigint): Promise<bigint> => {
      const f = await get();
      return f ? maxAmountAfterFee(gross, f) : gross;
    },
    fee: async (amount: bigint): Promise<bigint> => {
      const f = await get();
      return f ? relayFee(amount, f) : 0n;
    },
  };
}

export type RelayFeeSource = ReturnType<typeof relayFeeSource>;

/** Relay ile doldurma gönderici: ücret tarifesini (`fees`, verilmezse kendi kaynağı) imzaya koyar. */
export function spendRelayTopUpper(o: RelayOpts & { maxFee?: FeeSchedule; fees?: RelayFeeSource }): (amount: bigint) => Promise<TopUpOutcome> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const fees = o.fees ?? relayFeeSource({ url: base, fetch: http, maxFee: o.maxFee });
  return async (amount) => {
    const f = await fees.get();
    const fee = f ? relayFee(amount, f) : 0n;
    const nonce = randomNonce();
    const deadline = BigInt(now() + (o.validForSeconds ?? 120));
    const signature = await o.agent.signTypedData(
      topUpTypedData({ grantId: o.grantId, amount, fee, feeRecipient: f?.recipient, nonce, deadline }),
    );
    const r = await post(http, `${base}/spend/topup`, { grantId: o.grantId, amount, fee, feeRecipient: f?.recipient ?? null, nonce, deadline, signature });
    if (r.status !== 200 || !r.txHash) {
      fees.invalidate();
      throw new Error(`relay doldurmayı reddetti: ${r.error ?? `HTTP ${r.status}`}`);
    }
    return { txHash: r.txHash, amount, fee, via: `relay ${base}` };
  };
}

export function spendSelfTopUpper(o: {
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: Pick<PublicClient<Transport, Chain>, "waitForTransactionReceipt">;
  grantId: bigint;
  address?: Address;
}): (amount: bigint) => Promise<TopUpOutcome> {
  return async (amount) => {
    const txHash = await o.wallet.writeContract({
      chain: o.wallet.chain, account: o.wallet.account, address: o.address ?? SPEND_CONTROLLER,
      abi: spendControllerAbi, functionName: "topUp", args: [o.grantId, amount],
    });
    const r = await o.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (r.status !== "success") throw new Error(`doldurma işlemi başarısız: ${txHash}`);
    return { txHash, amount, via: "self" };
  };
}

export function spendRelayRefunder(o: RelayOpts & { owner: Address }): (amount: bigint) => Promise<{ txHash: Hex; to: Address }> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  return async (amount) => {
    const a = {
      from: o.agent.address, to: o.owner, value: amount,
      validAfter: 0n, validBefore: BigInt(now() + (o.validForSeconds ?? 600)), nonce: randomNonce(),
    };
    const signature = await o.agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a });
    const r = await post(http, `${base}/spend/refund`, { grantId: o.grantId, authorization: a, signature });
    if (r.status !== 200 || !r.txHash) throw new Error(`relay iadeyi reddetti: ${r.error ?? `HTTP ${r.status}`}`);
    return { txHash: r.txHash, to: o.owner };
  };
}
