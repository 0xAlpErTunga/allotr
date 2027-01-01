// What an agent's key can do to its users' wallets without the money ever passing through the agent's own: a top-up names a fee and who gets it,
// both signed by the agent, and the contract sends the fee there straight from the owner's wallet. For the security engine (guard.ts) such a
// fee is a transfer of that agent's, and it may go to where this service's fees go and nowhere else.
//
// Only a top-up's fee counts. The one of a new grant is signed by the grant's owner: anybody could name any address there, for a grant to an
// agent of ours, and would lock Allotr with it. The two look the same except that a top-up says so first (ToppedUp), in the same transaction;
// nobody but the agent can bring that about, and a grant's own fee always comes before its first top-up.

import { decodeEventLog, encodeEventTopics, numberToHex, pad, type Address, type Hex } from "viem";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import { secondReceipt, type MoneyLogs, type Node, type Out } from "selflatch";

const topic = (eventName: "ToppedUp" | "FeePaid") => encodeEventTopics({ abi: spendControllerAbi, eventName })[0]!;
export const TOPPED_UP = topic("ToppedUp"), FEE_PAID = topic("FeePaid");
const PER_CALL = 500; // agents, or grants, in one search

type Log = { address?: string; topics: readonly Hex[]; data: Hex; transactionHash: Hex; blockNumber: Hex; logIndex?: Hex; removed?: boolean };

/** The fees of top-ups among these events, which have to be in the order they happened. */
export function feesOf(logs: readonly Log[]): Out[] {
  const by = new Map<string, Address>(), out: Out[] = [];
  for (const l of logs) {
    if (l.removed || (l.topics[0] !== TOPPED_UP && l.topics[0] !== FEE_PAID)) continue;
    const e = decodeEventLog({ abi: spendControllerAbi, topics: l.topics as [Hex, ...Hex[]], data: l.data });
    if (e.eventName === "ToppedUp") by.set(`${l.transactionHash}:${e.args.grantId}`, e.args.agent);
    else if (e.eventName === "FeePaid") {
      const from = by.get(`${l.transactionHash}:${e.args.grantId}`);
      if (from) out.push({ tx: l.transactionHash, block: BigInt(l.blockNumber), from, kind: "transfer", to: e.args.recipient, value: e.args.fee });
    }
  }
  return out;
}

export function feeLogs(pub: Pick<Node, "request" | "getTransactionReceipt">, controller: Address, second?: Pick<Node, "getTransactionReceipt" | "getBlockNumber">): Pick<MoneyLogs, "out" | "of" | "confirm"> {
  const inOrder = (a: Log, b: Log) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex ?? 0) - BigInt(b.logIndex ?? 0));
  const receipt = (tx: Hex, r: Awaited<ReturnType<Node["getTransactionReceipt"]>>) =>
    feesOf(r.logs.filter((l) => l.address.toLowerCase() === controller.toLowerCase()).map((l) => ({ ...l, transactionHash: tx, blockNumber: numberToHex(r.blockNumber) })));
  return {
    // By agent first: only its key makes a top-up, so nobody else can fill this search with anything
    async out(wallets, from, to) {
      const search = async (first: Hex, rest: (readonly Hex[] | null)[]) => (await pub.request({
        method: "eth_getLogs", params: [{ address: controller, topics: [first, ...rest], fromBlock: numberToHex(from), toBlock: numberToHex(to) }],
      } as never)) as Log[];
      const all: Log[] = [];
      for (let i = 0; i < wallets.length; i += PER_CALL) all.push(...(await search(TOPPED_UP, [null, wallets.slice(i, i + PER_CALL).map((a) => pad(a.toLowerCase() as Hex))])));
      const grants = [...new Set(all.map((l) => l.topics[1]!))];
      for (let i = 0; i < grants.length; i += PER_CALL) all.push(...(await search(FEE_PAID, [grants.slice(i, i + PER_CALL)])));
      return feesOf(all.sort(inOrder));
    },
    of: async (tx) => receipt(tx, await pub.getTransactionReceipt({ hash: tx })),
    async confirm(tx, block) {
      const r = await secondReceipt(second, tx, block);
      return r === undefined || r === "missing" ? r : receipt(tx, r);
    },
  };
}
