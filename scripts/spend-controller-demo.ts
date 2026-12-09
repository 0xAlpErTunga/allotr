// SpendController live test (Base Sepolia, real test USDC). The user and agent hold no ETH; the budget relay
// submits every transaction:
//   1-2. createGrantWithPermit: permit (0.10 + grant fee) + grant (0.05 per day, 7 days) + 0.01 grant fee,
//        in ONE transaction                                ← two user signatures
//   3. topUpWithSig(0.01) → money DIRECTLY from the user to the agent ← agent signature
//   4. limit test: a top-up exceeding the daily limit must be rejected in simulation
//   5. revokeWithSig → the next top-up must be rejected       ← user signature
//   npm run contracts:demo   (first npm run contracts:build)

import { readFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, erc20Abi, formatUnits, http, parseSignature, parseUnits,
  zeroAddress, type Abi, type Address, type Chain, type Hex,
} from "viem";
import { BaseError, ContractFunctionRevertedError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, randomNonce, usdcDomain } from "@allotrxyz/shared";
import { SPEND_CONTROLLER, relayFee, spendTypes } from "@allotrxyz/spend-controller";

const abi = JSON.parse(readFileSync(new URL("../contracts/out/SpendController.sol/SpendController.json", import.meta.url), "utf8")).abi as Abi;

const user = privateKeyToAccount(process.env.USER_PRIVATE_KEY as Hex);
const agent = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const relayer = privateKeyToAccount(process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const relay = createWalletClient({ account: relayer, chain: anyChain, transport: http(rpcUrl) });

const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const now = () => Math.floor(Date.now() / 1000);
const step = (n: string, s: string) => console.log(`\n── ${n}. ${s}`);
// Extracts the contract's custom error name (e.g. PeriodLimitExceeded).
const revertName = (e: unknown) => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  return r instanceof ContractFunctionRevertedError && r.data ? `${r.data.errorName}(${(r.data.args ?? []).join(", ")})` : (e as Error).message.split("\n")[0];
};
const scDomain = { name: "Allotr SpendController", version: "1", chainId: chain.id, verifyingContract: SPEND_CONTROLLER } as const;

