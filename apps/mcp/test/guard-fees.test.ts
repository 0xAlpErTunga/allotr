// What an agent's key takes from its users' wallets as the fee of a top-up (guard-fees.ts): read from the contract's events.

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, pad, type Address, type Hex } from "viem";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import { grantCheck } from "../src/guard-setup.ts";
import { FEE_PAID, feeLogs, TOPPED_UP } from "../src/guard-fees.ts";

const CONTROLLER = "0x00000000000000000000000000000000000000cc" as Address, AGENT = pad("0xa1", { size: 20 }), OWN = pad("0xfee", { size: 20 }), THIEF = pad("0xbad", { size: 20 });
const hash = (n: number) => pad(`0x${n.toString(16)}`) as Hex;
const event = (eventName: "ToppedUp" | "FeePaid", grantId: bigint, who: Address, value: bigint, tx: Hex, logIndex: number) => ({
  address: CONTROLLER, data: encodeAbiParameters([{ type: "uint256" }], [value]), transactionHash: tx, blockNumber: "0x64" as Hex, logIndex: `0x${logIndex.toString(16)}` as Hex,
  topics: encodeEventTopics({ abi: spendControllerAbi, eventName, args: eventName === "ToppedUp" ? { grantId, agent: who } : { grantId, recipient: who } } as never) as Hex[],
});
const logs = [
  event("FeePaid", 7n, THIEF, 10_000n, hash(1), 1), // a new grant's fee: its owner signed it, and may pay whomever they like
  event("ToppedUp", 7n, AGENT, 1n, hash(1), 2), // … even with the first top-up in the same transaction
  event("FeePaid", 7n, OWN, 20n, hash(1), 3),
  event("ToppedUp", 7n, AGENT, 1n, hash(2), 4),
  event("FeePaid", 7n, THIEF, 4_999_999n, hash(2), 5),
  event("FeePaid", 7n, THIEF, 5n, hash(3), 9), // another transaction
];
const matches = (l: (typeof logs)[number], [first, second, third]: (Hex | Hex[] | null)[]) => l.topics[0] === first && (!second || second.includes(l.topics[1]!)) && (!third || third.includes(l.topics[2]!));
const reading = (o: { second?: typeof logs } = {}) => {
  const asked: { topics: (Hex | Hex[] | null)[] }[] = [];
  const receipt = (all: typeof logs) => async ({ hash: tx }: { hash: Hex }) => ({ status: "success", blockNumber: 100n, logs: [...all.filter((l) => l.transactionHash === tx), { ...all[4]!, address: THIEF }] });
  const pub = { request: async ({ params: [f] }: { params: [{ topics: (Hex | Hex[] | null)[] }] }) => (asked.push(f), logs.filter((l) => matches(l, f.topics)).reverse()), getTransactionReceipt: receipt(logs) };
  return { asked, read: feeLogs(pub as never, CONTROLLER, { getTransactionReceipt: receipt(o.second ?? logs), getBlockNumber: async () => 200n } as never) };
};

test("only a top-up's fee counts, as money the agent moved; a new grant's own fee, which its owner signs, doesn't", async () => {
  const { read, asked } = reading(), found = await read.out([AGENT, OWN], 90n, 110n);
  assert.deepEqual(found.map((f) => [f.tx, f.kind, f.from.toLowerCase(), f.kind === "transfer" && f.to.toLowerCase(), f.kind === "transfer" && f.value]), [
    [hash(1), "transfer", AGENT, OWN, 20n], [hash(2), "transfer", AGENT, THIEF, 4_999_999n],
  ]);
  // Asked by agent, then by the grants found: nobody else's events can fill the answer
  assert.deepEqual(asked.map((q) => q.topics), [[TOPPED_UP, null, [pad(AGENT), pad(OWN)]], [FEE_PAID, [hash(7)]]]);
});

test("without top-ups of these agents there is one request and nothing to look at", async () => {
  const { read, asked } = reading();
  assert.deepEqual([await read.out([THIEF], 90n, 110n), asked.length], [[], 1]);
});

test("the receipt says the same, and so does the second node; what another contract reports isn't a fee", async () => {
  const { read } = reading();
  assert.deepEqual(await read.of(hash(2)), (await read.out([AGENT], 90n, 110n)).slice(1));
  assert.deepEqual(await read.confirm(hash(2), 100n), await read.of(hash(2)));
  assert.deepEqual(await reading({ second: logs.slice(0, 4) }).read.confirm(hash(2), 100n), []);
});

test("a grant that was passed on: both nodes are asked, and an index that a replaced block left wrong is set right", async () => {
  type G = { owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean };
  const g = (agent: Address, parent = 0n): G => ({ owner: OWN, agent, parent, expiry: 5, revoked: false }), at = { mine: 100n, other: 100n };
  const node = (grants: () => G[], head: () => bigint) => ({ getBlockNumber: async () => head(), readContract: async ({ args: [id] }: { args: [bigint] }) => {
    const found = grants()[Number(id) - 1];
    if (!found) throw new Error("UnknownGrant(3)");
    return found;
  } });
  let mine = [g(THIEF), g(AGENT), g(THIEF, 2n)], other = mine;
  const corrected: { id: number; agent: string }[] = [], check = grantCheck(node(() => mine, () => at.mine) as never, node(() => other, () => at.other) as never, (x) => void corrected.push(x)), row = { id: 3, parent: 2, agent: AGENT };
  let r = await check(row);
  assert.deepEqual([r.here, await r.sure(), corrected.length], [true, true, 0]);
  other = mine.slice(0, 2);
  assert.equal(await r.sure(), undefined); // it may only be behind
  at.other = 121n;
  assert.equal(await r.sure(), "missing");
  other = [g(THIEF), g(THIEF), g(THIEF, 2n)];
  assert.equal(await r.sure(), false);
  mine = other;
  r = await check(row);
  assert.deepEqual([r.here, corrected.map((c) => [c.id, c.agent])], [false, [[3, THIEF], [2, THIEF]]]);
});
