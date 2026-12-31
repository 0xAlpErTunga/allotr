// The facilitator's sender wallets (FACILITATOR_TILLS): what they hold, and sending it back to the settlement wallet, e.g. before the
// settlement key is changed (the wallets' keys come from it). Stop the facilitator before emptying them.
//   npm run facilitator:tills -- 50            show the first 50
//   npm run facilitator:tills -- 50 --empty    send everything back

import { createPublicClient, createWalletClient, formatEther, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, network, rpcTransport } from "@allotrxyz/shared";
import { tillKey } from "../packages/facilitator/src/viem-tills.ts";

const count = Number(process.argv[2]);
if (!Number.isInteger(count) || count < 1 || count > 500) throw new Error("usage: facilitator:tills -- <count 1-500> [--empty]");
const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex;
const main = privateKeyToAccount(pk).address;
const anyChain: Chain = chain;
const client = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const accounts = Array.from({ length: count }, (_, i) => privateKeyToAccount(tillKey(pk, chain.id, i)));
let total = 0n;
let back = 0n;
for (const [i, account] of accounts.entries()) {
  const balance = await client.getBalance({ address: account.address });
  total += balance;
  console.log(`${String(i).padStart(3)}  ${account.address}  ${formatEther(balance)} ETH`);
  if (!process.argv.includes("--empty") || balance === 0n) continue;
  const { maxFeePerGas, maxPriorityFeePerGas } = await client.estimateFeesPerGas();
  const left = balance - 21_000n * maxFeePerGas - 1_000_000_000n; // the last part is for the L1 data fee
  if (left <= 0n) continue;
  const wallet = createWalletClient({ account, chain: anyChain, transport: rpcTransport() });
  const hash = await wallet.sendTransaction({ to: main, value: left, gas: 21_000n, maxFeePerGas, maxPriorityFeePerGas } as never);
  await client.waitForTransactionReceipt({ hash });
  back += left;
}
console.log(`\n${network.name}: ${formatEther(total)} ETH in ${count} wallets${process.argv.includes("--empty") ? `, ${formatEther(back)} ETH sent back to ${main}` : ""}`);
