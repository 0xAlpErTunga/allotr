// viem adapters for the funding module (funding.ts): what an owner's wallet can pay, and whether an expected USDC transfer
// happened (for relay calls whose outcome wasn't known).

import { erc20Abi, getAddress, isHash, parseEventLogs, TransactionReceiptNotFoundError, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { eip3009Abi } from "@allotrxyz/shared";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import type { TransferCheck } from "./funding.ts";

type Client = PublicClient<Transport, Chain>;

/** min(USDC balance, allowance to the SpendController): the most a top-up can pull from this wallet right now. */
export function ownerFundsReader(client: Client, token: Address, spender: Address): (owner: Address) => Promise<bigint> {
  return async (owner) => {
    const [balance, allowance] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] }),
    ]);
    return balance < allowance ? balance : allowance;
  };
}

const transferEvent = erc20Abi.find((x) => x.type === "event" && x.name === "Transfer") as Extract<(typeof erc20Abi)[number], { type: "event"; name: "Transfer" }>;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Did this exact transfer (token, from → to, amount) happen?
 *   true  : the given transaction's receipt carries it; or the signed message's single-use nonce is used on-chain (`auth`: the
 *           SpendController's nonce for a top-up, USDC's authorization nonce for a refund or fee; the nonce belongs to that one
 *           signed amount, so nothing else can have used it).
 *   false : the nonce is unused and its validity (+ `marginSeconds`, so the last blocks are settled and visible) has passed.
 *   null  : not known yet.
 * Without `auth` (nothing is known about what was signed) only the amount can tell: once the window (+ margin) has passed, a
 * transfer of exactly that amount between the two addresses, in a block not older than the operation and not one of the
 * `exclude`d transactions, means yes; none means no. An older transfer of the same amount (the usual case: top-ups are
 * mostly the same size) is never taken for it.
 * A reverted or unrelated transaction alone never means "no": the same signature may have been sent in another transaction (a
 * refund is two transfers and the hash may belong to the other one). Read errors throw.
 */
export function transferConfirmer(
  client: Client, token: Address, controller: Address,
  o: { now?: () => number; marginSeconds?: number; logChunk?: bigint; skewSeconds?: number } = {},
): (t: TransferCheck) => Promise<boolean | null> {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const margin = o.marginSeconds ?? 120;
  const chunk = o.logChunk ?? 200n; // the public Base RPCs answer getLogs for at most 200 blocks
  const skew = o.skewSeconds ?? 5; // our clock vs block timestamps
  return async (t) => {
    if (t.txHash && isHash(t.txHash)) {
      const receipt = await client.getTransactionReceipt({ hash: t.txHash }).catch((e: unknown) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (receipt?.status === "success") {
        const logs = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter((l) => same(l.address, token)) });
        if (logs.some((l) => same(l.args.from, t.from) && same(l.args.to, t.to) && l.args.value === t.amount)) return true;
      }
    }
    const auth = t.auth;
    const end = (auth ? auth.validUntil : t.until) + margin;
    if (auth) {
      const used = () =>
        auth.via === "spend"
          ? client.readContract({ address: controller, abi: spendControllerAbi, functionName: "nonceUsed", args: [auth.signer, auth.nonce as Hex] })
          : client.readContract({ address: token, abi: eip3009Abi, functionName: "authorizationState", args: [auth.signer, auth.nonce as Hex] });
      if (await used()) return true;
      if (now() <= end || Number((await client.getBlock()).timestamp) <= end) return null; // it can still land (or just did)
      return used(); // read once more now that the chain itself is past the signature's validity
    }
    if (now() <= end) return null;
    // The blocks covering [since, until + margin], found by timestamp: estimated from the recent block time, then widened until
    // the edges really are outside the window (an estimate alone could miss the block the transfer is in).
    const latest = await client.getBlock();
    if (Number(latest.timestamp) <= end) return null; // the chain itself hasn't passed the window yet
    const earliest = t.since - skew;
    const back = latest.number > 1000n ? 1000n : latest.number;
    const older = back > 0n ? await client.getBlock({ blockNumber: latest.number - back }) : latest;
    const perBlock = back > 0n ? Math.max(0.05, Number(latest.timestamp - older.timestamp) / Number(back)) : 2;
    const blocksAgo = (time: number) => BigInt(Math.max(0, Math.ceil((Number(latest.timestamp) - time) / perBlock)));
    const clamp = (n: bigint) => (n < 0n ? 0n : n > latest.number ? latest.number : n);
    const stamps = new Map<bigint, number>();
    const stampOf = async (n: bigint) => stamps.get(n) ?? (stamps.set(n, Number((await client.getBlock({ blockNumber: n })).timestamp)), stamps.get(n)!);
    let from = clamp(latest.number - blocksAgo(earliest) - 30n);
    for (let i = 0; from > 0n && i < 50 && (await stampOf(from)) > earliest; i++) from = clamp(from - 500n);
    let to = clamp(latest.number - blocksAgo(end) + 30n);
    for (let i = 0; to < latest.number && i < 50 && (await stampOf(to)) < end; i++) to = clamp(to + 500n);
    const skip = new Set((t.exclude ?? []).map((h) => h.toLowerCase()));
    for (let lo = from; lo <= to; lo += chunk) {
      const hi = lo + chunk - 1n < to ? lo + chunk - 1n : to;
      const logs = await client.getLogs({ address: getAddress(token), event: transferEvent, args: { from: t.from, to: t.to }, fromBlock: lo, toBlock: hi, strict: true });
      for (const l of logs) {
        if (l.args.value !== t.amount || skip.has(l.transactionHash.toLowerCase())) continue;
        // The range starts a little early to be sure it covers the window; a transfer from before the operation isn't it
        if ((await stampOf(l.blockNumber)) >= earliest) return true;
      }
    }
    return false;
  };
}
