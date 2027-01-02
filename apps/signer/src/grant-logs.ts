// What an agent's key can do to its users' wallets without the money ever passing through the agent's own. Two things, both signed by the agent:
//   fee     a top-up names a fee and who gets it, and the contract sends the fee there straight from the owner's wallet
//   pass    a grant can be passed on to another address, which then draws from the owner's wallet itself. Nothing of ours ever does that
// For the two that watch over the keys (the server's guard.ts, the signer's eye.ts) each is a transfer of that agent's: a fee may go to where
// this service's fees go and nowhere else, a grant nowhere at all.
//
// Only a top-up's fee counts. The one of a new grant is signed by the grant's owner: anybody could name any address there, for a grant to an
// agent of ours, and would lock Allotr with it. The two look the same except that a top-up says so first (ToppedUp), in the same transaction;
// nobody but the agent can bring that about, and a grant's own fee always comes before its first top-up.

import { decodeEventLog, encodeEventTopics, numberToHex, pad, type Address, type Hex } from "viem";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import { secondReceipt, type MoneyLogs, type Node, type Out } from "selflatch/parts";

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

const CREATED = encodeEventTopics({ abi: spendControllerAbi, eventName: "GrantCreated" })[0]!;

type Reader = Pick<Node, "request" | "getTransactionReceipt" | "getBlockNumber">;
/** Grants passed on by these agents, whoever they are. `parents`: the agents of these grants, as this node has them now; undefined for one it doesn't know. */
export function passLogs(pub: Reader, controller: Address, parents: (node: "first" | "second", ids: readonly bigint[]) => Promise<(Address | undefined)[]>, second?: Reader): Pick<MoneyLogs, "out" | "of" | "confirm"> {
  const whose = new Map<bigint, Address>(); // never changes
  const read = async (node: "first" | "second", logs: readonly Log[]): Promise<Out[]> => {
    const made = logs.filter((l) => !l.removed && l.topics[0] === CREATED && BigInt(l.topics[2]!) > 0n).map((l) => {
      const { args } = decodeEventLog({ abi: spendControllerAbi, eventName: "GrantCreated", topics: l.topics as [Hex, ...Hex[]], data: l.data });
      return { l, parent: args.parentId, to: args.agent };
    });
    if (!made.length) return [];
    // Anybody can make thousands of these below grants of their own. What was asked once isn't asked again, also if the rest fails now
    const ids = [...new Set(made.map((m) => m.parent))].filter((id) => node === "second" || !whose.has(id)), by = node === "second" ? new Map<bigint, Address | undefined>() : whose as Map<bigint, Address | undefined>;
    if (whose.size > 50_000) whose.clear();
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100), agents = await parents(node, part);
      for (const [j, id] of part.entries()) if (agents[j]) by.set(id, agents[j]);
    }
    return made.flatMap(({ l, parent, to }): Out[] => {
      const from = by.get(parent);
      if (!from) throw new Error(`whose grant #${parent} is couldn't be read`);
      return [{ tx: l.transactionHash, block: BigInt(l.blockNumber), from, kind: "transfer", to, value: 1n }]; // how much it may take doesn't matter
    });
  };
  const receipt = (tx: Hex, r: Awaited<ReturnType<Node["getTransactionReceipt"]>>) => r.logs.filter((l) => l.address.toLowerCase() === controller.toLowerCase()).map((l) => ({ ...l, transactionHash: tx, blockNumber: numberToHex(r.blockNumber) }));
  return {
    out: async (_wallets, from, to) => read("first", (await pub.request({ method: "eth_getLogs", params: [{ address: controller, topics: [CREATED], fromBlock: numberToHex(from), toBlock: numberToHex(to) }] } as never)) as Log[]),
    of: async (tx) => read("first", receipt(tx, await pub.getTransactionReceipt({ hash: tx }))),
    async confirm(tx, block) {
      const r = await secondReceipt(second, tx, block);
      return r === undefined || r === "missing" ? r : read("second", receipt(tx, r));
    },
  };
}
