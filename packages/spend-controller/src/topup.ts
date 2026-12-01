// Doldurma ve iade göndericileri (harcama cüzdanı eklentisinin topUp/refund arayüzleriyle uyumlu).
//
//   spendRelayTopUpper  → agent TopUp imzalar, relay (Allotr bütçe hizmeti ya da aynı API'yi sunan biri) gönderir.
//                         Agent ETH tutmaz. Alıcı kontratta sabit: relay parayı başka yere yönlendiremez.
//                         Relay'in ücreti imzaya girer ve izinden düşer. Kullanım tarifesinde (`basis: "spent"`) ücret =
//                         agent'ın birikmiş borcu (harcadığının %bps'i − ödenen, `GET /spend/fee`); eski tarifede
//                         doldurulan tutarın yüzdesi. İstemcinin sınırını (`maxFee`) aşan ücret imzalanmaz.
//   spendSelfTopUpper   → agent topUp'ı kendisi gönderir (biraz ETH gerekir; hiçbir servise bağımlılık yok).
//   spendRelayRefunder  → kalan parayı EIP-3009 imzasıyla iznin sahibine geri gönderir (relay gönderir); birikmiş
//                         kullanım ücreti varsa ayrı bir EIP-3009 imzasıyla ücret alıcısına (iadeden düşülür).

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
export type RelayFee = FeeSchedule & { recipient: Address; grant: bigint; basis: "spent" | "amount" };

/** `GET /spend/fee`: agent'ın birikmiş kullanım ücreti. */
export type UsageQuote = { owed: bigint; spent: bigint; paid: bigint; bps: number; recipient: Address | null };

/** Relay'in ilan ettiği ücret tarifesi (`/info` → fee). Tarifesi olmayan relay ücretsiz sayılır. */
export async function fetchRelayFee(url: string, http: typeof fetch = fetch): Promise<RelayFee | null> {
  const res = await http(`${url.replace(/\/$/, "")}/info`);
  if (!res.ok) throw new Error(`relay bilgisi alınamadı: HTTP ${res.status}`);
  const info = (await res.json()) as { fee?: { min?: string; bps?: number; grant?: string; recipient?: string; basis?: string } | null };
  return parseRelayFee(info.fee);
}

/** `/info` → fee alanını doğrular (tarayıcıda da kullanılır). null = relay ücret almıyor. */
export function parseRelayFee(f: { min?: string; bps?: number; grant?: string; recipient?: string; basis?: string } | null | undefined): RelayFee | null {
  if (!f) return null;
  const uint = (v: unknown) => typeof v === "string" && /^[0-9]{1,30}$/.test(v);
  if (!uint(f.min) || (f.grant !== undefined && !uint(f.grant)) || !Number.isInteger(f.bps) || f.bps! < 0 || !/^0x[0-9a-fA-F]{40}$/.test(f.recipient ?? ""))
    throw new Error("relay ücret tarifesi geçersiz");
  return { min: BigInt(f.min!), bps: f.bps!, grant: BigInt(f.grant ?? "0"), recipient: f.recipient as Address, basis: f.basis === "spent" ? "spent" : "amount" };
}

/** Agent'ın birikmiş kullanım ücreti (`GET /spend/fee`). */
export async function fetchUsageFee(url: string, agent: Address, http: typeof fetch = fetch): Promise<UsageQuote> {
  const res = await http(`${url.replace(/\/$/, "")}/spend/fee?agent=${agent}`);
  const j = (await res.json().catch(() => ({}))) as { owed?: string; spent?: string; paid?: string; bps?: number; recipient?: string | null; error?: string };
  if (!res.ok) throw new Error(`kullanım ücreti okunamadı: ${j.error ?? `HTTP ${res.status}`}`);
  const uint = (v: unknown) => typeof v === "string" && /^[0-9]{1,30}$/.test(v);
  if (!uint(j.owed) || !uint(j.spent) || !uint(j.paid) || !Number.isInteger(j.bps)) throw new Error("kullanım ücreti cevabı geçersiz");
  return { owed: BigInt(j.owed!), spent: BigInt(j.spent!), paid: BigInt(j.paid!), bps: j.bps!, recipient: (j.recipient ?? null) as Address | null };
}

/**
 * İstemci sınırı: borç, relay'in bildirdiği harcamanın en fazla `max.bps`'i kadar olabilir (eski ödemeler düşülerek).
 * Harcama da relay'in beyanı; ama ücret her durumda iznin zincirdeki limitinden düşer.
 */
export function usageWithin(q: UsageQuote, max: FeeSchedule): boolean {
  return q.bps <= max.bps && q.owed * 10_000n <= q.spent * BigInt(max.bps);
}

