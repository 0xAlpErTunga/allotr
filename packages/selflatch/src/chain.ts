// The look at the chain: what left the wallets whose keys only you have, and which of it can't have been you.

import { decodeEventLog, encodeEventTopics, getAddress, numberToHex, pad, parseAbi, type Address, type Hex } from "viem";
import type { Known } from "./ledger.ts";

const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)", "event Approval(address indexed owner, address indexed spender, uint256 value)"]);
export const TOPICS = (["Transfer", "AuthorizationUsed", "Approval"] as const).map((eventName) => encodeEventTopics({ abi, eventName })[0]!);
const PER_CALL = 500; // addresses in one search

export type Out = { tx: Hex; block: bigint; from: Address } & ({ kind: "transfer"; to: Address; value: bigint } | { kind: "auth"; nonce: Hex } | { kind: "approve"; to: Address; value: bigint });

export type MoneyLogs = {
  latest(): Promise<bigint>;
  /** When this block was made, unix seconds. */
  time(block: bigint): Promise<number>;
  /** What these wallets sent, the signed authorizations of theirs that were used, and what they let others take. Both ends of the range
      included. `signedOnly`: without the transfers, which anyone can fake with an amount of nothing; the rest mostly needs the wallet's key. */
  out(wallets: readonly Address[], from: bigint, to: bigint, signedOnly?: boolean): Promise<Out[]>;
  /** The same for one transaction, whoever's wallets are in it. Fails while the node doesn't have it. */
  of(tx: Hex): Promise<Out[]>;
  /** The same as another node has it: the decision is made once more with what it says. undefined = it can't be asked, "missing" = it is past
      that block and doesn't know the transaction. */
  confirm(tx: Hex, block: bigint): Promise<Out[] | undefined | "missing">;
};

/** The node didn't give an answer because there is too much in it: a smaller part of the chain may do. */
export const tooMuch = (e: unknown): boolean => {
  const said = `${(e as Error)?.message ?? e} ${(e as { details?: string })?.details ?? ""}`;
  if (/rate.?limit|too many requests|\b429\b/i.test(said)) return false; // that is about us asking, not about the answer
  return /limit|exceed|too (?:many|large|big|wide)|range|response size|more than \d+|timed? ?out|took too long/i.test(said);
};

export type RawLog = { topics: [Hex, ...Hex[]]; data: Hex; transactionHash: Hex; blockNumber: Hex; removed?: boolean };

export const readLog = (l: RawLog): Out => {
  const e = decodeEventLog({ abi, topics: l.topics, data: l.data });
  const at = { tx: l.transactionHash, block: BigInt(l.blockNumber) };
  if (e.eventName === "Approval") return { ...at, kind: "approve", from: e.args.owner, to: e.args.spender, value: e.args.value };
  return e.eventName === "Transfer" ? { ...at, kind: "transfer", from: e.args.from, to: e.args.to, value: e.args.value } : { ...at, kind: "auth", from: e.args.authorizer, nonce: e.args.nonce };
};

