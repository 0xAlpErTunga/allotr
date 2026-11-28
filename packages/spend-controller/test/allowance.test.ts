// allowanceBase: yeni izin için permit tabanı = aktif kök izinlerin kalan bütçeleri.

import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroAddress } from "viem";
import { allowanceBase, type OwnedGrant } from "../src/index.ts";

const NOW = 1_800_000_000;
const g = (id: bigint, over: Partial<OwnedGrant["grant"]>): OwnedGrant => ({
  id,
  grant: {
    owner: zeroAddress, token: zeroAddress, agent: zeroAddress, parent: 0n, depth: 0, periodLimit: 200_000n, period: 86_400,
    totalLimit: 2_000_000n, expiry: NOW + 86_400, canDelegate: false, spent: 0n, spentInPeriod: 0n, periodStart: 0, revoked: false, ...over,
  },
});

test("allowanceBase: aktif kök izinlerin kalanı; iptal, süresi dolmuş ve alt izinler sayılmaz", () => {
  const r = allowanceBase([
    g(1n, { totalLimit: 2_000_000n, spent: 500_000n }), // kalan 1.5
    g(2n, { totalLimit: 5_000_000n }), // kalan 5
    g(3n, { revoked: true }),
    g(4n, { expiry: NOW - 1 }),
    g(5n, { parent: 2n, totalLimit: 1_000_000n }), // alt izin: kökten harcar
    g(6n, { totalLimit: 1_000_000n, spent: 1_000_000n }), // tükenmiş
  ], NOW);
  assert.equal(r.base, 6_500_000n);
  assert.deepEqual(r.unbounded, []);
});

test("allowanceBase: toplam limitsiz aktif kök izin varsa 'unbounded' olarak bildirilir", () => {
  const r = allowanceBase([g(1n, { totalLimit: 0n }), g(2n, { totalLimit: 0n, revoked: true })], NOW);
  assert.deepEqual(r.unbounded.map((x) => x.id), [1n]);
  assert.equal(r.base, 0n);
});
