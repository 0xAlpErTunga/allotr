// 3. adım canlı deneme: çalışan facilitator servisine gerçek HTTP istekleri.
//   Terminal 1: npm run facilitator
//   Terminal 2: npm run facilitator:e2e
//
// Bu script hem "sunucu" (şartları belirleyen) hem "agent" (çeki imzalayan) rolünü oynar;
// 4. ve 5. adımda bu roller ayrı programlara ayrılacak.

import { formatUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  NETWORK, USDC, publicClient, erc20Abi, usdcDomain, authorizationTypes, randomNonce, chain,
  type FacilitatorRequest, type PaymentRequirements, type SettleResponse, type SupportedResponse, type VerifyResponse,
} from "@allotr/shared";

const BASE = process.env.FACILITATOR_URL ?? `http://localhost:${process.env.FACILITATOR_PORT ?? 4020}`;
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;

const step = (n: number, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 52 - t.length))}`);
const show = (o: unknown) => console.log(JSON.stringify(o, null, 2).replace(/^/gm, "  "));
const usdc = (a: Address) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

// Agent'ın yapacağı iş: şartlara bakıp çeki imzalamak.
async function payFor(reqs: PaymentRequirements): Promise<FacilitatorRequest> {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: agent.address,
    to: reqs.payTo as Address,
    value: reqs.amount,
    validAfter: "0",
    validBefore: String(now + reqs.maxTimeoutSeconds),
    nonce: randomNonce(),
  };
  const signature = await agent.signTypedData({
    domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
  });
  return { x402Version: 2, paymentRequirements: reqs, paymentPayload: { x402Version: 2, accepted: { ...reqs }, payload: { signature, authorization } } };
}

// ───────────────────────────────────────────────────────────────────────────
step(1, `GET /supported  (${BASE})`);
show(await call<SupportedResponse>("/supported"));

const requirements: PaymentRequirements = {
  scheme: "exact", network: NETWORK, amount: "10000", asset: USDC.address, payTo: seller,
  maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" },
};
const before = { agent: await usdc(agent.address), seller: await usdc(seller) };

step(2, "Agent çeki imzalar (0.01 USDC → satıcı)");
const req = await payFor(requirements);
console.log(`  nonce: ${req.paymentPayload.payload.authorization.nonce}`);

step(3, "POST /verify  (zincire yazmaz)");
show(await call<VerifyResponse>("/verify", req));

step(4, "POST /settle  (işlem gönderilir, makbuz beklenir)");
const t0 = Date.now();
const settled = await call<SettleResponse>("/settle", req);
show(settled);
console.log(`  süre: ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
if (settled.transaction) console.log(`  ${chain.blockExplorers.default.url}/tx/${settled.transaction}`);

step(5, "Aynı çekle tekrar POST /settle  (yeni işlem GÖNDERİLMEMELİ)");
const again = await call<SettleResponse>("/settle", req);
console.log(`  success: ${again.success}, aynı tx mi? ${again.transaction === settled.transaction ? "evet ✓" : "HAYIR ✗"}`);

step(6, "Aynı çekle tekrar POST /verify  (artık kullanılmış)");
const reverify = await call<VerifyResponse>("/verify", req);
console.log(`  isValid: ${reverify.isValid}, sebep: ${reverify.invalidReason}`);

step(7, "Saldırı: imzalı çekte tutarı 1 USDC'ye çıkarmak");
const evil = await payFor(requirements);
for (const r of [evil.paymentRequirements, evil.paymentPayload.accepted]) r.amount = "1000000";
evil.paymentPayload.payload.authorization.value = "1000000";
const evilRes = await call<VerifyResponse>("/verify", evil);
console.log(`  isValid: ${evilRes.isValid}, sebep: ${evilRes.invalidReason}`);
console.log(`  ${evilRes.invalidMessage}`);

step(8, "Bakiyeler");
const after = { agent: await usdc(agent.address), seller: await usdc(seller) };
console.log(`  Agent  USDC: ${formatUnits(before.agent, 6)} → ${formatUnits(after.agent, 6)}`);
console.log(`  Satıcı USDC: ${formatUnits(before.seller, 6)} → ${formatUnits(after.seller, 6)}\n`);
