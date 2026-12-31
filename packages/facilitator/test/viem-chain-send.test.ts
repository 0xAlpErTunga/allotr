// The real writer and reader against a fake node: the hash is known before anything is sent, and a node's failure isn't a refusal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, custom, encodeErrorResult, keccak256, numberToHex, parseTransaction, RpcRequestError, type Chain, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { serviceAccount } from "@allotrxyz/shared";
import { viemChainReader, viemChainWriter } from "../src/viem-chain.ts";
import { MINED, REPLACED, replacedNode } from "../../shared/test/replaced.ts";
import { ASSET, CHAIN_ID, randomNonce } from "./helpers.ts";

const auth = { from: "0x8432332077D59b4395dE19b4ce47f689a6C985C9", to: "0x152E00302964c464f09840c3558284343a17781D", value: 1n, validAfter: 0n, validBefore: 2_000_000_000n, nonce: randomNonce() } as const;
const error = (code: number, message: string, data?: Hex) => new RpcRequestError({ body: {}, error: { code, message, ...(data && { data }) }, url: "http://node" });

async function setup(call?: () => never) {
  const raw: Hex[] = [];
  const request = async ({ method, params }: { method: string; params?: any }) => {
    if (method === "eth_chainId") return numberToHex(CHAIN_ID);
    if (method === "eth_getTransactionCount") return "0x7";
    if (method === "eth_getBlockByNumber") return { number: "0x64", baseFeePerGas: "0x4c4b40", timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" };
    if (method === "eth_maxPriorityFeePerGas") return "0xf4240";
    if (method === "eth_sendRawTransaction") return (raw.push(params[0]), keccak256(params[0]));
    if (method === "eth_call" && call) return call();
    throw error(-32601, `no ${method}`);
  };
  const chain: Chain = baseSepolia;
  const transport = custom({ request: request as never }, { retryCount: 0 });
  const client = createPublicClient({ chain, transport });
  const account = serviceAccount(generatePrivateKey());
  const signature = await account.signMessage({ message: "any well-formed signature" });
  return { raw, signature, reader: viemChainReader(client, account.address), writer: viemChainWriter(client, createWalletClient({ account, chain, transport })) };
}

test("the hash is told before the transaction is sent; the wallet's nonce counter goes on", async () => {
  const s = await setup();
  const told: [Hex, number][] = [];
  const signed = async (h: Hex) => void told.push([h, s.raw.length]);
  const hashes = [await s.writer.sendTransfer(ASSET, auth, s.signature, signed), await s.writer.sendTransfer(ASSET, auth, s.signature, signed)];
  assert.deepEqual(told, [[hashes[0]!, 0], [hashes[1]!, 1]]);
  assert.deepEqual(s.raw.map((x) => parseTransaction(x).nonce), [7, 8]);
});

test("the hash can't be saved: nothing is sent, and its nonce is used by the next one", async () => {
  const s = await setup();
  await assert.rejects(s.writer.sendTransfer(ASSET, auth, s.signature, async () => { throw new Error("disk full"); }));
  assert.equal(s.raw.length, 0);
  await s.writer.sendTransfer(ASSET, auth, s.signature);
  assert.equal(parseTransaction(s.raw[0]!).nonce, 7);
});

test("simulation: the token's refusal is an answer; a node that fails to answer throws", async () => {
  const data = encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ type: "string", name: "" }] }], errorName: "Error", args: ["Blacklistable: account is blacklisted"] });
  const refused = await setup(() => { throw error(3, "execution reverted: Blacklistable: account is blacklisted", data); });
  assert.deepEqual(await refused.reader.simulateTransfer(ASSET, auth, refused.signature), { ok: false, message: "Blacklistable: account is blacklisted" });
  const plain = await setup(() => { throw error(-32000, "execution reverted"); });
  assert.equal((await plain.reader.simulateTransfer(ASSET, auth, plain.signature)).ok, false);
  for (const e of [error(-32603, "upstream request timed out"), error(-32005, "rate limit exceeded"), new Error("fetch failed")]) {
    const down = await setup(() => { throw e; });
    await assert.rejects(down.reader.simulateTransfer(ASSET, auth, down.signature), String(e.message));
  }
});

test("a transaction another one replaced (same wallet, same nonce) has no receipt: the other one's says nothing about this payment", async () => {
  const chain: Chain = baseSepolia;
  // The other one moved the same amount between the same two
  const { client, transport } = replacedNode(chain, { transfer: { token: ASSET, from: auth.from, to: auth.to, value: auth.value } });
  const gas: Hex[] = [];
  const writer = viemChainWriter(client, createWalletClient({ account: serviceAccount(generatePrivateKey()), chain, transport }), (hash) => gas.push(hash));
  assert.equal(await writer.waitForReceipt(ASSET, REPLACED, 500), null);
  assert.equal((await writer.waitForReceipt(ASSET, MINED, 500))?.transfers.length, 1);
  assert.deepEqual(gas, [MINED]); // its cost isn't told either
});
