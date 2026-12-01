// SpendController istemcisi: adresler, EIP-712 imza verileri, okuma yardımcıları.
//
// İmza verileri "typed data" nesneleri olarak üretilir; böylece aynı kod hem sunucuda (viem hesabı:
// account.signTypedData(td)) hem tarayıcıda (wagmi: signTypedDataAsync(td)) kullanılır.

import { zeroAddress, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { USDC, chain, usdcDomain } from "@allotr/shared";
import { spendControllerAbi } from "./abi.ts";

export { spendControllerAbi };
export * from "./topup.ts";
export * from "./fee-ledger.ts";

/** Base Sepolia'daki dağıtım (2026-11-27, imzalı doldurma + izin ücretiyle). Ortam değişkeniyle değiştirilebilir. */
export const SPEND_CONTROLLER: Address =
  ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SPEND_CONTROLLER_ADDRESS as Address | undefined) ??
  "0xa8307F9b607FB596828b4e7Efd28093bDA9FD3A9";

/** Dağıtımın blok numarası: olay (GrantCreated) taraması buradan başlar. */
export const SPEND_CONTROLLER_DEPLOY_BLOCK = 62_167_639n;

export type GrantParams = {
  agent: Address;
  periodLimit: bigint; // dönem başına en fazla (0 = yok)
  period: number; // saniye (periodLimit varsa zorunlu)
  totalLimit: bigint; // toplam en fazla (0 = yok)
  expiry: number; // unix saniye (zorunlu)
  canDelegate: boolean;
};

export type Grant = GrantParams & {
  owner: Address;
  token: Address;
  parent: bigint;
  depth: number;
  spent: bigint;
  spentInPeriod: bigint;
  periodStart: number;
  revoked: boolean;
};

export const spendControllerDomain = (address: Address = SPEND_CONTROLLER, chainId: number = chain.id) =>
  ({ name: "Allotr SpendController", version: "1", chainId, verifyingContract: address }) as const;

const PARAM_FIELDS = [
  { name: "agent", type: "address" },
  { name: "periodLimit", type: "uint96" },
  { name: "period", type: "uint32" },
  { name: "totalLimit", type: "uint96" },
  { name: "expiry", type: "uint40" },
  { name: "canDelegate", type: "bool" },
] as const;

const FEE_FIELDS = [
  { name: "fee", type: "uint256" },
  { name: "feeRecipient", type: "address" },
] as const;