async function send(label: string, fn: () => Promise<Hex>) {
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} failed: ${hash}`);
  console.log(`  ✓ ${label}: ${r.gasUsed} gas  (${hash})`);
  return r;
}

const before = { user: await usdcOf(user.address), agent: await usdcOf(agent.address) };
console.log(`user ${user.address}: ${fmt(before.user)} · agent ${agent.address}: ${fmt(before.agent)}`);

// ── 1. permit ─────────────────────────────────────────────────────────
// Grant fee (the default in the relay tariff): added to the permit, pulled from the allowance when the grant is created.
const GRANT_FEE = parseUnits("0.01", 6);
step("1", "USDC permit signature: SpendController can pull at most 0.10 + 0.01 fee (doesn't go on-chain yet)");
const permitValue = parseUnits("0.10", 6) + GRANT_FEE;
const deadline = BigInt(now() + 3600);
const permitNonce = await pub.readContract({
  address: USDC.address, functionName: "nonces", args: [user.address],
  abi: [{ type: "function", name: "nonces", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }],
});
const permitSig = await user.signTypedData({
  domain: usdcDomain, // EIP-712 domain: name "USDC", version "2" (values read from the chain)
  types: { Permit: [
    { name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ] },
  primaryType: "Permit",
  message: { owner: user.address, spender: SPEND_CONTROLLER, value: permitValue, nonce: permitNonce, deadline },
});
const { v, r, s } = parseSignature(permitSig);

// ── 2. signed grant (in the same transaction as the permit, with the relay's grant fee) ──
step("2", `Grant: the agent at most 0.05 per day, 7 days; permit + grant + ${formatUnits(GRANT_FEE, 6)} grant fee in one transaction`);
const params = { agent: agent.address, periodLimit: parseUnits("0.05", 6), period: 86400, totalLimit: 0n, expiry: now() + 7 * 86400, canDelegate: false };
const cNonce = randomNonce();
const createSig = await user.signTypedData({
  domain: scDomain,
  types: { CreateGrantWithPermit: spendTypes.CreateGrantWithPermit }, // the permit's value, deadline and token nonce are signed too
  primaryType: "CreateGrantWithPermit",
  message: {
    owner: user.address, token: USDC.address, ...params, fee: GRANT_FEE, feeRecipient: relayer.address,
    permitValue, permitDeadline: deadline, permitNonce, nonce: cNonce, deadline,
  },
});
const relayBeforeGrant = await usdcOf(relayer.address);
await send("createGrantWithPermit", () =>
  relay.writeContract({
    address: SPEND_CONTROLLER, abi, functionName: "createGrantWithPermit",
    args: [user.address, USDC.address, params, GRANT_FEE, relayer.address, cNonce, deadline, createSig, { value: permitValue, deadline, nonce: permitNonce, v: Number(v), r, s }],
  }),
);
console.log(`  grant fee received by the relay: ${formatUnits((await usdcOf(relayer.address)) - relayBeforeGrant, 6)} USDC`);
const grantId = (await pub.readContract({ address: SPEND_CONTROLLER, abi, functionName: "grantCount" })) as bigint;
console.log(`  grant id: ${grantId}`);

// ── 3. signed top-up ────────────────────────────────────────────────
// The fee and its recipient are part of the signature (0 and the zero address for a fee-free top-up).
const signTopUp = (amount: bigint, nonce: Hex, fee = 0n, feeRecipient: Address = zeroAddress) =>
  agent.signTypedData({
    domain: scDomain,
    types: { TopUp: spendTypes.TopUp },
    primaryType: "TopUp",
    message: { grantId, amount, fee, feeRecipient, nonce, deadline },
  });

step("3", "Top-up 0.01: the agent signs, the relay submits, the money goes directly from the user to the agent");
const t1 = randomNonce();
const amount = parseUnits("0.01", 6);
await send("topUpWithSig (first, fee-free)", async () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, 0n, zeroAddress, t1, deadline, await signTopUp(amount, t1)] }));
// The second top-up with the relay fee (0.25%, no floor): the fee goes from the owner to the relay, deducted from the limit with the amount.
const t2 = randomNonce();
const fee = relayFee(amount, { min: 0n, bps: 25 });
const relayBefore = await usdcOf(relayer.address);
await send(`topUpWithSig (second, fee ${formatUnits(fee, 6)})`, async () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, fee, relayer.address, t2, deadline, await signTopUp(amount, t2, fee, relayer.address)] }));
console.log(`  fee received by the relay: ${formatUnits((await usdcOf(relayer.address)) - relayBefore, 6)} USDC`);

// ── 4. limit ──────────────────────────────────────────────────────────
step("4", "A top-up exceeding the daily limit (0.04 > remaining 0.03) must be rejected on-chain");
const t3 = randomNonce();
const tooMuch = parseUnits("0.04", 6);
try {
  await pub.simulateContract({ account: relayer, address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, tooMuch, 0n, zeroAddress, t3, deadline, await signTopUp(tooMuch, t3)] });
  throw new Error("UNEXPECTED: the limit overrun was accepted");
} catch (e) {
  if ((e as Error).message.startsWith("UNEXPECTED")) throw e;
  console.log(`  ✓ rejected: ${revertName(e)}`);
}
console.log(`  remaining (available): ${fmt((await pub.readContract({ address: SPEND_CONTROLLER, abi, functionName: "available", args: [grantId] })) as bigint)}`);

// ── 5. iptal ──────────────────────────────────────────────────────────
step("5", "Revoke (user signature, no ETH) → the next top-up must be rejected");
const rNonce = randomNonce();
const revokeSig = await user.signTypedData({
  domain: scDomain,
  types: { Revoke: [{ name: "grantId", type: "uint256" }, { name: "signer", type: "address" }, { name: "nonce", type: "bytes32" }, { name: "deadline", type: "uint256" }] },
  primaryType: "Revoke",
  message: { grantId, signer: user.address, nonce: rNonce, deadline },
});
await send("revokeWithSig", () => relay.writeContract({ address: SPEND_CONTROLLER, abi, functionName: "revokeWithSig", args: [grantId, user.address, rNonce, deadline, revokeSig] }));
const t4 = randomNonce();
try {
  await pub.simulateContract({ account: relayer, address: SPEND_CONTROLLER, abi, functionName: "topUpWithSig", args: [grantId, amount, 0n, zeroAddress, t4, deadline, await signTopUp(amount, t4)] });
  throw new Error("UNEXPECTED: a top-up from a revoked grant was accepted");
} catch (e) {
  if ((e as Error).message.startsWith("UNEXPECTED")) throw e;
  console.log(`  ✓ rejected: ${revertName(e)}`);
}

// ── Result ─────────────────────────────────────────────────────────────
const after = { user: await usdcOf(user.address), agent: await usdcOf(agent.address) };
const left = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [user.address, SPEND_CONTROLLER] });
console.log(`\nuser: ${fmt(before.user)} → ${fmt(after.user)} · agent: ${fmt(before.agent)} → ${fmt(after.agent)}`);
console.log(`remaining allowance: ${fmt(left)} · the contract's USDC balance: ${fmt(await usdcOf(SPEND_CONTROLLER))}`);
