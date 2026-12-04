// Step 7 / A1: a spending grant from the user's wallet, with limits enforced ON-CHAIN.
//   npm run delegation:demo
//
//   1. Transfer USDC to the test user (the user's money stays in their own wallet)
//   2. Upgrade the user account to a smart wallet with EIP-7702 (the facilitator pays the gas)
//   3. User → orchestrator: 0.05 USDC per day, 30 days
//      Orchestrator → sub-agent: 0.02 USDC per day, 7 days  (narrowed sub-delegation)
//   4. The sub-agent signs payment leaves; the facilitator writes them on-chain with redeemDelegations
//   5. Show by simulation that the limits and single use are rejected on-chain
//
// No facilitator HTTP service here: the contract is called directly with the relayer wallet (it moves into the service in A2).

import { writeFileSync, mkdirSync } from "node:fs";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodePacked, encodeFunctionData,
  erc20Abi, formatUnits, http, parseSignature, type Address, type Chain, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, usdcDomain, authorizationTypes, eip3009Abi, randomNonce } from "@allotrxyz/shared";
import {
  upgradeTo7702, grantFromUser, redelegate, createPaymentLeaf, rootDelegator,
  DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, delegationManagerAbi, type Chain7710, type Erc7710Payload,
} from "@allotrxyz/delegation";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is missing: run npm run wallets first`);
  return v as Hex;
};
const user = privateKeyToAccount(env("USER_PRIVATE_KEY"));
const orchestratorKey = env("ORCHESTRATOR_PRIVATE_KEY");
const orchestrator = privateKeyToAccount(orchestratorKey);
const subagentKey = env("SUBAGENT_PRIVATE_KEY");
const subagent = privateKeyToAccount(subagentKey);
const agent = privateKeyToAccount(env("AGENT_PRIVATE_KEY")); // the old agent wallet: the user's USDC comes from here
const facilitator = privateKeyToAccount(env("FACILITATOR_PRIVATE_KEY"));
const seller = process.env.SELLER_ADDRESS as Address;

const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const relayer = createWalletClient({ account: facilitator, chain: anyChain, transport: http(rpcUrl) });

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const step = (n: string, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;

function reason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.reason ?? r.data?.errorName ?? r.shortMessage;
    return e.shortMessage;
  }
  return (e as Error).message;
}

// The facilitator's job: it builds the transfer call ITSELF and sends it with redeemDelegations.
function redeemArgs(p: Erc7710Payload, payTo: Address, amount: bigint) {
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [payTo, amount] });
  const execution = encodePacked(["address", "uint256", "bytes"], [USDC.address, 0n, transfer]); // ERC-7579 single call
  return [[p.permissionContext], [SINGLE_DEFAULT_MODE], [execution]] as const;
}
async function simulate(p: Erc7710Payload, payTo: Address, amount: bigint): Promise<string> {
  try {
    await pub.simulateContract({ account: facilitator, address: p.delegationManager, abi: delegationManagerAbi, functionName: "redeemDelegations", args: redeemArgs(p, payTo, amount) });
    return "would pass";
  } catch (e) {
    return `rejected → ${reason(e)}`;
  }
}
async function settle(p: Erc7710Payload, payTo: Address, amount: bigint) {
  const { request } = await pub.simulateContract({
    account: facilitator, address: p.delegationManager, abi: delegationManagerAbi, functionName: "redeemDelegations", args: redeemArgs(p, payTo, amount),
  });
  const hash = await relayer.writeContract({ ...request, gas: 800_000n }); // explicit gas cap against a malicious contract
  const r = await pub.waitForTransactionReceipt({ hash });
  return { hash, gasUsed: r.gasUsed, status: r.status };
}
const leaf = (c: Chain7710, amount: bigint) =>
  createPaymentLeaf({ chain: c, agentPrivateKey: subagentKey, agentAddress: subagent.address, facilitator: facilitator.address, asset: USDC.address, payTo: seller, amount, validForSeconds: 300 });

// ───────────────────────────────────────────────────────────────────────────
step("1", "Test USDC for the user (stays in their own wallet)");
if ((await usdcOf(user.address)) < 500_000n) {
  // 1 USDC from the old agent wallet with EIP-3009; the agent has no ETH, the facilitator pays the gas (the step 2 mechanism).
  const now = BigInt(Math.floor(Date.now() / 1000));
  const auth = { from: agent.address, to: user.address, value: 1_000_000n, validAfter: 0n, validBefore: now + 600n, nonce: randomNonce() };
  const sig = await agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: auth });
  const { v, r, s, yParity } = parseSignature(sig);
  const hash = await relayer.writeContract({
    address: USDC.address, abi: eip3009Abi, functionName: "transferWithAuthorization",
    args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
  });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`  1 USDC transferred: ${hash}`);
}
console.log(`  user ${short(user.address)}: ${fmt(await usdcOf(user.address))}`);

// ───────────────────────────────────────────────────────────────────────────
step("2", "EIP-7702: upgrading the user account to a smart wallet");
const up = await upgradeTo7702(user, pub, relayer);
console.log(up.alreadyUpgraded ? "  already upgraded" : `  upgraded (the facilitator paid the gas): ${up.txHash}`);
const code = await pub.getCode({ address: user.address });
console.log(`  account code: ${code}  (0xef0100 + smart wallet address)`);
console.log(`  same address: ${user.address}, same balance: ${fmt(await usdcOf(user.address))}`);

// ───────────────────────────────────────────────────────────────────────────
step("3", "Grant chain: user → orchestrator → sub-agent");
const now = Math.floor(Date.now() / 1000);
const userGrant = await grantFromUser({
  user, publicClient: pub, to: orchestrator.address,
  limit: { periodAmount: 50_000n, periodDuration: 86400, expiresAt: now + 30 * 86400 },
});
console.log(`  user → orchestrator ${short(orchestrator.address)}: 0.05 USDC per day, 30 days (signed by the user)`);
const subChain = await redelegate({
  chain: userGrant, delegatePrivateKey: orchestratorKey, delegateAddress: orchestrator.address, to: subagent.address,
  limit: { periodAmount: 20_000n, periodDuration: 86400, expiresAt: now + 7 * 86400 },
});
console.log(`  orchestrator → sub-agent ${short(subagent.address)}: 0.02 USDC per day, 7 days (signed by the orchestrator)`);
console.log(`  root of the chain (owner of the money): ${short(rootDelegator(subChain))}`);
mkdirSync(new URL("../data/", import.meta.url), { recursive: true });
writeFileSync(new URL("../data/delegations.json", import.meta.url), JSON.stringify({ userGrant, subChain }, null, 2));
console.log("  chain saved to data/delegations.json (outside git)");

// ───────────────────────────────────────────────────────────────────────────
step("4", "The sub-agent pays: 0.01 USDC → seller");
const before = { user: await usdcOf(user.address), seller: await usdcOf(seller) };
const p1 = await leaf(subChain, 10_000n);
const s1 = await settle(p1, seller, 10_000n);
console.log(`  tx ${s1.hash}  (${s1.status}, gas ${s1.gasUsed})`);
console.log(`  ${chain.blockExplorers!.default.url}/tx/${s1.hash}`);

step("5", "Again with the same leaf (replay)");
console.log(`  ${await simulate(p1, seller, 10_000n)}`);

step("6", "Second payment 0.01 USDC (fills the sub-agent's daily 0.02)");
const p2 = await leaf(subChain, 10_000n);
const s2 = await settle(p2, seller, 10_000n);
console.log(`  tx ${s2.hash}  (${s2.status}, gas ${s2.gasUsed})`);

step("7", "Third payment 0.01 USDC: exceeds the sub-agent's daily limit");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), seller, 10_000n)}`);

step("8", "The leaf signs 0.01, the facilitator tries to pull 0.015");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), seller, 15_000n)}`);

step("9", "The leaf's recipient is the seller, the facilitator tries to redirect the money to itself");
console.log(`  ${await simulate(await leaf(subChain, 10_000n), facilitator.address, 10_000n)}`);

step("10", "Result");
const after = { user: await usdcOf(user.address), seller: await usdcOf(seller) };
console.log(`  User:   ${fmt(before.user)} → ${fmt(after.user)}   (the money left the user's wallet directly)`);
console.log(`  Seller: ${fmt(before.seller)} → ${fmt(after.seller)}`);
console.log(`  The sub-agent and orchestrator held no ETH/USDC, they only signed.\n`);
