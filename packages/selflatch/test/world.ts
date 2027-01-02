// A fake chain that two nodes know, with a real database and a real latch file, for the tests beside this file.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, hexToBigInt, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSelflatch, type SelflatchOptions, type Told } from "../src/index.ts";
import { openStore } from "../src/sqlite.ts";

export const T0 = 1_800_000_000, USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
export const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex, addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
export const agent = privateKeyToAccount(generatePrivateKey()), THIEF = addr(0xbad), SHOP = addr(0x500);

/** A chain of two-second blocks that two nodes know. */
export function world(o: { dir?: string; over?: Partial<SelflatchOptions>; second?: boolean; clock?: { t: number } } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "selflatch-")), clock = o.clock ?? { t: T0 }, told: (Told & { missed?: number })[] = [], logs: string[] = [];
  const chain = { logs: [] as { address: Address; topics: Hex[]; data: Hex; transactionHash: Hex; blockNumber: Hex }[], down: false, secondKnows: true, code: "0x", number: 0, native: 0n, token: 1_000_000_000n, hides: false, secondToken: undefined as bigint | undefined, secondSearches: true, most: Infinity, newest: undefined as bigint | undefined, numberSays: undefined as Hex | undefined, loud: 0, id: 8453, secondId: 8453 };
  const head = () => BigInt(Math.floor((clock.t - T0) / 2) + 10_000);
  const receipt = (tx: Hex) => {
    const mine = chain.logs.filter((l) => l.transactionHash === tx);
    if (!mine.length) throw Object.assign(new Error("no receipt"), { name: "TransactionReceiptNotFoundError" });
    return { status: "success", blockNumber: BigInt(mine[0]!.blockNumber), logs: mine };
  };
  const client = {
    chain: { id: 8453, blockTime: 2_000 }, getChainId: async () => chain.id,
    getBlockNumber: async () => { if (chain.down) throw new Error("fetch failed"); return chain.newest ?? head(); },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => { if (blockNumber > head()) throw new Error("block not found"); return { timestamp: BigInt(T0) + (blockNumber - 10_000n) * 2n }; },
    getTransactionReceipt: async ({ hash: tx }: { hash: Hex }) => receipt(tx),
    request: async (r: Req) => answer(r, chain.hides),
  };
  type Req = { method: string; params: [{ topics: [Hex[], Hex[]]; fromBlock: Hex; toBlock: Hex; data: Hex }, Hex] };
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const answer = ({ method, params: [q] }: Req, hides: boolean, token = chain.token) => {
    if (method === "eth_call") return `0x${[0, 1, 2].map((i) => word([BigInt((chain.code.length - 2) / 2), chain.native, token][i]!)).join("").repeat((q.data.length - 2) / 64 - 103 / 32 - 1)}`;
    if (method === "eth_getCode") return chain.code;
    if (method === "eth_getTransactionCount") return chain.numberSays ?? `0x${chain.number.toString(16)}`;
    assert.equal(method, "eth_getLogs");
    const all = hides ? [] : chain.logs.filter((l) => q.topics[0].includes(l.topics[0]!) && q.topics[1].includes(l.topics[1]!) && hexToBigInt(l.blockNumber) >= hexToBigInt(q.fromBlock) && hexToBigInt(l.blockNumber) <= hexToBigInt(q.toBlock));
    if (all.length > chain.most) throw new Error(`query returned more than ${chain.most} results`);
    return all;
  };
  const second = { getChainId: async () => chain.secondId, getBlockNumber: async () => head(), request: async (r: Req) => { if (r.method === "eth_getLogs" && !chain.secondSearches) throw new Error("request limit reached"); return answer(r, false, chain.secondToken); }, getTransactionReceipt: async ({ hash: tx }: { hash: Hex }) => { if (!chain.secondKnows) throw Object.assign(new Error("x"), { name: "TransactionReceiptNotFoundError" }); return receipt(tx); } };
  const put = (event: "Transfer" | "AuthorizationUsed", args: object, tx: Hex, data: Hex = "0x") => chain.logs.push({ address: USDC, topics: encodeEventTopics({ abi, eventName: event, args } as never) as Hex[], data, transactionHash: tx, blockNumber: `0x${head().toString(16)}` });
  const leave = (tx: Hex, to: Address, value = 5_000_000n, nonce?: Hex, from: Address = agent.address) => {
    if (nonce) put("AuthorizationUsed", { authorizer: agent.address, nonce }, tx);
    if (from === agent.address) chain.token -= value;
    put("Transfer", { from, to }, tx, encodeAbiParameters([{ type: "uint256" }], [value]));
  };
  time = clock;
  const file = join(dir, "latch.json"), store = openStore(join(dir, "selflatch.db"), { now: () => clock.t });
  const make = () => createSelflatch({
    client: client as never, ...(o.second === false ? {} : { second: second as never }), token: { address: USDC }, wallets: async () => [{ address: agent.address, name: "agent 1" }],
    file, ledger: store.ledger, state: store.state, now: () => clock.t, log: (l) => logs.push(l), tell: (t) => void told.push(t), ...o.over,
  });
  const pass = async (s: ReturnType<typeof make>, minutes: number) => { for (let i = 0; i < minutes; i += 2) ((clock.t += 120), await s.round()); };
  return { client, second, dir, file, clock, told, logs, chain, leave, make, pass, store, kinds: () => told.map((t) => t.kind) };
}
let time = { t: 0 }; // of the newest world
export const pay = (nonce: Hex) => ({
  domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC }, primaryType: "TransferWithAuthorization",
  types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
  message: { from: agent.address, to: SHOP, value: 5_000_000n, validAfter: 0n, validBefore: BigInt(time.t + 600), nonce },
}) as const;
export const plain = { chainId: 8453, type: "eip1559", to: USDC, data: `0xa9059cbb${SHOP.slice(2).padStart(64, "0")}${5_000_000n.toString(16).padStart(64, "0")}`, nonce: 1, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } as const;
