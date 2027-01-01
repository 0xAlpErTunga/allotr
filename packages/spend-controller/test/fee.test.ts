// Relay submission fee: the calculation, the largest amount after the fee, the client cap and the signed fields.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, recoverTypedDataAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { RelayOutcomeUnknown, RelayRefundError, maxAmountAfterFee, relayFee, relayFeeSource, spendRelayRefunder, spendRelayTopUpper, spendSelfTopUpper, topUpTypedData, usageWithin, type FeeSchedule } from "../src/index.ts";
import { replacedNode } from "../../shared/test/replaced.ts";

const F: FeeSchedule = { min: 3_000n, bps: 25 }; // %0.25, en az 0.003 USDC

test("relayFee: a floorless tariff (the relay default) takes only the percentage, rounded up", () => {
  const Z: FeeSchedule = { min: 0n, bps: 25 };
  assert.equal(relayFee(200_000n, Z), 500n); // 0.20 → 0.0005
  assert.equal(relayFee(10_000_000n, Z), 25_000n); // 10 → 0.025
  assert.equal(relayFee(1n, Z), 1n); // the smallest unit rounds up
  assert.equal(relayFee(0n, Z), 0n);
});

test("fee = max(minimum, percentage); the percentage rounds up", () => {
  assert.equal(relayFee(10_000_000n, F), 25_000n); // 10 USDC → 0.025
  assert.equal(relayFee(500_000n, F), 3_000n); // 0.5 → en az 0.003
  assert.equal(relayFee(1_200_000n, F), 3_000n); // boundary: 0.25% is exactly 0.003
  assert.equal(relayFee(1_200_001n, F), 3_001n); // above the boundary: percentage, fraction rounded up
  assert.equal(relayFee(1n, F), 3_000n);
  assert.equal(relayFee(0n, F), 0n);
});

test("largest amount after the fee: amount + fee never exceeds the remainder, and one more unit does", () => {
  for (const avail of [0n, 3_000n, 3_001n, 3_002n, 503_000n, 1_000_000n, 1_203_000n, 1_203_001n, 1_203_004n, 10_025_000n, 123_456_789n]) {
    const x = maxAmountAfterFee(avail, F);
    if (x === 0n) {
      assert.ok(1n + relayFee(1n, F) > avail, `${avail}: returned 0 although 1 unit fits`);
      continue;
    }
    assert.ok(x + relayFee(x, F) <= avail, `${avail}: ${x}`);
    assert.ok(x + 1n + relayFee(x + 1n, F) > avail, `${avail}: ${x} isn't the largest`);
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

test("the relay sender puts the tariff into the signature; signed by the agent, fee and recipient signed", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const r = fakeRelay({ min: "3000", bps: 25, recipient });
  const topUp = spendRelayTopUpper({ url: "http://relay", grantId: 7n, agent, fetch: r.http, now: () => 1_000 });
  const out = await topUp(500_000n);
  await topUp(500_000n);
  assert.equal(out.fee, 3_000n); // 0.5 → en az
  assert.equal(r.infoCalls(), 1); // tariff cached
  const b = r.bodies[0];
  assert.equal(b.fee, "3000");
  assert.equal(b.feeRecipient, recipient);
  const signer = await recoverTypedDataAddress({
    ...topUpTypedData({ grantId: 7n, amount: 500_000n, fee: 3_000n, feeRecipient: recipient, nonce: b.nonce as Hex, deadline: BigInt(b.deadline as string) }),
    signature: b.signature as Hex,
  });
  assert.equal(signer, agent.address);
});

test("a tariff above the client's cap isn't signed; a relay without a tariff is free", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const greedy = fakeRelay({ min: "50000", bps: 25, recipient: agent.address }); // at least 0.05 > the default 0.01 cap
  await assert.rejects(spendRelayTopUpper({ url: "http://relay", grantId: 1n, agent, fetch: greedy.http })(1_000n), /exceeds the client's cap/);
  assert.equal(greedy.bodies.length, 0);

  const free = fakeRelay(null);
  const out = await spendRelayTopUpper({ url: "http://relay", grantId: 1n, agent, fetch: free.http })(1_000n);
  assert.equal(out.fee, 0n);
  assert.equal(free.bodies[0].fee, "0");
  assert.equal(free.bodies[0].feeRecipient, null);
});

// ── usage tariff (bps% of what was spent) ──────────────────────────────

function usageRelay(quote: { owed: string; spent: string; paid?: string; bps?: number; surcharge?: string }, recipient: string) {
  const bodies: Record<string, unknown>[] = [];
  let feeCalls = 0;
  const http = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/info")) return Response.json({ fee: { min: "0", bps: 25, grant: "10000", recipient, basis: "spent" } });
    if (url.includes("/spend/fee")) return (feeCalls++, Response.json({ paid: "0", bps: 25, recipient, ...quote }));
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ txHash: `0x${"cd".repeat(32)}` });
  }) as typeof fetch;
  return { http, bodies, feeCalls: () => feeCalls };
}

