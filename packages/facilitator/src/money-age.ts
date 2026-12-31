// Did this account hold money earlier, not only now?
//
// The account's balance is read at one random moment of the last hour. An honest buyer's money usually lay there already. Where it didn't,
// because a wallet fills its agents' accounts right before they buy, the same is asked of the account the money came from. This only
// decides who goes first where payments fail (tills.ts), never whether a payment is valid.

import { randomInt } from "node:crypto";
import { getAbiItem, zeroAddress, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { eip3009Abi } from "@allotrxyz/shared";

const transferEvent = getAbiItem({ abi: eip3009Abi, name: "Transfer" });
const NEWEST_MS = 5 * 60_000;
const OLDEST_MS = 60 * 60_000;
const LEAST = 1_000_000n; // 1 USDC, or the payment if that is more
const SAMPLE = 2_000n; // blocks to read the chain's pace from
const PACE_HOLDS_MS = 60_000;
const SEARCH = 9_500n; // blocks per log search: an hour is 18,000 blocks at 0.2 s, and many providers stop at 10,000

/** null: the node couldn't tell (many keep only the last blocks' balances). An address: the buyer didn't, but the account that sent it its money did. */
export function moneyAge(client: PublicClient<Transport, Chain>, o: { least?: bigint; now?: () => number; random?: (n: number) => number } = {}) {
  const { least = LEAST, now = Date.now, random = (n: number) => randomInt(0, n) } = o;
  let pace: { at: number; value: Promise<{ head: bigint; ms: number }> } | undefined;
  const read = async () => {
    const head = await client.getBlock();
    const n = head.number < SAMPLE ? head.number : SAMPLE;
    const earlier = await client.getBlock({ blockNumber: head.number - n });
    return { head: head.number, ms: Math.max(50, (Number(head.timestamp - earlier.timestamp) * 1000) / Math.max(1, Number(n))) };
  };
  /** Who sent this account the most since that block; small sums from others don't change it. */
  const sender = async (payer: Address, asset: Address, since: bigint, head: bigint): Promise<Address | undefined> => {
    const first = since > 0n ? since : 0n;
    const parts: Promise<{ args: { from?: Address; value?: bigint } }[]>[] = [];
    for (let from = first; from <= head; from += SEARCH) {
      const to = from + SEARCH > head ? ("latest" as const) : from + SEARCH - 1n;
      parts.push(client.getLogs({ address: asset, event: transferEvent, args: { to: payer }, fromBlock: from, toBlock: to }));
    }
    const logs = (await Promise.all(parts)).flat();
    const sums = new Map<Address, bigint>();
    for (const { args } of logs) if (args.from && args.from !== zeroAddress && args.from !== payer) sums.set(args.from, (sums.get(args.from) ?? 0n) + (args.value ?? 0n));
    return [...sums].reduce<[Address, bigint] | undefined>((a, b) => (a && a[1] >= b[1] ? a : b), undefined)?.[0];
  };
  return async (payer: Address, asset: Address, amount: bigint): Promise<boolean | null | Address> => {
    try {
      if (!pace || now() - pace.at > PACE_HOLDS_MS) pace = { at: now(), value: read() };
      const { at, value } = pace;
      const { head, ms } = await value;
      const blocks = (time: number) => BigInt(Math.max(0, Math.round((time - (now() - at)) / ms)));
      const held = async (account: Address) => {
        const blockNumber = head - blocks(NEWEST_MS + random(OLDEST_MS - NEWEST_MS));
        if (blockNumber < 0n) return null;
        return (await client.readContract({ address: asset, abi: eip3009Abi, functionName: "balanceOf", args: [account], blockNumber })) >= (amount > least ? amount : least);
      };
      const had = await held(payer);
      if (had !== false) return had;
      const from = await sender(payer, asset, head - blocks(OLDEST_MS), head).catch(() => undefined); // many nodes only search a few blocks: then it stays a no
      return from && (await held(from).catch(() => false)) ? from : false;
    } catch {
      pace = undefined;
      return null;
    }
  };
}
