// The example of the README, so that the compiler reads it too.

import { createPublicClient, createWalletClient, erc20Abi, getAddress, http, parseAbi, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createSelflatch } from "selflatch";
import { ntfy, ring } from "selflatch/phone";
import { openStore } from "selflatch/sqlite";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const agent = privateKeyToAccount(process.env.AGENT_KEY as Hex);
const COLD = getAddress(process.env.COLD_WALLET!); // throws now, not at the theft
// Another wallet, with a little ETH: it sends the recovery, because x402 wallets hold no ETH themselves
const sender = createWalletClient({ account: privateKeyToAccount(process.env.SENDER_KEY as Hex), chain: base, transport: http(process.env.RPC_URL) });
const client = createPublicClient({ chain: base, transport: http(process.env.RPC_URL) });
const phone = ring([ntfy({ topic: process.env.NTFY_TOPIC! })]); // better two that share nothing

const selflatch = createSelflatch({
  client,
  second: createPublicClient({ chain: base, transport: http(process.env.SECOND_RPC_URL) }), // another provider
  token: { address: USDC },
  wallets: () => [{ address: agent.address, name: "agent 1" }], // or from your database; asked again every round
  ...openStore("/data/selflatch.db"), // the folder has to exist, on a disk that survives a restart
  file: "/data/latch.json",
  live: process.env.WS_RPC_URL, // wss://…, optional: notices within about a second instead of two minutes
  brakes: { hour: 50_000_000n, day: 200_000_000n, newTo: { wait: 86_400, most: 5_000_000n }, free: (to) => to === COLD }, // your own numbers, in millionths of a USDC
  recover: async () => {
    // Runs after everything has stopped, again every two minutes until it doesn't throw, and then every ten minutes
    // while it stays shut, because money can still come in
    const value = await client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
    if (!value) return;
    const message = { from: agent.address, to: COLD, value, validAfter: 0n, validBefore: BigInt(Math.floor(Date.now() / 1000) + 600), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
    const signature = await selflatch.signer(agent, { whileShut: true }).signTypedData({
      domain: { name: "USD Coin", version: "2", chainId: base.id, verifyingContract: USDC }, primaryType: "TransferWithAuthorization", message,
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    });
    const hash = await sender.writeContract({
      address: USDC, abi: parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)"]),
      functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, signature],
    });
    const { status } = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (status !== "success") throw new Error("the transfer failed");
  },
  tell: phone, // only what is urgent, without addresses and amounts; those are in the log
});
selflatch.start(); // creating it has already tried whether the latch can be written

// From now on the key is used through this signer only
const signer = selflatch.signer(agent);

export { signer };
