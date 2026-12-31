// A fake node for one case: a wallet's transaction was replaced by another one with the same nonce, and that one is mined. The node still
// knows the first. viem's default is to answer for the first with the receipt of the second.

import { createPublicClient, custom, encodeAbiParameters, keccak256, numberToHex, RpcRequestError, toHex, type Address, type Chain, type Hex } from "viem";

export const REPLACED: Hex = numberToHex(1, { size: 32 });
export const MINED: Hex = numberToHex(2, { size: 32 });
const BLOCK = numberToHex(9, { size: 32 });
const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;

/** `transfer`: what the mined one moved. `logs`: other events of it. A transaction sent through this node takes the replaced one's place. */
export function replacedNode(chain: Chain, o: { transfer?: { token: Address; from: Address; to: Address; value: bigint }; logs?: { address: Address; topics: Hex[]; data: Hex }[] } = {}) {
  const from = "0x100a82447bbe4a3b5f6e41937512f97d82a611bd";
  let first = REPLACED;
  const tx = (hash: Hex) => {
    const mined = hash === MINED;
    return { hash, from, to: from, nonce: "0x7", value: "0x0", input: hash, type: "0x2", gas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", chainId: numberToHex(chain.id), v: "0x0", r: "0x1", s: "0x1", blockNumber: mined ? "0x64" : null, blockHash: mined ? BLOCK : null, transactionIndex: mined ? "0x0" : null };
  };
  const events = [
    ...(o.transfer ? [{ address: o.transfer.token, topics: [keccak256(toHex("Transfer(address,address,uint256)")), word(o.transfer.from), word(o.transfer.to)], data: encodeAbiParameters([{ type: "uint256" }], [o.transfer.value]) }] : []),
    ...(o.logs ?? []),
  ].map((l, i) => ({ ...l, blockNumber: "0x64", blockHash: BLOCK, transactionHash: MINED, transactionIndex: "0x0", logIndex: numberToHex(i), removed: false }));
  const receipt = { transactionHash: MINED, from, to: from, status: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", cumulativeGasUsed: "0x1", logs: events, logsBloom: "0x", blockNumber: "0x64", blockHash: BLOCK, transactionIndex: "0x0", type: "0x2", contractAddress: null };
  const request = async ({ method, params }: { method: string; params?: any }) => {
    if (method === "eth_chainId") return numberToHex(chain.id);
    if (method === "eth_blockNumber") return "0x64";
    if (method === "eth_getTransactionCount") return "0x7";
    if (method === "eth_maxPriorityFeePerGas") return "0x1";
    if (method === "eth_estimateGas") return "0x5208";
    if (method === "eth_sendRawTransaction") return (first = keccak256(params[0]));
    if (method === "eth_getTransactionByHash") return params[0] === MINED || params[0] === first ? tx(params[0]) : null;
    if (method === "eth_getTransactionReceipt") return params[0] === MINED ? receipt : null;
    if (method === "eth_getBlockByNumber") return { number: "0x64", hash: BLOCK, baseFeePerGas: "0x1", timestamp: "0x1", transactions: params[1] ? [tx(MINED)] : [MINED], gasLimit: "0x1", gasUsed: "0x0", size: "0x1", difficulty: "0x0" };
    throw new RpcRequestError({ body: {}, error: { code: -32601, message: `no ${method}` }, url: "http://node" });
  };
  const transport = custom({ request: request as never }, { retryCount: 0 });
  const client = createPublicClient({ chain, transport, pollingInterval: 20 });
  const { waitForTransactionReceipt } = client;
  client.waitForTransactionReceipt = (a) => waitForTransactionReceipt({ ...a, timeout: Math.min(a.timeout ?? 500, 500) }); // tests don't wait a minute
  return { transport, client };
}
