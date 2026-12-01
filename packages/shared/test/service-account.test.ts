// The service wallet's nonce manager: the fake RPC always returns the same (stale) "pending transaction count".
// Without a manager, concurrent sends get the same nonce; with serviceAccount they're all distinct and consecutive.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { serviceAccount } from "../src/chain.ts";

const PK = `0x${"11".repeat(32)}` as Hex;
const TO = `0x${"22".repeat(20)}` as const;

function fakeRpc(o: { failNth?: number } = {}) {
  const nonces: number[] = [];
  let sends = 0;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_chainId") return `0x${baseSepolia.id.toString(16)}`;
      if (method === "eth_getTransactionCount") return "0x5"; // node is behind: always 5
      if (method === "eth_sendRawTransaction") {
        const raw = (params as Hex[])[0];
        if (++sends === o.failNth) throw new Error("rpc dropped");
        nonces.push(parseTransaction(raw).nonce!);
        return keccak256(raw);
      }
      // viem tries eth_fillTransaction first; if we return "unsupported" (-32601) it fills locally without retrying.
      if (method === "eth_fillTransaction") throw Object.assign(new Error("method not found"), { code: -32601 });
      throw new Error(`unexpected RPC: ${method}`);
    },
  });
  return { transport, nonces };
}

const send = (wallet: ReturnType<typeof createWalletClient>) =>
  wallet.sendTransaction({ account: wallet.account!, chain: baseSepolia, to: TO, value: 0n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });

test("account without a manager: concurrent sends get the same nonce (proof of the problem)", async () => {
  const { transport, nonces } = fakeRpc();
  const wallet = createWalletClient({ account: privateKeyToAccount(PK), chain: baseSepolia, transport });
  await Promise.all([send(wallet), send(wallet), send(wallet)]);
  assert.deepEqual(nonces, [5, 5, 5]);
});

test("serviceAccount: concurrent and consecutive sends get distinct, sequential nonces", async () => {
  const { transport, nonces } = fakeRpc();
  const wallet = createWalletClient({ account: serviceAccount(PK), chain: baseSepolia, transport });
  await Promise.all([send(wallet), send(wallet), send(wallet)]);
  await send(wallet); // even if the RPC still says 5, it isn't reused
  assert.deepEqual([...nonces].sort(), [5, 6, 7, 8]);
});

test("serviceAccount: after a failed send the counter is re-read from the chain", async () => {
  const { transport, nonces } = fakeRpc({ failNth: 1 });
  const wallet = createWalletClient({ account: serviceAccount(PK), chain: baseSepolia, transport });
  await assert.rejects(send(wallet), /rpc dropped/);
  await send(wallet);
  assert.deepEqual(nonces, [5]); // 5 couldn't be sent: 5 is reused with no gap left
});