/**
 * Relay'in ücret tarifesi için paylaşılan önbellek: ilk kullanımda `/info` okunur, istemci sınırı kontrol edilir.
 * Doldurma reddedilirse `invalidate()` ile yenilenir (tarife değişmiş olabilir). Aynı relay'e giden tüm göndericiler
 * (ör. bir hesabın birden çok izni) tek kaynak paylaşır.
 */
export function relayFeeSource(o: { url: string; fetch?: typeof fetch; maxFee?: FeeSchedule; agent?: Address }) {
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
  // Kullanım tarifesinde agent'ın borcu (her seferinde taze: ödeme yaptıkça artar).
  const owed = async (agent: Address | undefined = o.agent): Promise<bigint> => {
    if (!agent) throw new Error("kullanım ücreti için agent adresi gerekli");
    // Relay borcu okuyamıyorsa 0 ile dene: relay de defteri okuyamıyorsa ücret istemez (borç silinmez, sonra alınır);
    // okuyabiliyorsa 402 döner ve gönderici bir kez daha dener.
    const q = await fetchUsageFee(base, agent, http).catch(() => null);
    if (!q) return 0n;
    if (!usageWithin(q, max)) throw new Error(`relay'in istediği kullanım ücreti (${q.owed}) istemci sınırını aşıyor (harcanan ${q.spent}, sınır %${max.bps / 100})`);
    return q.owed;
  };
  return {
    get,
    owed,
    invalidate: () => void (cached = undefined),
    /** Zincirdeki kalan (ücret dahil) → ücret düşüldükten sonra doldurulabilecek en büyük tutar. */
    net: async (gross: bigint, agent?: Address): Promise<bigint> => {
      const f = await get();
      if (!f) return gross;
      if (f.basis === "spent") {
        const d = await owed(agent);
        return gross > d ? gross - d : 0n;
      }
      return maxAmountAfterFee(gross, f);
    },
    /** Bu doldurmanın ücreti: kullanım tarifesinde borç (tutardan bağımsız), eski tarifede tutarın yüzdesi. */
    fee: async (amount: bigint, agent?: Address): Promise<bigint> => {
      const f = await get();
      if (!f) return 0n;
      return f.basis === "spent" ? owed(agent) : relayFee(amount, f);
    },
    /** İadede kesilecek ücret: kullanım tarifesinde borç, değilse 0. */
    refundFee: async (agent?: Address): Promise<{ fee: bigint; recipient: Address | null }> => {
      const f = await get();
      if (!f || f.basis !== "spent") return { fee: 0n, recipient: null };
      return { fee: await owed(agent), recipient: f.recipient };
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
  const attempt = async (amount: bigint) => {
    const f = await fees.get();
    const fee = await fees.fee(amount, o.agent.address);
    const nonce = randomNonce();
    const deadline = BigInt(now() + (o.validForSeconds ?? 120));
    const signature = await o.agent.signTypedData(
      topUpTypedData({ grantId: o.grantId, amount, fee, feeRecipient: f?.recipient, nonce, deadline }),
    );
    const r = await post(http, `${base}/spend/topup`, { grantId: o.grantId, amount, fee, feeRecipient: f?.recipient ?? null, nonce, deadline, signature });
    return { r, fee };
  };
  return async (amount) => {
    let { r, fee } = await attempt(amount);
    // 402: tarife değişmiş ya da borç arada arttı (yoldaki bir ödeme uzlaştı) → tarifeyi/borcu yenileyip bir kez daha
    if (r.status === 402) (fees.invalidate(), ({ r, fee } = await attempt(amount)));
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

/**
 * İade göndericisi. `fee` verilirse (birikmiş kullanım ücreti) ayrı bir EIP-3009 imzasıyla `feeRecipient`'e gider; relay
 * önce ücreti, sonra iadeyi gönderir. `amount` iade edilen (ücret hariç) tutardır.
 */
export function spendRelayRefunder(o: RelayOpts & { owner: Address }): (amount: bigint, fee?: { amount: bigint; recipient: Address }) => Promise<{ txHash: Hex; to: Address; fee: bigint }> {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/$/, "");
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const sign = async (to: Address, value: bigint) => {
    const a = { from: o.agent.address, to, value, validAfter: 0n, validBefore: BigInt(now() + (o.validForSeconds ?? 600)), nonce: randomNonce() };
    const signature = await o.agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a });
    return { authorization: a, signature };
  };
  return async (amount, fee) => {
    const main = await sign(o.owner, amount);
    const withFee = fee && fee.amount > 0n ? { fee: await sign(fee.recipient, fee.amount) } : {};
    const r = await post(http, `${base}/spend/refund`, { grantId: o.grantId, ...main, ...withFee });
    if (r.status !== 200 || !r.txHash) throw new Error(`relay iadeyi reddetti: ${r.error ?? `HTTP ${r.status}`}`);
    return { txHash: r.txHash, to: o.owner, fee: fee?.amount ?? 0n };
  };
}
