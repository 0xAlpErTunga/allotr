// A SpendController fee grant from the test user to the hosted facilitator's fee collector (the development counterpart
// of the seller's step; in production from the panel). The user spends no ETH: two signatures, the relay submits; the relay takes
// no grant fee on a grant to the collector (start the relay with BUDGET_FEE_FREE_AGENTS=<collector>).
//   npm run grant:fee -- 0.50 1     (daily limit, budget = the grant's total limit; defaults 0.50 and 1)
// Then: npm run facilitator:key -- fee-grant <account> <grant-id>
//
// NOTE: a USDC permit doesn't ADD to the allowance, it overwrites it. The user's other grants (e.g. the orchestrator) use the same
// allowance, so permit = the active grants' remaining budgets + this budget (+ fee).

import { createPublicClient, formatUnits, http, parseAbi, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce } from "@allotrxyz/shared";
import { SPEND_CONTROLLER, allowanceBase, createGrantWithPermitTypedData, fetchRelayFee, readOwnerGrants, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotrxyz/spend-controller";

const daily = parseUnits(process.argv[2] ?? "0.50", 6);
const add = parseUnits(process.argv[3] ?? "1", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const collector = privateKeyToAccount(process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex).address;
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);

const info = (await (await fetch(`${BUDGET}/info`)).json()) as { feeFreeAgents?: { agents: string[] } | null };
const free = !!info.feeFreeAgents?.agents.some((a) => a.toLowerCase() === collector.toLowerCase());
const fee = free ? null : await fetchRelayFee(BUDGET);
const grantFee = fee?.grant ?? 0n;
if (!free) console.log(`(the relay doesn't list the collector as fee-free: a grant fee of ${formatUnits(grantFee, 6)} USDC will be paid)`);

const current = await pub.readContract({ address: USDC.address, abi: parseAbi(["function allowance(address,address) view returns (uint256)"]), functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, user.address), now);
if (unbounded.length) console.warn(`warning: there are active grants without a total limit (#${unbounded.map((g) => g.id).join(", #")}); keeping the current allowance`);
const permitValue = (unbounded.length ? current : base) + add + grantFee;
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
const permitSig = await user.signTypedData(usdcPermitTypedData({ owner: user.address, value: permitValue, nonce: permitNonce, deadline }));

const params: GrantParams = { agent: collector, periodLimit: daily, period: 86400, totalLimit: add, expiry: now + 30 * 86400, canDelegate: false };
const nonce = randomNonce();
const signature = await user.signTypedData(createGrantWithPermitTypedData({ owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient, nonce, deadline, permit: { value: permitValue, deadline, nonce: permitNonce } }));
const res = await fetch(`${BUDGET}/spend/grant`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(
    { owner: user.address, params, fee: grantFee, feeRecipient: fee?.recipient ?? null, nonce, deadline, signature, permit: { value: permitValue, deadline, nonce: permitNonce, signature: permitSig } },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
  ),
});
const body = (await res.json()) as { grantId?: string; txHash?: string; error?: string };
if (!res.ok) throw new Error(`the relay rejected it: ${body.error ?? res.status}`);
console.log(`fee grant #${body.grantId}: ${user.address} → collector ${collector}, ${formatUnits(daily, 6)} USDC per day (${body.txHash})`);
console.log(`total limit ${formatUnits(add, 6)} USDC; allowance: ${formatUnits(current, 6)} → ${formatUnits(permitValue - grantFee, 6)} USDC${free ? " (grant fee-free)" : ""}`);
