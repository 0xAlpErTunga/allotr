// Gives a SpendController grant from the test user to the orchestrator (the user spends no ETH: two signatures, the relay submits).
//   npm run grant:spend -- 0.20 2      (daily limit, budget = the grant's total limit; defaults 0.20 and 2)
// Permit (allowance) = the owner's active grants' remaining budgets + this budget + the grant fee (a USDC permit overwrites
// the allowance: writing only the new budget would leave the other grants short).
// First: npm run budget. The result is written to data/spend-grant.json; the MCP server uses the contract path if the file exists.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createPublicClient, erc20Abi, formatUnits, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce } from "@allotrxyz/shared";
import { SPEND_CONTROLLER, allowanceBase, createGrantWithPermitTypedData, fetchRelayFee, readOwnerGrants, usdcPermitAbi, usdcPermitTypedData, type GrantParams } from "@allotrxyz/spend-controller";

const daily = parseUnits(process.argv[2] ?? "0.20", 6);
const budget = parseUnits(process.argv[3] ?? "2", 6);
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const pub = createPublicClient({ chain: chain as Chain, transport: http(rpcUrl) });
const now = Math.floor(Date.now() / 1000);
const deadline = BigInt(now + 600);

// 1. permit: the contract can pull at most `budget` (no money moves)
const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [user.address] });
// The relay's grant fee (tariff /info): added to the permit and part of the grant signature; pulled from the allowance when the grant is created.
const fee = await fetchRelayFee(BUDGET);
const grantFee = fee?.grant ?? 0n;
const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, user.address), now);
const current = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
if (unbounded.length) console.warn(`warning: there are active grants without a total limit (#${unbounded.map((g) => g.id).join(", #")}); keeping the current allowance`);
const permitValue = (unbounded.length ? current : base) + budget + grantFee;
const permitSig = await user.signTypedData(usdcPermitTypedData({ owner: user.address, value: permitValue, nonce: permitNonce, deadline }));

// 2. grant: the orchestrator at most `daily` per day, 30 days
const params: GrantParams = { agent: orchestrator.address, periodLimit: daily, period: 86400, totalLimit: budget, expiry: now + 30 * 86400, canDelegate: false };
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
if (!res.ok || !body.grantId) {
  console.error(`the relay rejected it: ${body.error ?? res.status}`);
  process.exit(1);
}

const dir = new URL("../data/", import.meta.url);
if (!existsSync(dir)) mkdirSync(dir);
writeFileSync(
  new URL("spend-grant.json", dir),
  JSON.stringify({ grantId: body.grantId, owner: user.address, agent: orchestrator.address, controller: SPEND_CONTROLLER, daily: daily.toString(), budget: budget.toString() }, null, 2),
);
console.log(`grant #${body.grantId}: user → orchestrator, ${formatUnits(daily, 6)} USDC per day, ${formatUnits(budget, 6)} USDC total, 30 days`);
console.log(`  allowance: ${formatUnits(current, 6)} → ${formatUnits(permitValue - grantFee, 6)} USDC`);
console.log(`  permit + grant (one transaction) ${body.txHash}, grant fee ${grantFee}\n  → data/spend-grant.json (used by the MCP server)`);