/** What is asked of a node: a viem PublicClient of any chain does. */
export type Node = {
  chain?: { id: number; blockTime?: number | undefined } | undefined;
  getChainId(): Promise<number>;
  getBlockNumber(o: { cacheTime: number }): Promise<bigint>;
  getBlock(o: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getTransactionReceipt(o: { hash: Hex }): Promise<{ status: string; blockNumber: bigint; logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[] }>;
  request(o: never): Promise<unknown>;
};

type Receipt = Awaited<ReturnType<Node["getTransactionReceipt"]>>;
/** A transaction as a second node has it, for MoneyLogs.confirm. One that failed there moved nothing. */
export async function secondReceipt(second: Pick<Node, "getTransactionReceipt" | "getBlockNumber"> | undefined, tx: Hex, block: bigint): Promise<Receipt | undefined | "missing"> {
  if (!second) return undefined;
  try {
    const r = await second.getTransactionReceipt({ hash: tx });
    return r.status === "success" ? r : { ...r, logs: [] };
  } catch (e) {
    if ((e as Error).name !== "TransactionReceiptNotFoundError") return undefined;
    // It may only be behind. A node that is well past the block and still doesn't have it is another matter
    const at = await second.getBlockNumber({ cacheTime: 0 }).catch(() => 0n);
    return at > block + 20n ? "missing" : undefined;
  }
}

/** One token on one chain, over viem. `second`: a node of another provider; without one, the first is believed alone. */
export function viemMoneyLogs(pub: Omit<Node, "chain" | "getChainId">, token: Address, second?: Pick<Node, "getTransactionReceipt" | "getBlockNumber">): MoneyLogs {
  const moves = (tx: Hex, r: Receipt): Out[] => r.logs.filter((l) => l.address.toLowerCase() === token.toLowerCase() && TOPICS.includes(l.topics[0] as Hex))
    .map((l) => readLog({ topics: l.topics as unknown as RawLog["topics"], data: l.data, transactionHash: tx, blockNumber: numberToHex(r.blockNumber) }));
  return {
    latest: () => pub.getBlockNumber({ cacheTime: 0 }),
    time: async (blockNumber) => Number((await pub.getBlock({ blockNumber })).timestamp),
    async out(wallets, from, to, signedOnly = false) {
      const found: Out[] = [];
      for (let i = 0; i < wallets.length; i += PER_CALL) {
        const who = wallets.slice(i, i + PER_CALL).map((a) => pad(a.toLowerCase() as Hex));
        const logs = (await pub.request({ method: "eth_getLogs", params: [{ address: token, topics: [signedOnly ? TOPICS.slice(1) : TOPICS, who], fromBlock: numberToHex(from), toBlock: numberToHex(to) }] } as never)) as RawLog[];
        for (const l of logs) if (!l.removed) found.push(readLog(l));
      }
      return found;
    },
    of: async (tx) => moves(tx, await pub.getTransactionReceipt({ hash: tx })),
    async confirm(tx, block) {
      const r = await secondReceipt(second, tx, block);
      return r === undefined || r === "missing" ? r : moves(tx, r);
    },
  };
}

export type Odd = { tx: Hex; block: bigint; from: Address; to?: Address; value: bigint; why: string };

export type Rules = {
  /** Did we write down that this wallet signed an authorization with this nonce, and for whom and how much? (Ledger) */
  knows: (from: Address, nonce: Hex) => Known | boolean;
  /** Did we write down that this wallet signed this transaction? */
  sent?: (from: Address, tx: Hex) => boolean;
  /** Places this wallet's money may go to without anything written down. */
  mayGo?: (from: Address, to: Address) => boolean;
  /** These wallets let others take their token (a swap does): that alone is no theft. */
  approvals?: boolean;
};

/**
 * What can't have been ours. A wallet's token only moves with something its key signed: an authorization (EIP-3009), one transfer each, or a
 * transaction. So a used authorization nobody wrote down, or a transfer more than there are known ones in a transaction that isn't ours, is
 * somebody else's. So is letting somebody take the token, unless we do that ourselves.
 * A transfer of nothing proves nothing: anyone can make the token report one from any wallet. Neither does an approval of nothing: many
 * tokens (OpenZeppelin's before version 5) report one when anybody moves nothing out of a wallet.
 */
export function strangers(found: readonly Out[], { knows, sent = () => false, mayGo = () => false, approvals = false }: Rules): Odd[] {
  const by = new Map<string, Out[]>();
  for (const o of found) {
    const k = `${o.tx} ${o.from.toLowerCase()}`;
    by.set(k, [...(by.get(k) ?? []), o]);
  }
  const odd: Odd[] = [];
  for (const group of by.values()) {
    const { tx, block } = group[0]!, from = getAddress(group[0]!.from);
    if (sent(from, tx)) continue; // whatever happened in it, this wallet's own key asked for it here
    const left = group.filter((o) => o.kind === "transfer") as Extract<Out, { kind: "transfer" }>[], any = left.length > 0;
    const auths = group.filter((o) => o.kind === "auth") as Extract<Out, { kind: "auth" }>[];
    const given = approvals ? undefined : group.find((o) => o.kind === "approve" && o.value > 0n) as Extract<Out, { kind: "approve" }> | undefined;
    // Each signature covers the one transfer it was made for
    let unknown = 0, other = 0, covered = 0;
    for (const { nonce } of auths) {
      const known = knows(from, nonce);
      if (known === false) unknown++;
      else if (known === true) covered++;
      else {
        const i = left.findIndex((m) => (m.value === known.value || !!known.or?.includes(m.value)) && m.to.toLowerCase() === known.to.toLowerCase());
        if (i >= 0) left.splice(i, 1);
        else if (any) other++; // a search without the transfers, or the first of several announcements, doesn't tell
      }
    }
    const moves = left.filter((m) => m.value > 0n && !mayGo(from, m.to));
    const value = moves.reduce((s, m) => s + m.value, 0n), to = moves[0]?.to ?? given?.to;
    const say = (why: string) => odd.push({ tx, block, from, value, why, ...(to ? { to } : {}) });
    if (unknown) say("an authorization this service never signed was used");
    else if (other) say("the number of an authorization this service signed for something else was used");
    else if (moves.length > covered) say("the token left the wallet without a signature of ours");
    else if (given) say("the wallet let somebody else take its token, which this service never signs");
  }
  return odd;
}
