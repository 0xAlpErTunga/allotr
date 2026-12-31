// The settle guard's fixed address, and that the service puts it there itself ("auto"), once, with nothing added to its code.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, custom, numberToHex, parseTransaction, type Chain, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { CREATE2_FACTORY, settleGuardAddress, settleGuardDeployment } from "../src/settle-guard.ts";
import { viemTills } from "../src/viem-tills.ts";
import { ASSET } from "./helpers.ts";

test("the compiled code belongs to the contract as it is written now", () => {
  const source = readFileSync(new URL("../../../contracts/src/SettleGuard.sol", import.meta.url), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).join("\n");
  // Another hash: the contract changed. Compile it (solc 0.8.30, contracts/foundry.toml), put the code in src/settle-guard.ts, raise the salt's version there and in the script.
  assert.equal(createHash("sha256").update(source).digest("hex"), "41da02ddb8fedfb636b580a9d823d0b0cc23442290d4743f5073e3907c5c17c0");
  assert.equal(settleGuardAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), "0xcE0004350983ad023eD0D259EC9a4EA78991dc66"); // USDC on Base
  assert.equal(settleGuardAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e"), "0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD"); // USDC on Base Sepolia
});

/** A chain where the guard is there or not. `lands`: does the transaction put it there? */
function setup(o: { there?: boolean; factory?: boolean; lands?: boolean; gwei?: bigint } = {}) {
  const at = settleGuardAddress(ASSET).toLowerCase(), sent: ReturnType<typeof parseTransaction>[] = [], lines: string[] = [];
  let there = o.there ?? false;
  const chain: Chain = baseSepolia;
  const request = async ({ method, params }: { method: string; params: any[] }) => {
    switch (method) {
      case "eth_chainId": return numberToHex(chain.id);
      case "eth_getCode": return params[0].toLowerCase() === at ? (there ? "0x60" : "0x") : params[0].toLowerCase() === CREATE2_FACTORY.toLowerCase() && o.factory !== false ? "0x60" : "0x";
      case "eth_estimateGas": return numberToHex(260_000n);
      case "eth_maxPriorityFeePerGas": return "0xf4240";
      case "eth_blockNumber": return "0x64";
      case "eth_getTransactionCount": return numberToHex(sent.length);
      case "eth_getBlockByNumber": return { number: "0x64", baseFeePerGas: numberToHex((o.gwei ?? 0n) * 10n ** 9n || 5_000_000n), timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" };
      case "eth_sendRawTransaction": sent.push(parseTransaction(params[0] as Hex)); there = o.lands ?? true; return `0x${"ab".repeat(32)}`;
      case "eth_getTransactionReceipt": return { status: there ? "0x1" : "0x0", blockNumber: "0x64", transactionHash: params[0], logs: [], gasUsed: "0x1", effectiveGasPrice: "0x1", cumulativeGasUsed: "0x1", type: "0x2", transactionIndex: "0x0" };
    }
    throw new Error(`unexpected ${method}`);
  };
  const transport = custom({ request: request as never }, { retryCount: 0 }), key = generatePrivateKey();
  const v = viemTills({
    publicClient: createPublicClient({ chain, transport }), wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport, dataSuffix: "0xabcd" }),
    privateKey: key, count: 2, asset: ASSET, reserveWei: 0n, guard: "auto", dataSuffix: "0xabcd", log: (l) => lines.push(l), sendTo: [async () => ({ result: "0x" })],
  });
  return { v, sent, lines };
}

test("auto: put there once, without the suffix of our other transactions, then used", async () => {
  const { v, sent, lines } = setup();
  await Promise.all([v.findGuard(), v.findGuard()]);
  await v.findGuard();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.to?.toLowerCase(), sent[0]!.data], [settleGuardDeployment(ASSET).to.toLowerCase(), settleGuardDeployment(ASSET).data]);
  assert.equal(v.guard(), settleGuardAddress(ASSET));
  assert.deepEqual(lines, []);
});

test("auto: already there, it is used and nothing is sent", async () => {
  const { v, sent } = setup({ there: true });
  await v.findGuard();
  assert.deepEqual([sent.length, v.guard()], [0, settleGuardAddress(ASSET)]);
});

test("auto: not without the factory, not while gas is dear, and not over and over", async () => {
  for (const [o, tries] of [[{ factory: false }, 0], [{ gwei: 1n }, 0], [{ lands: false }, 3]] as const) {
    const { v, sent, lines } = setup(o);
    for (let i = 0; i < 6; i++) await v.findGuard();
    assert.deepEqual([sent.length, v.guard()], [tries, undefined]);
    assert.equal(lines.length, 1);
  }
});
