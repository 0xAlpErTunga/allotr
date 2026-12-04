// Step 2: the first signed transfer (the core of x402, no HTTP yet).
//
//   AGENT       signs the check (sends nothing on-chain, needs no ETH)
//   FACILITATOR takes the check to the USDC contract, pays the gas
//   USDC        verifies the signature, moves the money from the agent to the seller
//
// Then we try two attacks: cashing the same check again (replay) and changing the amount.

import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  formatUnits,
  http,
  parseSignature,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  chain,
  rpcUrl,
  publicClient,
  USDC,
  erc20Abi,
  usdcDomain,
  authorizationTypes,
  eip3009Abi,
  randomNonce,
  type TransferAuthorization,
} from "@allotrxyz/shared";

const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const facilitator = privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;

const facilitatorWallet = createWalletClient({ account: facilitator, chain, transport: http(rpcUrl) });

const usdc = (a: Address) =>
  publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const step = (n: number, title: string) => console.log(`\n── ${n}. ${title} ${"─".repeat(Math.max(0, 50 - title.length))}`);

// Tries a contract call WITHOUT sending it (eth_call). Returns the reason if it reverts.
async function trySimulate(auth: TransferAuthorization, sig: Hex): Promise<string> {
  const { v, r, s, yParity } = parseSignature(sig);
  try {
    await publicClient.simulateContract({
      account: facilitator,
      address: USDC.address,
      abi: eip3009Abi,
      functionName: "transferWithAuthorization",
      args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
    });
    return "PASSED (this shouldn't happen!)";
  } catch (e) {
    // viem wraps the error in layers; the inner "contract reverted" error carries the reason.
    const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const reason = reverted instanceof ContractFunctionRevertedError ? reverted.reason : undefined;
    return `rejected → "${reason ?? (e as Error).message.split("\n")[0]}"`;
  }
}

// ───────────────────────────────────────────────────────────────────────────
step(1, "Starting balances");
const before = { agent: await usdc(agent.address), seller: await usdc(seller) };
const facEthBefore = await publicClient.getBalance({ address: facilitator.address });
console.log(`  Agent  USDC: ${fmt(before.agent)}`);
console.log(`  Seller USDC: ${fmt(before.seller)}`);

// ───────────────────────────────────────────────────────────────────────────
step(2, "The agent writes the check (EIP-712 message)");
const now = BigInt(Math.floor(Date.now() / 1000));
const auth: TransferAuthorization = {
  from: agent.address,
  to: seller,
  value: 10_000n, // 0.01 USDC
  validAfter: now - 60n, // start 1 min back against clock skew
  validBefore: now + 600n, // valid for 10 min
  nonce: randomNonce(),
};
console.log(`  from        ${auth.from}  (agent)`);
console.log(`  to          ${auth.to}  (seller)`);
console.log(`  value       ${auth.value}  (= ${fmt(auth.value)} USDC)`);
console.log(`  validAfter  ${auth.validAfter}  /  validBefore ${auth.validBefore}`);
console.log(`  nonce       ${auth.nonce}`);

// ───────────────────────────────────────────────────────────────────────────
step(3, "The agent signs (offline, nothing goes on-chain)");
const signature = await agent.signTypedData({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: auth,
});
console.log(`  signature (65 bytes): ${signature}`);

// ───────────────────────────────────────────────────────────────────────────
step(4, "Off-chain verification: recover the address from the signature");
const recovered = await recoverTypedDataAddress({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: auth,
  signature,
});
console.log(`  recovered address: ${recovered}  ${recovered === agent.address ? "✓ agent" : "✗ MISMATCH"}`);
const tampered = await recoverTypedDataAddress({
  domain: usdcDomain,
  types: authorizationTypes,
  primaryType: "TransferWithAuthorization",
  message: { ...auth, value: 10_000_000n }, // a forged check changed to 10 USDC
  signature,
});
console.log(`  if the amount is made 10 USDC: ${tampered}  (someone else entirely → the contract rejects)`);

// ───────────────────────────────────────────────────────────────────────────
step(5, "The facilitator takes the check to the contract");
const used0 = await publicClient.readContract({
  address: USDC.address, abi: eip3009Abi, functionName: "authorizationState", args: [auth.from, auth.nonce],
});
console.log(`  was the nonce used before? ${used0}`);

const { v, r, s, yParity } = parseSignature(signature);
// Simulate first: if the transaction would fail we learn it without spending gas.
const { request } = await publicClient.simulateContract({
  account: facilitator,
  address: USDC.address,
  abi: eip3009Abi,
  functionName: "transferWithAuthorization",
  args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
});
console.log("  simulation succeeded, sending the transaction...");
const hash = await facilitatorWallet.writeContract(request);
console.log(`  tx: ${hash}`);
console.log(`  ${chain.blockExplorers.default.url}/tx/${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log(`  block #${receipt.blockNumber}, status: ${receipt.status}, gas: ${receipt.gasUsed}`);

// ───────────────────────────────────────────────────────────────────────────
step(6, "Result");
const after = { agent: await usdc(agent.address), seller: await usdc(seller) };
const facEthAfter = await publicClient.getBalance({ address: facilitator.address });
console.log(`  Agent  USDC: ${fmt(before.agent)} → ${fmt(after.agent)}`);
console.log(`  Seller USDC: ${fmt(before.seller)} → ${fmt(after.seller)}`);
console.log(`  Gas paid by the facilitator: ${formatUnits(facEthBefore - facEthAfter, 18)} ETH`);
console.log(`  Gas paid by the agent: 0 (it sent no transaction)`);

// ───────────────────────────────────────────────────────────────────────────
step(7, "Attack attempts (by simulation, without spending gas)");
const used1 = await publicClient.readContract({
  address: USDC.address, abi: eip3009Abi, functionName: "authorizationState", args: [auth.from, auth.nonce],
});
console.log(`  is the nonce used now? ${used1}`);
console.log(`  a) Cashing the same check again (replay):  ${await trySimulate(auth, signature)}`);
const fresh = { ...auth, nonce: randomNonce() };
const freshSig = await agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: fresh });
console.log(`  b) Raising the amount on a valid signature: ${await trySimulate({ ...fresh, value: 10_000_000n }, freshSig)}`);
console.log(`  c) Redirecting to the facilitator:          ${await trySimulate({ ...fresh, to: facilitator.address }, freshSig)}`);
console.log(`  d) Expired check:                           ${await trySimulate({ ...fresh, validBefore: now - 1n }, freshSig)}`);
console.log(`  e) The same fresh check, untouched:         ${(await trySimulate(fresh, freshSig)).startsWith("PASSED") ? "would pass ✓ (but we don't send it)" : "?"}`);
console.log();
