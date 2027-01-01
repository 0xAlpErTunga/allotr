// The few things the signer reads from the chain itself, in as few requests as possible.

import { createPublicClient, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { NetworkInfo } from "@allotrxyz/shared/networks";
import type { ChainFacts, GrantFacts } from "./book.ts";

// Everything in one request waits for these reads, and the server hangs up after a few seconds: a node that doesn't answer gets little time,
// and for a moment nobody waits for it again.
const TIMEOUT_MS = 2_000, PAUSE_MS = 15_000;

const clockAbi = parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)"]);
const usdcAbi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
const controllerAbi = [{
  type: "function", name: "getGrant", stateMutability: "view", inputs: [{ name: "grantId", type: "uint256" }],
  outputs: [{ name: "", type: "tuple", components: [
    { name: "owner", type: "address" }, { name: "expiry", type: "uint40" }, { name: "period", type: "uint32" }, { name: "depth", type: "uint8" }, { name: "canDelegate", type: "bool" },
    { name: "agent", type: "address" }, { name: "periodLimit", type: "uint96" }, { name: "token", type: "address" }, { name: "totalLimit", type: "uint96" }, { name: "parent", type: "uint256" },
    { name: "spent", type: "uint96" }, { name: "spentInPeriod", type: "uint96" }, { name: "periodStart", type: "uint40" }, { name: "revoked", type: "bool" },
  ] }],
}] as const;

export function chainFacts(n: NetworkInfo, rpcUrls: string | undefined): ChainFacts {
  const urls = [...new Set([...(rpcUrls ?? "").split(",").map((s) => s.trim()).filter(Boolean), n.publicRpc])];
  const nodes = urls.map((u) => ({ pub: createPublicClient({ chain: n.chain, transport: http(u, { timeout: TIMEOUT_MS, retryCount: 0 }) }), pausedUntil: 0 }));
  const read = async <T>(fn: (pub: PublicClient) => Promise<T>): Promise<T> => {
    let why: unknown = new Error("the chain couldn't be read a moment ago");
    for (const node of nodes) {
      if (Date.now() < node.pausedUntil) continue;
      try {
        return await fn(node.pub);
      } catch (e) {
        node.pausedUntil = Date.now() + PAUSE_MS;
        why = e;
      }
    }
    throw why;
  };
  return {
    grants: (ids: number[]): Promise<(GrantFacts | null)[]> => read(async (pub) => {
      const res = await pub.multicall({ allowFailure: true, contracts: ids.map((id) => ({ address: n.spendController!.address, abi: controllerAbi, functionName: "getGrant" as const, args: [BigInt(id)] as const })) });
      // viem asks in pieces. One that fails for another reason than the contract's "no" is the node's trouble, not ids that don't exist
      if (res.some((r) => r.status === "failure" && !/revert/i.test(String(r.error?.message)))) throw new Error("the chain couldn't be read");
      return res.map((r) => (r.status === "success" ? { owner: r.result.owner, agent: r.result.agent, token: r.result.token, parent: Number(r.result.parent), spent: Number(r.result.spent) } : null));
    }),
    used: (a: { agent: Address; nonce: Hex }[]) => read(async (pub) => {
      const clock = { address: n.chain.contracts!.multicall3!.address as Address, abi: clockAbi, functionName: "getCurrentBlockTimestamp", args: [] };
      const states = a.map((x) => ({ address: n.usdc.address, abi: usdcAbi, functionName: "authorizationState", args: [x.agent, x.nonce] }));
      // All in one call (batchSize 0): the clock and the answers are of the same block
      const [at, ...used] = (await pub.multicall({ allowFailure: false, batchSize: 0, contracts: [clock, ...states] as never })) as unknown as [bigint, ...boolean[]];
      return { at: Number(at), used };
    }),
  };
}
