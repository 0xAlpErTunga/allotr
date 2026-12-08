// Concurrent settlement test: N checks are sent to /settle at once. Without nonce management in the facilitator, all but one
// of the transactions sent with the same relayer nonce are rejected ("nonce too low / replacement underpriced").
//   Terminal 1: npm run facilitator
//   Terminal 2: npm run facilitator:concurrency -- 5      (N × 0.001 test USDC harcar)
// With a keyed (hosted) facilitator: FACILITATOR_API_KEY=alk_test_… (sent as Authorization: Bearer).

import { formatUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  NETWORK, USDC, publicClient, erc20Abi, usdcDomain, authorizationTypes, randomNonce,
  type FacilitatorRequest, type PaymentRequirements, type SettleResponse,
} from "@allotrxyz/shared";

const BASE = process.env.FACILITATOR_URL ?? `http://localhost:${process.env.FACILITATOR_PORT ?? 4020}`;
const N = Number(process.argv[2] ?? 5);
if (!Number.isInteger(N) || N < 1 || N > 20) throw new Error("N must be between 1 and 20");
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;
const auth: Record<string, string> = process.env.FACILITATOR_API_KEY ? { authorization: `Bearer ${process.env.FACILITATOR_API_KEY}` } : {};
const usdc = (a: Address) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

const reqs: PaymentRequirements = {
  scheme: "exact", network: NETWORK, amount: "1000", asset: USDC.address, payTo: seller,
  maxTimeoutSeconds: 120, extra: { name: USDC.eip712.name, version: USDC.eip712.version },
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
console.log(`sending ${N} checks to /settle at once (${BASE})…`);
const t0 = Date.now();
const results = await Promise.all(
  signed.map(async (body) => {
    const res = await fetch(`${BASE}/settle`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body) });
    if (res.status !== 200) return { success: false, transaction: "", network: NETWORK, errorReason: `HTTP ${res.status}: ${await res.text()}` } as SettleResponse;
    return (await res.json()) as SettleResponse;
  }),
);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
results.forEach((r, i) => console.log(`  ${i + 1}. ${r.success ? "✓" : "✗"} ${r.transaction || r.errorReason}`));
const ok = results.filter((r) => r.success).length;
const got = (await usdc(seller)) - before;
console.log(`\n${ok}/${N} succeeded, ${secs} s; received by the seller: ${formatUnits(got, 6)} USDC`);
process.exit(ok === N ? 0 : 1);
