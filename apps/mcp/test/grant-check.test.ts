// Is a grant that was passed on really there (guard-setup.ts, grantCheck)?

import { test } from "node:test";
import assert from "node:assert/strict";
import { pad, type Address } from "viem";
import { grantCheck } from "../src/guard-setup.ts";

const AGENT = pad("0xa1", { size: 20 }), OWN = pad("0xfee", { size: 20 }), THIEF = pad("0xbad", { size: 20 });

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