test("relay fee source: a tariff above the cap isn't cached; once the relay lowers it the next read works (no restart)", async () => {
  let bps = 500; // 5% > the client's 1% cap
  let calls = 0;
  const http = (async (url: string) => {
    if (String(url).endsWith("/info")) return (calls++, Response.json({ fee: { min: "0", bps, recipient: "0x00000000000000000000000000000000000000f1" } }));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const src = relayFeeSource({ url: "http://relay", fetch: http });
  await assert.rejects(src.get(), /exceeds the client's cap/);
  bps = 25;
  const f = await src.get();
  assert.equal(f?.bps, 25);
  assert.equal(calls, 2);
  await src.get(); // a good tariff is cached
  assert.equal(calls, 2);
});

test("usage tariff: fee = debt (independent of the amount), read fresh at every top-up", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const r = usageRelay({ owed: "1500", spent: "600000" }, recipient);
  const topUp = spendRelayTopUpper({ url: "http://relay", grantId: 3n, agent, fetch: r.http });
  const out = await topUp(1_000_000n);
  assert.equal(out.fee, 1_500n); // 1 USDC top-up, 0.6 spent → 0.0015 (0.0025 with the old tariff)
  assert.equal(r.bodies[0].fee, "1500");
  await topUp(1_000_000n);
  assert.equal(r.feeCalls(), 2);
});

test("usage tariff: if the debt exceeds the client's cap (1%) of spending it isn't signed; net = remainder − debt", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const greedy = usageRelay({ owed: "7000", spent: "600000" }, agent.address); // 600000 × %1 = 6000 < 7000
  await assert.rejects(spendRelayTopUpper({ url: "http://relay", grantId: 1n, agent, fetch: greedy.http })(1_000n), /exceeds the client's cap/);
  assert.equal(greedy.bodies.length, 0);

  const ok = usageRelay({ owed: "1500", spent: "600000" }, agent.address);
  const src = relayFeeSource({ url: "http://relay", fetch: ok.http, agent: agent.address });
  assert.equal(await src.net(1_000_000n), 998_500n);
  assert.deepEqual(await src.refundFee(), { fee: 1_500n, recipient: agent.address, surcharge: 0n });
});

test("usage tariff: fees this client already paid count toward the cap, even if the relay under-reports `paid`", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  // spent 600000 → cap 1% = 6000 in total. The relay keeps saying paid 0 and owed 4000.
  const r = usageRelay({ owed: "4000", spent: "600000", paid: "0" }, agent.address);
  const fees = relayFeeSource({ url: "http://relay", fetch: r.http, agent: agent.address });
  const topUp = spendRelayTopUpper({ url: "http://relay", grantId: 3n, agent, fetch: r.http, fees });
  assert.equal((await topUp(1_000_000n)).fee, 4_000n); // 0 + 4000 ≤ 6000
  await assert.rejects(topUp(1_000_000n), /exceeds the client's cap/); // 4000 + 4000 > 6000
  assert.equal(r.bodies.length, 1);
  fees.recordPaid(0n); // nothing to record
  assert.ok(usageWithin({ owed: 2_000n, spent: 600_000n, paid: 0n, bps: 25, recipient: null }, { min: 0n, bps: 100 }, 4_000n));
  assert.ok(!usageWithin({ owed: 2_001n, spent: 600_000n, paid: 0n, bps: 25, recipient: null }, { min: 0n, bps: 100 }, 4_000n));
});

test("refund sender: the fee goes to the fee recipient with a separate EIP-3009 signature", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const r = usageRelay({ owed: "0", spent: "0" }, recipient);
  const out = await spendRelayRefunder({ url: "http://relay", grantId: 3n, agent, owner, fetch: r.http })(500_000n, { amount: 1_500n, recipient });
  assert.equal(out.fee, 1_500n);
  const b = r.bodies[0] as { authorization: { to: string; value: string }; fee: { authorization: { to: string; value: string } } };
  assert.deepEqual([b.authorization.to, b.authorization.value], [owner, "500000"]);
  assert.deepEqual([b.fee.authorization.to, b.fee.authorization.value], [recipient, "1500"]);
});

test("refund minimum: the refund fee = debt + surcharge; a surcharge above the client's cap (0.01) isn't signed", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const ok = usageRelay({ owed: "1500", spent: "600000", surcharge: "8500" }, agent.address);
  const src = relayFeeSource({ url: "http://relay", fetch: ok.http, agent: agent.address });
  assert.deepEqual(await src.refundFee(), { fee: 10_000n, recipient: agent.address, surcharge: 8_500n });
  // The surcharge doesn't touch the usage cap: a top-up still only pays the debt
  assert.equal(await src.fee(1_000_000n), 1_500n);
  const greedy = usageRelay({ owed: "0", spent: "0", surcharge: "10001" }, agent.address);
  await assert.rejects(relayFeeSource({ url: "http://relay", fetch: greedy.http, agent: agent.address }).refundFee(), /refund minimum .* exceeds the client's cap/);
  // A caller whose user saw the figure gives its own cap
  assert.equal((await relayFeeSource({ url: "http://relay", fetch: greedy.http, agent: agent.address }).refundFee(undefined, 10_001n)).fee, 10_001n);
});

test("viemUsageLogs.topUpFees: a fee counts only with a matching USDC transfer to the recipient in the same transaction", async () => {
  const { viemUsageLogs } = await import("../src/fee-ledger.ts");
  const usdcAddr = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
  const controller = "0x00000000000000000000000000000000000000c0" as const;
  const recipient = "0x00000000000000000000000000000000000000fe" as const;
  const agent = "0x00000000000000000000000000000000000000a1" as const;
  const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
  const logs: Record<string, object[]> = {
    // tx 1: a real USDC top-up fee; tx 2: a "fee" from a grant in a worthless token (no USDC moved); tx 3: grant creation fee (no ToppedUp)
    FeePaid: [
      { args: { grantId: 1n, recipient, fee: 25n }, blockNumber: 10n, transactionHash: tx(1) },
      { args: { grantId: 2n, recipient, fee: 10n ** 18n }, blockNumber: 11n, transactionHash: tx(2) },
      { args: { grantId: 3n, recipient, fee: 10_000n }, blockNumber: 12n, transactionHash: tx(3) },
    ],
    ToppedUp: [
      { args: { grantId: 1n, agent }, blockNumber: 10n, transactionHash: tx(1) },
      { args: { grantId: 2n, agent }, blockNumber: 11n, transactionHash: tx(2) },
    ],
    Transfer: [
      { args: { to: recipient, value: 25n }, blockNumber: 10n, transactionHash: tx(1) },
      { args: { to: recipient, value: 10_000n }, blockNumber: 12n, transactionHash: tx(3) },
    ],
  };
  const pub = { getBlockNumber: async () => 20n, getLogs: (async (q: { event: { name: string } }) => logs[q.event.name] ?? []) as never };
  const out = await viemUsageLogs(pub, usdcAddr, controller).topUpFees!([agent], recipient, 0n, 20n);
  assert.deepEqual(out.map((f) => [f.tx, f.fee]), [[tx(1), 25n]]);
});

test("usage cap: when the relay asks nothing, a past over-count of `paid` blocks neither a top-up nor a refund", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  // A seller payment once booked as a fee: nothing spent, 1000 "paid", nothing owed, the refund minimum still due.
  const r = usageRelay({ owed: "0", spent: "0", paid: "1000", surcharge: "9000" }, agent.address);
  const src = relayFeeSource({ url: "http://relay", fetch: r.http, agent: agent.address });
  assert.equal(await src.fee(1_000_000n), 0n);
  assert.equal(await src.net(1_000_000n), 1_000_000n);
  assert.deepEqual(await src.refundFee(), { fee: 9_000n, recipient: agent.address, surcharge: 9_000n });
  assert.equal((await spendRelayTopUpper({ url: "http://relay", grantId: 3n, agent, fetch: r.http, fees: src })(1_000_000n)).fee, 0n);
  assert.ok(usageWithin({ owed: 0n, spent: 0n, paid: 0n, bps: 25, recipient: null }, { min: 0n, bps: 100 }, 5_000n));
  // A fee that IS asked is still capped, also against what this client already paid
  assert.ok(!usageWithin({ owed: 1n, spent: 0n, paid: 1_000n, bps: 25, recipient: null }, { min: 0n, bps: 100 }));
  assert.ok(!usageWithin({ owed: 1n, spent: 600_000n, paid: 0n, bps: 25, recipient: null }, { min: 0n, bps: 100 }, 6_000n));
});

