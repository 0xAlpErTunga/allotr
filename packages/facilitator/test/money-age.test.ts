// What a buyer's balance at a random moment of the last hour says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, encodeAbiParameters, numberToHex, pad, toEventSelector } from "viem";
import { baseSepolia } from "viem/chains";
import { moneyAge } from "../src/money-age.ts";
import { ASSET } from "./helpers.ts";

const PAYER = "0x8432332077D59b4395dE19b4ce47f689a6C985C9";
const HEAD = 1_000_000;
/** 5 blocks a second; `balance` by how many seconds ago. */
function setup(balance: (ago: number, account: string) => bigint, random?: (n: number) => number, transfers?: { from: string; value: bigint }[]) {
  const asked: number[] = [], searched: [number, number][] = [];
  const request = async ({ method, params }: { method: string; params?: any }) => {
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? HEAD : Number(params[0]);
      return { number: numberToHex(n), timestamp: numberToHex(1_800_000_000 + Math.floor((n - HEAD) / 5)), baseFeePerGas: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x0" };
    }
    if (method === "eth_call") {
      const ago = (HEAD - Number(params[1])) / 5;
      asked.push(ago);
      return encodeAbiParameters([{ type: "uint256" }], [balance(ago, `0x${params[0].data.slice(34)}`)]);
    }
    if (method === "eth_getLogs" && transfers) {
      const newest = params[0].toBlock === "latest";
      searched.push([Number(params[0].fromBlock), newest ? HEAD : Number(params[0].toBlock)]);
      if (!newest) return [];
      return transfers.map((t, i) => ({ address: ASSET, topics: [toEventSelector("Transfer(address,address,uint256)"), pad(t.from as `0x${string}`), pad(PAYER)], data: numberToHex(t.value, { size: 32 }), blockNumber: numberToHex(HEAD - 9), logIndex: numberToHex(i), transactionIndex: "0x0", transactionHash: `0x${"1".repeat(64)}`, blockHash: `0x${"2".repeat(64)}`, removed: false }));
    }
    throw new Error(method);
  };
  const client = createPublicClient({ chain: baseSepolia, transport: custom({ request }, { retryCount: 0 }) });
  return { asked, searched, had: moneyAge(client as never, { now: () => 0, ...(random && { random }) }) };
}

test("the balance is read at a random moment between 5 minutes and an hour ago", async () => {
  const s = setup(() => 1_000_000n);
  for (let i = 0; i < 200; i++) assert.equal(await s.had(PAYER, ASSET, 1000n), true);
  assert.ok(Math.min(...s.asked) >= 299 && Math.max(...s.asked) <= 3601);
  assert.ok(Math.min(...s.asked) < 700 && Math.max(...s.asked) > 3200);
});

test("money that is passed around counts for the part of the hour it was there", async () => {
  const s = setup((ago) => (ago < 630 ? 5_000_000n : 0n)); // here for the last tenth of the time we look at
  let yes = 0;
  for (let i = 0; i < 1000; i++) if (await s.had(PAYER, ASSET, 1000n)) yes++;
  assert.ok(yes > 50 && yes < 160, String(yes));
});

test("it has to be 1 USDC, or the payment if that is more", async () => {
  const s = setup(() => 2_000_000n);
  assert.equal(await s.had(PAYER, ASSET, 1000n), true);
  assert.equal(await s.had(PAYER, ASSET, 3_000_000n), false);
  assert.equal(await setup(() => 999_999n).had(PAYER, ASSET, 1000n), false);
});

test("a node that doesn't know balances that old: can't be told", async () => {
  const s = setup(() => { throw new Error("missing trie node"); });
  assert.equal(await s.had(PAYER, ASSET, 1000n), null);
});

test("money that only just came: the account that sent the most of it is asked the same", async () => {
  const [wallet, dust] = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
  const old = (_: number, a: string) => (a === wallet ? 5_000_000n : 0n);
  const sent = [{ from: dust, value: 40n }, { from: wallet, value: 30_000n }, { from: wallet, value: 20_000n }, { from: dust, value: 40_000n }];
  assert.equal(await setup(old, undefined, sent).had(PAYER, ASSET, 1000n), wallet);
  assert.equal(await setup(() => 0n, undefined, sent).had(PAYER, ASSET, 1000n), false); // its money only just came, too
  assert.equal(await setup(old, undefined, []).had(PAYER, ASSET, 1000n), false);
  assert.equal(await setup(old).had(PAYER, ASSET, 1000n), false); // a node that doesn't search that far
  assert.equal(await setup(old, undefined, [{ from: "0x0000000000000000000000000000000000000000", value: 9n }]).had(PAYER, ASSET, 1000n), false);
});

test("the hour's transfers are searched in pieces providers allow, without a gap", async () => {
  const s = setup(() => 0n, undefined, []);
  await s.had(PAYER, ASSET, 1000n);
  const parts = s.searched.sort((a, b) => a[0] - b[0]);
  assert.equal((HEAD - parts[0]![0]) / 5, 3600);
  assert.equal(parts.at(-1)![1], HEAD);
  for (const [i, [from, to]] of parts.entries()) {
    assert.ok(to - from < 10_000);
    if (i) assert.equal(from, parts[i - 1]![1] + 1);
  }
});
