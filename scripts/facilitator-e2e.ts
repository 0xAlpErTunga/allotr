// Step 3 live test: real HTTP requests to the running facilitator service.
//   Terminal 1: npm run facilitator
//   Terminal 2: npm run facilitator:e2e
//
// This script plays both the "server" (sets the terms) and the "agent" (signs the check) roles;
// in steps 4 and 5 these roles are split into separate programs.

import { formatUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  NETWORK, USDC, publicClient, erc20Abi, usdcDomain, authorizationTypes, randomNonce, chain,
  type FacilitatorRequest, type PaymentRequirements, type SettleResponse, type SupportedResponse, type VerifyResponse, network } from "@allotrxyz/shared";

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

// The agent's job: look at the terms and sign the check.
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
  maxTimeoutSeconds: 120, extra: { name: USDC.eip712.name, version: USDC.eip712.version },
};
const before = { agent: await usdc(agent.address), seller: await usdc(seller) };

step(2, "The agent signs the check (0.01 USDC → seller)");
const req = await payFor(requirements);
console.log(`  nonce: ${req.paymentPayload.payload.authorization.nonce}`);

step(3, "POST /verify  (writes nothing on-chain)");
show(await call<VerifyResponse>("/verify", req));

step(4, "POST /settle  (the transaction is sent, the receipt awaited)");
const t0 = Date.now();
const settled = await call<SettleResponse>("/settle", req);
show(settled);
console.log(`  time: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
if (settled.transaction) console.log(`  ${network.explorer}/tx/${settled.transaction}`);

step(5, "POST /settle again with the same check  (a new transaction must NOT be sent)");
const again = await call<SettleResponse>("/settle", req);
console.log(`  success: ${again.success}, same tx? ${again.transaction === settled.transaction ? "yes ✓" : "NO ✗"}`);

step(6, "POST /verify again with the same check  (now used)");
const reverify = await call<VerifyResponse>("/verify", req);
console.log(`  isValid: ${reverify.isValid}, reason: ${reverify.invalidReason}`);

step(7, "Attack: raising the amount in the signed check to 1 USDC");
const evil = await payFor(requirements);
for (const r of [evil.paymentRequirements, evil.paymentPayload.accepted]) r.amount = "1000000";
evil.paymentPayload.payload.authorization.value = "1000000";
const evilRes = await call<VerifyResponse>("/verify", evil);
console.log(`  isValid: ${evilRes.isValid}, reason: ${evilRes.invalidReason}`);
console.log(`  ${evilRes.invalidMessage}`);

step(8, "Balances");
const after = { agent: await usdc(agent.address), seller: await usdc(seller) };
console.log(`  Agent  USDC: ${formatUnits(before.agent, 6)} → ${formatUnits(after.agent, 6)}`);
console.log(`  Seller USDC: ${formatUnits(before.seller, 6)} → ${formatUnits(after.seller, 6)}\n`);