export const spendTypes = {
  CreateGrant: [{ name: "owner", type: "address" }, { name: "token", type: "address" }, ...PARAM_FIELDS, ...FEE_FIELDS, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  CreateSubGrant: [{ name: "parentId", type: "uint256" }, ...PARAM_FIELDS, ...FEE_FIELDS, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  TopUp: [{ name: "grantId", type: "uint256" }, { name: "amount", type: "uint256" }, { name: "fee", type: "uint256" }, { name: "feeRecipient", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
  Revoke: [{ name: "grantId", type: "uint256" }, { name: "signer", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }],
} as const;

type Opts = { address?: Address; chainId?: number };

type FeeIn = { fee?: bigint; feeRecipient?: Address }; // verilmezse ücretsiz (0, sıfır adres)
const feeMsg = (a: FeeIn) => ({ fee: a.fee ?? 0n, feeRecipient: a.feeRecipient ?? zeroAddress });

/** Kök izin imzası. `fee`: relay'in izin ücreti (sahibin cüzdanından, allowance'tan; limitten düşmez). */
export function createGrantTypedData(a: { owner: Address; token?: Address; params: GrantParams; nonce: Hex; deadline: bigint } & FeeIn & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { CreateGrant: spendTypes.CreateGrant },
    primaryType: "CreateGrant" as const,
    message: { owner: a.owner, token: a.token ?? USDC.address, ...a.params, ...feeMsg(a), nonce: a.nonce, deadline: a.deadline },
  };
}

/** Alt izin imzası. `fee`: sahibin cüzdanından alınır, üst iznin limitinden düşer. */
export function createSubGrantTypedData(a: { parentId: bigint; params: GrantParams; nonce: Hex; deadline: bigint } & FeeIn & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { CreateSubGrant: spendTypes.CreateSubGrant },
    primaryType: "CreateSubGrant" as const,
    message: { parentId: a.parentId, ...a.params, ...feeMsg(a), nonce: a.nonce, deadline: a.deadline },
  };
}

/** Doldurma imzası. `fee`/`feeRecipient` verilmezse ücretsiz (0, sıfır adres). */
export function topUpTypedData(a: { grantId: bigint; amount: bigint; fee?: bigint; feeRecipient?: Address; nonce: Hex; deadline: bigint } & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { TopUp: spendTypes.TopUp },
    primaryType: "TopUp" as const,
    message: {
      grantId: a.grantId, amount: a.amount, fee: a.fee ?? 0n, feeRecipient: a.feeRecipient ?? zeroAddress,
      nonce: a.nonce, deadline: a.deadline,
    },
  };
}

// ── Relay gönderim ücreti ────────────────────────────────────────────────
// Kontrat ücretin değerini bilmez: agent'ın imzaladığını uygular. Tarifeyi relay belirler (`/info`), istemci
// imzalamadan önce kendi sınırıyla karşılaştırır. Ücret iznin limitinden tutarla birlikte düşer.

/**
 * Ücret tarifesi: tutarın yüzdesi (bps; 25 = %0.25), ama en az `min` (token birimi, USDC'de 6 hane).
 * Allotr relay'inin varsayılanı min 0 + %0.25 (taban yok). Taban verilirse, ör. min 0.003 + %0.25: 1.2 USDC'ye kadar
 * her doldurma 0.003, üstünde tam %0.25.
 */
export type FeeSchedule = { min: bigint; bps: number };

/** Bu tutarlık doldurmanın ücreti = max(min, tutar × bps / 10000), yüzde kısmı yukarı yuvarlanır. */
export function relayFee(amount: bigint, f: FeeSchedule): bigint {
  if (amount <= 0n) return 0n;
  const pct = (amount * BigInt(f.bps) + 9_999n) / 10_000n;
  return pct > f.min ? pct : f.min;
}

/**
 * Zincirdeki kalan `available` iken ücretle birlikte doldurulabilecek en büyük tutar (yetmiyorsa 0).
 * tutar + ücret(tutar) tutarla birlikte artmayan değil (azalmayan) bir fonksiyon: ikili arama her tarifede doğru.
 */
export function maxAmountAfterFee(available: bigint, f: FeeSchedule): bigint {
  let lo = 0n;
  let hi = available;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (mid + relayFee(mid, f) <= available) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/** Tarifenin istemci sınırı içinde olup olmadığı (relay fiyatı yükseltirse agent imzalamaz). */
export function feeWithin(f: FeeSchedule, max: FeeSchedule): boolean {
  return f.min <= max.min && f.bps <= max.bps;
}

export function revokeTypedData(a: { grantId: bigint; signer: Address; nonce: Hex; deadline: bigint } & Opts) {
  return {
    domain: spendControllerDomain(a.address, a.chainId),
    types: { Revoke: spendTypes.Revoke },
    primaryType: "Revoke" as const,
    message: { grantId: a.grantId, signer: a.signer, nonce: a.nonce, deadline: a.deadline },
  };
}

/** USDC EIP-2612 permit: SpendController'a en fazla `value` çekme izni (para hareket etmez). */
export function usdcPermitTypedData(a: { owner: Address; value: bigint; nonce: bigint; deadline: bigint; spender?: Address }) {
  return {
    domain: usdcDomain,
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit" as const,
    message: { owner: a.owner, spender: a.spender ?? SPEND_CONTROLLER, value: a.value, nonce: a.nonce, deadline: a.deadline },
  };
}

export const usdcPermitAbi = [
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "permit",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
  },
] as const;

// ── Okuma ─────────────────────────────────────────────────────────────

type Reader = Pick<PublicClient<Transport, Chain>, "readContract">;

export async function readGrant(client: Reader, grantId: bigint, address: Address = SPEND_CONTROLLER): Promise<Grant> {
  const g = await client.readContract({ address, abi: spendControllerAbi, functionName: "getGrant", args: [grantId] });
  return {
    owner: g.owner, token: g.token, agent: g.agent, parent: g.parent, depth: g.depth,
    periodLimit: g.periodLimit, period: g.period, totalLimit: g.totalLimit, expiry: g.expiry, canDelegate: g.canDelegate,
    spent: g.spent, spentInPeriod: g.spentInPeriod, periodStart: g.periodStart, revoked: g.revoked,
  };
}

export async function availableToTopUp(client: Reader, grantId: bigint, address: Address = SPEND_CONTROLLER): Promise<bigint> {
  return client.readContract({ address, abi: spendControllerAbi, functionName: "available", args: [grantId] });
}

// ── Sahibin izinleri ve gereken allowance ────────────────────────────

export type OwnedGrant = { id: bigint; grant: Grant };

/**
 * Bir sahibin bu kontrattaki tüm izinleri (numarayla toplu okuma, Multicall3). Olay taraması genel RPC'lerde blok
 * aralığı sınırına takıldığı için kullanılmaz. İzin sayısı büyüyünce yerini bir indeksleyiciye bırakır.
 */
export async function readOwnerGrants(
  client: Pick<PublicClient<Transport, Chain>, "readContract" | "multicall">,
  owner: Address,
  address: Address = SPEND_CONTROLLER,
): Promise<OwnedGrant[]> {
  const count = await client.readContract({ address, abi: spendControllerAbi, functionName: "grantCount" });
  const out: OwnedGrant[] = [];
  for (let start = 1n; start <= count; start += 100n) {
    const ids: bigint[] = [];
    for (let id = start; id <= count && id < start + 100n; id++) ids.push(id);
    const res = await client.multicall({
      allowFailure: true,
      contracts: ids.map((id) => ({ address, abi: spendControllerAbi, functionName: "getGrant", args: [id] }) as const),
    });
    ids.forEach((id, i) => {
      const r = res[i]!;
      if (r.status !== "success") return;
      const g = r.result as Grant;
      if (g.owner.toLowerCase() !== owner.toLowerCase()) return;
      out.push({ id, grant: { ...g, depth: Number(g.depth), period: Number(g.period), expiry: Number(g.expiry), periodStart: Number(g.periodStart) } });
    });
  }
  return out;
}

/**
 * Yeni bir izin için permit'e yazılacak allowance'ın tabanı: sahibin AKTİF kök izinlerinin kalan bütçeleri toplamı
 * (toplam limit − harcanan). Alt izinler kökün limitinden harcadığı için sayılmaz; iptal edilmiş / süresi dolmuş
 * izinlerin payı sayılmaz (USDC allowance iptalle azalmaz; "mevcut + yeni" yazmak allowance'ı şişirirdi).
 * Toplam limiti olmayan aktif bir kök izin varsa taban bilinemez: `unbounded` → çağıran mevcut allowance'ı korur.
 */
export function allowanceBase(grants: OwnedGrant[], nowSec: number): { base: bigint; unbounded: OwnedGrant[] } {
  let base = 0n;
  const unbounded: OwnedGrant[] = [];
  for (const g of grants) {
    if (g.grant.parent !== 0n || g.grant.revoked || g.grant.expiry < nowSec) continue;
    if (g.grant.totalLimit === 0n) unbounded.push(g);
    else base += g.grant.totalLimit > g.grant.spent ? g.grant.totalLimit - g.grant.spent : 0n;
  }
  return { base, unbounded };
}