function answering(answer: (path: string) => Response | Promise<Response>, recipient: string) {
  const posts: string[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/info")) return Response.json({ fee: { min: "0", bps: 25, recipient, basis: "spent" } });
    if (u.includes("/spend/fee")) return Response.json({ owed: "0", spent: "0", paid: "0", bps: 25, recipient });
    posts.push(u);
    void init;
    return answer(new URL(u).pathname);
  }) as typeof fetch;
  return { http, posts };
}

test("relay senders: pending, a 5xx with a hash and a lost answer are an unknown outcome (with what was signed), not a rejection", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const hash = `0x${"cd".repeat(32)}`;
  const topUp = (answer: () => Response | Promise<Response>) => {
    const r = answering(answer, recipient);
    return { r, run: spendRelayTopUpper({ url: "http://relay", grantId: 7n, agent, fetch: r.http, now: () => 1_000 })(500_000n) };
  };
  const unknown = async (p: Promise<unknown>): Promise<RelayOutcomeUnknown> => {
    const e = await p.then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RelayOutcomeUnknown, `expected an unknown outcome, got ${String(e)}`);
    return e;
  };

  // 202 pending with the hash
  const pending = await unknown(topUp(() => Response.json({ pending: true, txHash: hash }, { status: 202 })).run);
  assert.equal(pending.txHash, hash);
  const d = pending.details!;
  assert.equal(d.kind, "topup");
  assert.deepEqual([d.grantId, d.agent, d.amount, d.validUntil], [7n, agent.address, 500_000n, 1_120n]);
  assert.match(d.nonce, /^0x[0-9a-f]{64}$/);
  // pending without a hash (the relay's send ended unclear), and a 5xx that carries a hash
  assert.equal((await unknown(topUp(() => Response.json({ pending: true }, { status: 202 })).run)).txHash, undefined);
  assert.equal((await unknown(topUp(() => Response.json({ error: "transaction not confirmed", txHash: hash }, { status: 502 })).run)).txHash, hash);
  // no answer: a timeout or a dropped connection after the request went out
  const aborted = await unknown(topUp(() => Promise.reject(new DOMException("The operation timed out", "TimeoutError"))).run);
  assert.equal(aborted.txHash, undefined);
  assert.equal(aborted.details!.kind, "topup");
  await unknown(topUp(() => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }))).run);
  // a 200 whose body can't be read
  await unknown(topUp(() => new Response("{", { status: 200 })).run);

  // Still plain rejections: nothing listening (the request never left), a 4xx, a 5xx without a hash
  const refused = topUp(() => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })));
  await assert.rejects(refused.run, (e: unknown) => !(e instanceof RelayOutcomeUnknown));
  await assert.rejects(topUp(() => Response.json({ error: "rejected on-chain" }, { status: 422 })).run, (e: unknown) => !(e instanceof RelayOutcomeUnknown) && /rejected the top-up/.test((e as Error).message));
  await assert.rejects(topUp(() => Response.json({ error: "internal error" }, { status: 500 })).run, (e: unknown) => !(e instanceof RelayOutcomeUnknown));

  // A 5xx whose hash is marked failed (the relay read a reverted receipt) is a definite rejection; with pending it stays unknown
  await assert.rejects(topUp(() => Response.json({ error: "transaction not confirmed", txHash: hash, failed: true }, { status: 502 })).run, (e: unknown) => !(e instanceof RelayOutcomeUnknown) && /rejected the top-up/.test((e as Error).message));
  await unknown(topUp(() => Response.json({ txHash: hash, failed: true, pending: true }, { status: 502 })).run);

  // Refund: the relay names the transfer it couldn't confirm; both EIP-3009 nonces are on the error
  const refund = (answer: () => Response) => spendRelayRefunder({ url: "http://relay", grantId: 3n, agent, owner, fetch: answering(answer, recipient).http, now: () => 1_000 })(400_000n, { amount: 1_500n, recipient });
  const feeLeg = await unknown(refund(() => Response.json({ pending: true, txHash: hash, leg: "fee" }, { status: 202 })));
  assert.equal(feeLeg.txHash, hash);
  const rd = feeLeg.details!;
  assert.equal(rd.kind, "refund");
  if (rd.kind === "refund") {
    assert.deepEqual([rd.leg, rd.to, rd.amount, rd.fee?.amount, rd.fee?.recipient, rd.validUntil], ["fee", owner, 400_000n, 1_500n, recipient, 1_600n]);
    assert.notEqual(rd.nonce, rd.fee?.nonce);
  }
  await assert.rejects(refund(() => Response.json({ error: "debt", owed: "2000" }, { status: 402 })), (e: unknown) => e instanceof RelayRefundError && e.owed === 2_000n);
});

