// Shows the ETH and USDC balances of the three test wallets on Base Sepolia.
//
// Two different kinds of "read" here:
//  - ETH balance: the chain's native currency, asked directly from the node (eth_getBalance).
//  - USDC balance: USDC is a smart contract; the balance lives in a table inside the contract.
//    To read it we call the contract's balanceOf(address) function (eth_call).
// Both are reads: no signature needed, no gas paid.

import { formatEther, formatUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { publicClient, USDC, erc20Abi, chain } from "@allotrxyz/shared";

const roles = [
  ["Agent", process.env.AGENT_PRIVATE_KEY],
  ["Facilitator", process.env.FACILITATOR_PRIVATE_KEY],
  ["Seller", process.env.SELLER_PRIVATE_KEY],
] as const;

if (roles.some(([, pk]) => !pk)) {
  console.error("Wallets missing. Run `npm run wallets` first.");
  process.exit(1);
}

const blockNumber = await publicClient.getBlockNumber();
const tokenName = await publicClient.readContract({
  address: USDC.address,
  abi: erc20Abi,
  functionName: "name",
});
console.log(`\n${chain.name} (chainId ${chain.id}) — latest block #${blockNumber}`);
console.log(`Token: ${tokenName} @ ${USDC.address}\n`);

for (const [label, pk] of roles) {
  const { address } = privateKeyToAccount(pk as Hex);
  const [eth, usdc] = await Promise.all([
    publicClient.getBalance({ address }),
    publicClient.readContract({
      address: USDC.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address],
    }),
  ]);
  console.log(
    `  ${label.padEnd(12)} ${address}  ETH: ${formatEther(eth).padEnd(12)} USDC: ${formatUnits(usdc, USDC.decimals)}`,
  );
}
console.log();
