// The example of the README, so that the compiler reads it too.

import { createPublicClient, createWalletClient, erc20Abi, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createSelflatch } from "selflatch";
import { openStore } from "selflatch/sqlite";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const agent = privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`);
const client = createPublicClient({ chain: base, transport: http(process.env.RPC_URL) });

const selflatch = createSelflatch({
  client,
  second: createPublicClient({ chain: base, transport: http(process.env.SECOND_RPC_URL) }), // another provider
  token: { address: USDC },
  wallets: () => [{ address: agent.address, name: "agent 1" }], // or from your database; asked again every round
  ...openStore("./data/selflatch.db"), // the folder has to exist, on a disk that survives a restart
  file: "./data/latch.json",
  live: process.env.WS_RPC_URL, // wss://…, optional: notices within about a second instead of two minutes
  recover: async () => {
    // Runs after everything has stopped, and again every two minutes until it doesn't throw.
    const balance = await client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
    if (!balance) return;
    const wallet = createWalletClient({ account: selflatch.signer(agent, { whileShut: true }), chain: base, transport: http(process.env.RPC_URL) });
    const hash = await wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [process.env.COLD_WALLET as `0x${string}`, balance] });
    const { status } = await client.waitForTransactionReceipt({ hash });
    if (status !== "success") throw new Error("the transfer failed");
  },
  tell: (t) => console.error(t), // send "latched", "recover-failed" and "blind" to a phone
});
selflatch.start();

// From now on the key is used through this signer only
const signer = selflatch.signer(agent);

export { signer };