test("a top-up of the agent's own that was replaced by another transaction isn't counted as done", async () => {
  const { client, transport } = replacedNode(baseSepolia);
  const wallet = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport });
  const topUp = spendSelfTopUpper({ wallet: wallet as never, publicClient: client as never, grantId: 1n, address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" });
  await assert.rejects(topUp(1n), /Timed out/);
});

test("a refund that didn't go out is tried again under the same number, one that did or may have isn't; never for ever", async () => {
  const agent = privateKeyToAccount(generatePrivateKey()), owner = privateKeyToAccount(generatePrivateKey()).address;
  const nonces: string[] = [];
  let answer: () => Response = () => Response.json({ error: "no gas" }, { status: 503 });
  const http = (async (_u: unknown, i: RequestInit) => (nonces.push((JSON.parse(String(i.body)) as { authorization: { nonce: string } }).authorization.nonce), answer())) as unknown as typeof fetch;
  const refund = (amount: bigint) => spendRelayRefunder({ url: "http://relay", grantId: 3n, agent, owner, fetch: http })(amount).catch((e: Error) => e);
  await refund(5n);
  await refund(4n);
  answer = () => Response.json({ txHash: `0x${"ab".repeat(32)}` });
  await refund(4n);
  assert.equal(new Set(nonces).size, 1);
  answer = () => Response.json({ pending: true, txHash: `0x${"ab".repeat(32)}` }, { status: 202 });
  assert.ok((await refund(3n)) instanceof RelayOutcomeUnknown);
  answer = () => Response.json({ error: "used" }, { status: 409 });
  for (let i = 0; i < 6; i++) await refund(3n);
  assert.equal(new Set(nonces.slice(0, 4)).size, 2);
  assert.ok(!nonces.slice(0, 4).includes(nonces[4]!));
  assert.equal(new Set(nonces.slice(4, 9)).size, 1);
  assert.notEqual(nonces[9], nonces[8]);
});
