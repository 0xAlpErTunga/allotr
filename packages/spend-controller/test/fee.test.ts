// Relay gönderim ücreti: hesap, ücret düşülünce en büyük tutar, istemci sınırı ve imzaya giren alanlar.

import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverTypedDataAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { maxAmountAfterFee, relayFee, spendRelayTopUpper, topUpTypedData, type FeeSchedule } from "../src/index.ts";

const F: FeeSchedule = { min: 3_000n, bps: 25 }; // %0.25, en az 0.003 USDC

test("relayFee: tabansız tarife (relay varsayılanı) sadece yüzdeyi alır, yukarı yuvarlar", () => {
  const Z: FeeSchedule = { min: 0n, bps: 25 };
  assert.equal(relayFee(200_000n, Z), 500n); // 0.20 → 0.0005
  assert.equal(relayFee(10_000_000n, Z), 25_000n); // 10 → 0.025
  assert.equal(relayFee(1n, Z), 1n); // en küçük birim yukarı yuvarlanır
  assert.equal(relayFee(0n, Z), 0n);
});

test("ücret = max(en az, yüzde); yüzde yukarı yuvarlanır", () => {
  assert.equal(relayFee(10_000_000n, F), 25_000n); // 10 USDC → 0.025
  assert.equal(relayFee(500_000n, F), 3_000n); // 0.5 → en az 0.003
  assert.equal(relayFee(1_200_000n, F), 3_000n); // sınır: %0.25 tam 0.003
  assert.equal(relayFee(1_200_001n, F), 3_001n); // sınırın üstü: yüzde, küsurat yukarı
  assert.equal(relayFee(1n, F), 3_000n);
  assert.equal(relayFee(0n, F), 0n);
});

test("ücret düşülünce en büyük tutar: tutar + ücret kalanı asla aşmaz ve bir fazlası aşar", () => {
  for (const avail of [0n, 3_000n, 3_001n, 3_002n, 503_000n, 1_000_000n, 1_203_000n, 1_203_001n, 1_203_004n, 10_025_000n, 123_456_789n]) {
    const x = maxAmountAfterFee(avail, F);
    if (x === 0n) {
      assert.ok(1n + relayFee(1n, F) > avail, `${avail}: 1 birim sığarken 0 döndü`);
      continue;
    }
    assert.ok(x + relayFee(x, F) <= avail, `${avail}: ${x}`);
    assert.ok(x + 1n + relayFee(x + 1n, F) > avail, `${avail}: ${x} en büyük değil`);
  }
  assert.equal(maxAmountAfterFee(10_025_000n, F), 10_000_000n);
  assert.equal(maxAmountAfterFee(503_000n, F), 500_000n);
  assert.equal(maxAmountAfterFee(3_000n, F), 0n);
});

function fakeRelay(fee: { min: string; bps: number; recipient: string } | null) {
  const bodies: Record<string, unknown>[] = [];
  let infoCalls = 0;
  const http = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/info")) return (infoCalls++, Response.json({ fee }));
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ txHash: `0x${"ab".repeat(32)}` });
  }) as typeof fetch;
  return { http, bodies, infoCalls: () => infoCalls };
}

test("relay göndericisi tarifeyi imzaya koyar; imza agent'a, ücret ve alıcı imzalı", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const r = fakeRelay({ min: "3000", bps: 25, recipient });
  const topUp = spendRelayTopUpper({ url: "http://relay", grantId: 7n, agent, fetch: r.http, now: () => 1_000 });
  const out = await topUp(500_000n);
  await topUp(500_000n);
  assert.equal(out.fee, 3_000n); // 0.5 → en az
  assert.equal(r.infoCalls(), 1); // tarife önbellekte
  const b = r.bodies[0];
  assert.equal(b.fee, "3000");
  assert.equal(b.feeRecipient, recipient);
  const signer = await recoverTypedDataAddress({
    ...topUpTypedData({ grantId: 7n, amount: 500_000n, fee: 3_000n, feeRecipient: recipient, nonce: b.nonce as Hex, deadline: BigInt(b.deadline as string) }),
    signature: b.signature as Hex,
  });
  assert.equal(signer, agent.address);
});

test("tarife istemci sınırını aşarsa imzalanmaz; tarifesiz relay ücretsiz", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const greedy = fakeRelay({ min: "50000", bps: 25, recipient: agent.address }); // en az 0.05 > varsayılan 0.01 sınırı
  await assert.rejects(spendRelayTopUpper({ url: "http://relay", grantId: 1n, agent, fetch: greedy.http })(1_000n), /istemci sınırını aşıyor/);
  assert.equal(greedy.bodies.length, 0);

  const free = fakeRelay(null);
  const out = await spendRelayTopUpper({ url: "http://relay", grantId: 1n, agent, fetch: free.http })(1_000n);
  assert.equal(out.fee, 0n);
  assert.equal(free.bodies[0].fee, "0");
  assert.equal(free.bodies[0].feeRecipient, null);
});
