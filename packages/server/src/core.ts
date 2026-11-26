// Framework'ten bağımsız sunucu mantığı: fiyat tanımı → 402 şartları, gelen başlık → doğrulanmış çek.
// Hono middleware'i (hono.ts) bunun üzerine ince bir kabuk. Express vb. için de aynı çekirdek kullanılabilir.

import { getAddress, parseUnits, type Address } from "viem";
import {
  NETWORK, USDC, X402_VERSION, decodeHeader,
  type FacilitatorRequest, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type ResourceInfo,
} from "@allotr/shared";

// Tahsilat ne zaman yapılır? (spec §6.1)
//   "authorization": doğrula → işi yap → iş başarılıysa tahsil et   (varsayılan; başarısız istekte para alınmaz)
//   "upfront":       doğrula → tahsil et → işi yap                   (pahalı işler için; satıcı riski sıfır)
export type PaymentFlow = "authorization" | "upfront";

export type RouteConfig = {
  price: string; // insan okunur USDC tutarı: "0.01"
  payTo: Address; // bu endpoint'in ödemesi hangi adrese gidecek (servis bazında ayarlanabilir)
  description?: string;
  mimeType?: string;
  flow?: PaymentFlow;
  maxTimeoutSeconds?: number; // agent'ın imzası en fazla ne kadar geçerli olsun (varsayılan 120)
};

export function buildRequirements(route: RouteConfig): PaymentRequirements {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: parseUnits(route.price, USDC.decimals).toString(), // "0.01" → "10000"
    asset: USDC.address,
    payTo: getAddress(route.payTo),
    maxTimeoutSeconds: route.maxTimeoutSeconds ?? 120,
    extra: { name: "USDC", version: "2" }, // USDC'nin EIP-712 domain'i; agent imzalarken buna ihtiyaç duyar
  };
}

export function buildPaymentRequired(route: RouteConfig, url: string, error?: string): PaymentRequired {
  const resource: ResourceInfo = { url, description: route.description, mimeType: route.mimeType ?? "application/json" };
  return {
    x402Version: X402_VERSION,
    ...(error ? { error } : {}),
    resource,
    accepts: [buildRequirements(route)],
  };
}

export type ParsedPayment =
  | { ok: true; request: FacilitatorRequest }
  | { ok: false; status: 400 | 402; error: string };

// PAYMENT-SIGNATURE başlığını çözer ve facilitator'a gidecek isteği kurar.
// Burada kriptografi yok; sadece "bu çek benim şartlarıma mı yazılmış?" ön kontrolü.
export function parsePaymentHeader(header: string, route: RouteConfig): ParsedPayment {
  let payload: PaymentPayload;
  try {
    payload = decodeHeader<PaymentPayload>(header);
  } catch {
    return { ok: false, status: 400, error: "PAYMENT-SIGNATURE başlığı base64 JSON değil" };
  }
  if (payload?.x402Version !== X402_VERSION || !payload.accepted || !payload.payload)
    return { ok: false, status: 400, error: "PAYMENT-SIGNATURE beklenen v2 yapısında değil" };

  const requirements = buildRequirements(route);
  // İstemcinin seçtiği şart bizim sunduğumuz şartla aynı mı? Değilse (eski fiyat, yanlış ağ vb.)
  // facilitator'a hiç gitmeden yeni şartlarla 402 dönülür.
  const a = payload.accepted;
  const matches =
    a.scheme === requirements.scheme &&
    a.network === requirements.network &&
    a.amount === requirements.amount &&
    typeof a.asset === "string" && a.asset.toLowerCase() === requirements.asset.toLowerCase() &&
    typeof a.payTo === "string" && a.payTo.toLowerCase() === requirements.payTo.toLowerCase();
  if (!matches) return { ok: false, status: 402, error: "ödeme, bu kaynağın güncel şartlarıyla eşleşmiyor" };

  return { ok: true, request: { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: requirements } };
}
