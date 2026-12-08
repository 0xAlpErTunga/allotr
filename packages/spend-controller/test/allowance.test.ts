// allowanceBase: the permit base for a new grant = the remaining budgets of the active root grants.

import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroAddress } from "viem";
import { USDC } from "@allotrxyz/shared";
import { allowanceBase, type OwnedGrant } from "../src/index.ts";

const NOW = 1_800_000_000;
const g = (id: bigint, over: Partial<OwnedGrant["grant"]>): OwnedGrant => ({
  id,
  grant: {
    owner: zeroAddress, token: USDC.address, agent: zeroAddress, parent: 0n, depth: 0, periodLimit: 200_000n, period: 86_400,
    totalLimit: 2_000_000n, expiry: NOW + 86_400, canDelegate: false, spent: 0n, spentInPeriod: 0n, periodStart: 0, revoked: false, ...over,
  },
});

test("allowanceBase: the remainder of active root grants; revoked, expired and sub-grants aren't counted", () => {
  const r = allowanceBase([
    g(1n, { totalLimit: 2_000_000n, spent: 500_000n }), // 1.5 left
    g(2n, { totalLimit: 5_000_000n }), // 5 left
    g(3n, { revoked: true }),
    g(4n, { expiry: NOW - 1 }),
    g(5n, { parent: 2n, totalLimit: 1_000_000n }), // sub-grant: spends from the root
    g(6n, { totalLimit: 1_000_000n, spent: 1_000_000n }), // exhausted
  ], NOW);
  assert.equal(r.base, 6_500_000n);
  assert.deepEqual(r.unbounded, []);
});

test("allowanceBase: an active root grant without a total limit is reported as 'unbounded'", () => {
  const r = allowanceBase([g(1n, { totalLimit: 0n }), g(2n, { totalLimit: 0n, revoked: true })], NOW);
  assert.deepEqual(r.unbounded.map((x) => x.id), [1n]);
  assert.equal(r.base, 0n);
});

test("allowanceBase: grants of another token never count (an 18-decimal limit would inflate a USDC permit)", () => {
  const dai = "0x00000000000000000000000000000000000000d1";
  const r = allowanceBase([g(1n, { totalLimit: 1_000_000n }), g(2n, { token: dai, totalLimit: 10n ** 19n }), g(3n, { token: dai, totalLimit: 0n })], NOW);
  assert.equal(r.base, 1_000_000n);
  assert.deepEqual(r.unbounded, []);
});

test("readOwnerGrants: one unreadable grant fails the whole read (never a smaller permit)", async () => {
  const { readOwnerGrants } = await import("../src/index.ts");
  const client = {
    readContract: async () => 2n,
    multicall: async () => [{ status: "success", result: g(1n, {}).grant }, { status: "failure", error: new Error("429 Too Many Requests") }],
  };
  await assert.rejects(readOwnerGrants(client as never, zeroAddress), /couldn't read grant #2/);
});
