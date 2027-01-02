// The few things the signer reads from the chain itself, in as few requests as possible.

import { createPublicClient, http, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from "viem";
import { viemWallets } from "selflatch/parts";
import type { NetworkInfo } from "@allotrxyz/shared/networks";
import type { ChainFacts, GrantFacts, Span } from "./book.ts";

// Everything in one request waits for these reads, and the server hangs up after a few seconds: a node that doesn't answer gets little time,
// and for a moment nobody waits for it again.
const MAX_96 = 2n ** 96n - 1n;
const TIMEOUT_MS = 2_000, PAUSE_MS = 15_000, SEARCHES = 12;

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

const canceledEvent = parseAbiItem("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)");

/** `chunk`: blocks in one search. */
export function chainFacts(n: NetworkInfo, rpcUrls: string | undefined, chunk = 200): ChainFacts {
  const urls = [...new Set([...(rpcUrls ?? "").split(",").map((s) => s.trim()).filter(Boolean), n.publicRpc])];
  const nodes = urls.map((u) => ({ pub: createPublicClient({ chain: n.chain, transport: http(u, { timeout: TIMEOUT_MS, retryCount: 0 }) }), paused: { state: 0, logs: 0 } }));
  /** `what`: one that only doesn't search for logs isn't left out of the rest for it. */
  const read = async <T>(fn: (pub: PublicClient) => Promise<T>, what: "state" | "logs" = "state"): Promise<T> => {
    let why: unknown = new Error("the chain couldn't be read a moment ago");
    for (const node of nodes) {
      if (Date.now() < node.paused[what]) continue;
      try {
        return await fn(node.pub);
      } catch (e) {
        node.paused[what] = Date.now() + PAUSE_MS;
        why = e;
      }
    }
    throw why;
  };
  return {
    grants: async (all: number[]): Promise<(GrantFacts | null)[]> => (await Promise.all(Array.from({ length: Math.ceil(all.length / 200) }, (_, i) => all.slice(i * 200, (i + 1) * 200)).map((ids) => read(async (pub) => {
      const res = await pub.multicall({ allowFailure: true, batchSize: 0, contracts: ids.map((id) => ({ address: n.spendController!.address, abi: controllerAbi, functionName: "getGrant" as const, args: [BigInt(id)] as const })) });
      // viem asks in pieces. One that fails for another reason than the contract's "no" is the node's trouble, not ids that don't exist
      if (res.some((r) => r.status === "failure" && !/revert/i.test(String(r.error?.message)))) throw new Error("the chain couldn't be read");
      return res.map((r) => (r.status === "success" ? { owner: r.result.owner, agent: r.result.agent, token: r.result.token, parent: Number(r.result.parent), spent: Number(r.result.spent), expiry: Number(r.result.expiry), left: Number(r.result.totalLimit === 0n ? MAX_96 : r.result.totalLimit - r.result.spent), revoked: r.result.revoked } : null));
    })))).flat(),
    signedOver: (agents: Address[]) => read(async (pub) => (await viemWallets(pub as never, n.usdc.address).read(agents, await pub.getBlockNumber({ cacheTime: 0 }))).map((p) => p.code > 0)),
    balances: (wallets: Address[]) => read(async (pub) => (await viemWallets(pub as never, n.usdc.address).read(wallets, await pub.getBlockNumber({ cacheTime: 0 }))).map((p) => Number(p.token ?? 0n))),
    canceled: (a: { agent: Address; nonce: Hex }[], since: number, had: readonly Span[] = []) => read(async (pub) => {
      const head = await pub.getBlock(), top = Number(head.number), started = Date.now(), off = new Set<string>(), back = (seconds: number) => Math.ceil(seconds / n.blockSeconds);
      const first = Math.max(0, top - back(Number(head.timestamp) - since + 60)), again = Math.min(back(900), 3 * chunk);
      // The newest of what was searched before once more: a node's logs may be behind its newest block
      const done = had.map(([lo, hi], i): Span => [lo, i === had.length - 1 ? hi - again : hi]).filter(([lo, hi]) => lo <= hi);
      /** What is left to search, the oldest first. A few blocks less at the beginning make no difference: that is a minute before it was signed. */
      const left = (): Span[] => {
        const gaps: Span[] = [];
        let from = first;
        for (const [lo, hi] of done) {
          if (lo > from + (from === first ? back(30) : 0)) gaps.push([from, lo - 1]);
          from = Math.max(from, hi + 1);
        }
        return from <= top ? [...gaps, [from, top]] : gaps;
      };
      const search = async ([lo, hi]: Span): Promise<void> => {
        for (const l of await pub.getLogs({ address: n.usdc.address, event: canceledEvent, args: { authorizer: [...new Set(a.map((x) => x.agent))], nonce: a.map((x) => x.nonce) }, fromBlock: BigInt(lo), toBlock: BigInt(hi) })) off.add(l.args.nonce!.toLowerCase());
        done.push([lo, hi]);
        done.sort((x, y) => x[0] - y[0]);
        for (let i = 1; i < done.length; ) if (done[i]![0] <= done[i - 1]![1] + 1) done[i - 1]![1] = Math.max(done[i - 1]![1], done.splice(i, 1)[0]![1]); else i++;
      };
      // By turns what is newest, and from the beginning on: that is found soon after the one or the other, however slow the node is
      for (let i = 0; i < 2 || (i < SEARCHES && Date.now() - started < 2 * TIMEOUT_MS); i++) {
        const gaps = left(), [lo, hi] = (i % 2 ? gaps[0] : gaps.at(-1)) ?? [0, -1];
        if (lo > hi) break;
        await search(i % 2 ? [lo, Math.min(hi, lo + chunk - 1)] : [Math.max(lo, hi - chunk + 1), hi]);
      }
      return { off, done: done.length > 50 ? [done[0]!, ...done.slice(-49)] : done, all: !left().length };
    }, "logs"),
    used: (a: { agent: Address; nonce: Hex }[]) => read(async (pub) => {
      const clock = { address: n.chain.contracts!.multicall3!.address as Address, abi: clockAbi, functionName: "getCurrentBlockTimestamp", args: [] };
      const states = a.map((x) => ({ address: n.usdc.address, abi: usdcAbi, functionName: "authorizationState", args: [x.agent, x.nonce] }));
      // All in one call (batchSize 0): the clock and the answers are of the same block
      const [at, ...used] = (await pub.multicall({ allowFailure: false, batchSize: 0, contracts: [clock, ...states] as never })) as unknown as [bigint, ...boolean[]];
      return { at: Number(at), used };
    }),
  };
}
