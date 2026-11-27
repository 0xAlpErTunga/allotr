// Eşzamanlı tahsilat denemesi: aynı anda N çek /settle'a gönderilir. Facilitator'da nonce yönetimi yoksa aynı
// relayer nonce'uyla giden işlemlerden biri dışındakiler reddedilir ("nonce too low / replacement underpriced").
//   Terminal 1: npm run facilitator
//   Terminal 2: npm run facilitator:concurrency -- 5      (N × 0.001 test USDC harcar)

import { formatUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  NETWORK, USDC, publicClient, erc20Abi, usdcDomain, authorizationTypes, randomNonce,
  type FacilitatorRequest, type PaymentRequirements, type SettleResponse,
} from "@allotr/shared";

const BASE = process.env.FACILITATOR_URL ?? `http://localhost:${process.env.FACILITATOR_PORT ?? 4020}`;
const N = Number(process.argv[2] ?? 5);
if (!Number.isInteger(N) || N < 1 || N > 20) throw new Error("N 1–20 arası olmalı");
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;
const usdc = (a: Address) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

const reqs: PaymentRequirements = {
  scheme: "exact", network: NETWORK, amount: "1000", asset: USDC.address, payTo: seller,
  maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" },
};

async function sign(): Promise<FacilitatorRequest> {
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + reqs.maxTimeoutSeconds);
  const authorization = { from: agent.address, to: seller, value: reqs.amount, validAfter: "0", validBefore: String(validBefore), nonce: randomNonce() };
  const signature = await agent.signTypedData({
    domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(reqs.amount), validAfter: 0n, validBefore },
  });
  return { x402Version: 2, paymentRequirements: reqs, paymentPayload: { x402Version: 2, accepted: { ...reqs }, payload: { signature, authorization } } };
}

const before = await usdc(seller);
const signed = await Promise.all(Array.from({ length: N }, sign));
console.log(`${N} çek aynı anda /settle'a gönderiliyor (${BASE})…`);
const t0 = Date.now();
const results = await Promise.all(
  signed.map(async (body) => {
    const res = await fetch(`${BASE}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as SettleResponse;
  }),
);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
results.forEach((r, i) => console.log(`  ${i + 1}. ${r.success ? "✓" : "✗"} ${r.transaction || r.errorReason}`));
const ok = results.filter((r) => r.success).length;
const got = (await usdc(seller)) - before;
console.log(`\n${ok}/${N} başarılı, ${secs} sn; satıcıya gelen: ${formatUnits(got, 6)} USDC`);
process.exit(ok === N ? 0 : 1);
