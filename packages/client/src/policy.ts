// Harcama politikası: "Bu 402 cevabındaki şartlardan birini ödemeli miyim?"
//
// Agent'ın asıl korunması burada. Facilitator agent'ın imzaladığından fazlasını çekemez; ama agent
// kötü niyetli bir sunucunun "100 USDC öde" isteğini körü körüne imzalarsa o 100 USDC tamamen geçerli
// bir şekilde gider. Bu yüzden imzadan ÖNCE her şart burada süzülür.
//
// Saf fonksiyonlar: ağ yok, durum yok. Bütçe kontrolü ledger.ts'de.

import { getAddress, isAddress, parseUnits, type Address } from "viem";
import type { PaymentRequirements } from "@allotr/shared";

export type AllowedAsset = { network: string; chainId: number; asset: Address; decimals: number; symbol: string };

export type ConfirmInfo = { url: string; requirement: PaymentRequirements; amount: bigint; asset: AllowedAsset };

export type Policy = {
  assets: AllowedAsset[]; // hangi ağda hangi token ile ödenebilir (her zaman zorunlu)
  maxPerRequest?: bigint; // tek ödemede en fazla (en küçük birimle)
  budget?: { limit: bigint; window: "24h" | "total" }; // toplam ya da son 24 saatte en fazla
  allowedHosts?: string[]; // sadece bu alan adlarına ödeme ("api.ornek.com", "localhost")
  allowedPayTo?: Address[]; // sadece bu adreslere ödeme
  confirmAbove?: { threshold: bigint; confirm: (info: ConfirmInfo) => Promise<boolean> | boolean };
  maxValiditySeconds?: number; // imzanın en fazla geçerlilik süresi (varsayılan 120 sn); kısa = daha az risk
};

// Okunabilirlik için: usdc("0.05") → 50000n
export const usdc = (amount: string) => parseUnits(amount, 6);

export type Rejection = { requirement: PaymentRequirements; reason: string };
export type Selection =
  | { ok: true; requirement: PaymentRequirements; asset: AllowedAsset; amount: bigint }
  | { ok: false; rejections: Rejection[] };

// Sunucunun sunduğu seçeneklerden (accepts[]) politikaya uyan İLKİNİ seçer.
// Hiçbiri uymazsa her birinin neden reddedildiğini döner (agent'ın ya da insanın anlaması için).
export function selectRequirement(accepts: PaymentRequirements[], url: string, policy: Policy): Selection {
  const rejections: Rejection[] = [];
  const reject = (requirement: PaymentRequirements, reason: string) => rejections.push({ requirement, reason });

  const host = safeHost(url);
  if (policy.allowedHosts && (!host || !policy.allowedHosts.includes(host))) {
    return { ok: false, rejections: accepts.map((r) => ({ requirement: r, reason: `sunucu izin listesinde değil: ${clip(host)}` })) };
  }

  for (const r of accepts ?? []) {
    if (r.scheme !== "exact") { reject(r, `desteklenmeyen şema: ${clip(r.scheme)}`); continue; }
    if (r.extra?.assetTransferMethod && r.extra.assetTransferMethod !== "eip3009") {
      reject(r, `desteklenmeyen transfer yöntemi: ${clip(r.extra.assetTransferMethod)}`); continue;
    }
    if (!isAddress(r.asset) || !isAddress(r.payTo)) { reject(r, "asset/payTo geçerli adres değil"); continue; }
    if (!r.extra?.name || !r.extra?.version) { reject(r, "EIP-712 domain bilgisi (extra.name/version) yok"); continue; }

    const asset = policy.assets.find((a) => a.network === r.network && getAddress(a.asset) === getAddress(r.asset));
    if (!asset) { reject(r, `izinli olmayan ağ/token: ${clip(r.network)} ${clip(r.asset)}`); continue; }

    if (!/^[0-9]+$/.test(r.amount)) { reject(r, `geçersiz tutar: ${clip(r.amount)}`); continue; }
    const amount = BigInt(r.amount);
    if (amount === 0n) { reject(r, "sıfır tutar"); continue; }
    if (policy.maxPerRequest !== undefined && amount > policy.maxPerRequest) {
      reject(r, `istek başına sınır aşıldı: ${clip(r.amount)} > ${policy.maxPerRequest}`); continue;
    }
    if (policy.allowedPayTo && !policy.allowedPayTo.some((p) => getAddress(p) === getAddress(r.payTo))) {
      reject(r, `alıcı izin listesinde değil: ${clip(r.payTo)}`); continue;
    }
    return { ok: true, requirement: r, asset, amount };
  }
  return { ok: false, rejections };
}

// Sunucudan gelen değerler ret gerekçelerine girer ve oradan modele araç sonucu olarak gider.
// Kötü niyetli bir sunucu "şema" alanına talimat gömebilir (prompt injection). Bu yüzden sadece
// güvenli karakterleri bırakıp kısaltır ve tırnak içine alırız: model bunu veri olarak görür, metin olarak değil.
// (Ödeme kararı zaten politikada; bu, modelin kandırılıp başka şeyler yapmasını zorlaştırmak için.)
export function clip(value: unknown, max = 48): string {
  const s = String(value ?? "").replace(/[^A-Za-z0-9:._\-/]/g, "·");
  return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}
