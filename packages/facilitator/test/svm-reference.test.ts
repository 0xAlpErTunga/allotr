// Our Solana side next to the x402 project's own (@x402/svm, only used here): its client can pay us, ours can pay it, and nothing
// it refuses gets past us.

import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountRole, generateKeyPairSigner, type Instruction } from "@solana/kit";
import { ExactSvmScheme as ReferenceClient } from "@x402/svm/exact/client";
import { ExactSvmScheme as ReferenceFacilitator } from "@x402/svm/exact/facilitator";
import { SVM_ERR, type FacilitatorRequest, type SolAddress } from "@allotrxyz/shared";
import {
  LIGHTHOUSE_PROGRAM, SYSTEM_PROGRAM, addressBytes, base64ToBytes, bytesToBase64, kitAddress, memo, setComputeUnitLimit, setComputeUnitPrice, tokenAccountOf, transferChecked,
} from "@allotrxyz/svm";
import { checkSvmPayment } from "../src/svm/index.ts";
import { DEVNET, MINT, PRICE, newSigner, setup } from "./svm-helpers.ts";

type World = Awaited<ReturnType<typeof setup>>;
/** The reference with our fee payer and a chain on which everything succeeds: only its reading of the bytes counts. */
const reference = (w: World) => {
  const f = new ReferenceFacilitator(
    { getAddresses: () => [kitAddress(w.feePayer.address)], signTransaction: async (t: string) => t, simulateTransaction: async () => {}, sendTransaction: async () => "", confirmTransaction: async () => {} } as never,
    undefined,
    { transactionVersions: [0] } as never,
  );
  return async (r: FacilitatorRequest) => {
    try {
      const v = await f.verify(r.paymentPayload as never, r.paymentRequirements as never);
      return v.isValid ? "ok" : String(v.invalidReason);
    } catch (e) {
      return `threw: ${(e as Error).message}`;
    }
  };
};
const ours = async (w: World, r: FacilitatorRequest) => {
  const v = await checkSvmPayment(r, w.deps);
  return v.ok ? "ok" : v.reason;
};

test("the official client pays us: verified and settled", async () => {
  const w = await setup();
  const official = await generateKeyPairSigner();
  await w.chain.open(official.address as string as SolAddress, 1_000_000n);
  // It reads the mint (and, without a hint in the offer, a blockhash) from an RPC
  const mint = new Uint8Array(82);
  mint.set([1, 0, 0, 0, ...addressBytes(w.seller.address)], 0);
  mint.set([6, 1], 44);
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const { id, method } = JSON.parse(init.body) as { id: unknown; method: string };
    asked.push(method);
    const value = method === "getLatestBlockhash"
      ? { blockhash: w.chain.newBlockhash(), lastValidBlockHeight: 1150 }
      : { data: [bytesToBase64(mint), "base64"], executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82 };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } }), { headers: { "content-type": "application/json" } });
  }) as never;
  try {
    const client = new ReferenceClient(official, { rpcUrl: "http://stub.invalid" });
    for (const extra of [{}, { memo: "order 7" }, { recentBlockhash: w.chain.newBlockhash(), lastValidBlockHeight: "1150" }]) {
      const r = w.requirements({ extra });
      const { payload } = await client.createPaymentPayload(2, r as never);
      const req = w.wrap((payload as { transaction: string }).transaction, r);
      assert.deepEqual(await w.facilitator.verify(req), { isValid: true, payer: official.address }, JSON.stringify(extra));
      const s = await w.facilitator.settle(req);
      assert.ok(s.success, JSON.stringify(s));
    }
    assert.equal(w.chain.balance(w.sellerAccount), 3n * PRICE);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("our payments pass at the official facilitator", async () => {
  const w = await setup();
  const ref = reference(w);
  assert.equal(await ref(await w.request()), "ok");
  assert.equal(await ref(await w.request({ requirements: { extra: { memo: "sipariş" } } })), "ok");
});

test("whatever the official facilitator refuses, we refuse; what only we refuse is stricter on purpose", async () => {
  const w = await setup();
  const ref = reference(w);
  const other = await newSigner();
  const [buyer, them, seller] = [w.buyer.address, other.address, w.seller.address].map(kitAddress) as [ReturnType<typeof kitAddress>, ReturnType<typeof kitAddress>, ReturnType<typeof kitAddress>];
  const theirs = await tokenAccountOf(other.address, MINT);
  const pay = (o: { source?: SolAddress; destination?: SolAddress; amount?: bigint; decimals?: number }) =>
    transferChecked({ source: w.buyerAccount, mint: MINT, destination: w.sellerAccount, owner: w.buyer.address, amount: PRICE, decimals: 6, ...o });
  const guard = (tag: number): Instruction => ({ programAddress: kitAddress(LIGHTHOUSE_PROGRAM), data: Uint8Array.from([tag]), accounts: [] });
  const us = { address: kitAddress(w.feePayer.address), role: AccountRole.READONLY };

  // Every combination of a few building blocks at each position, signed by the buyer
  const limits = [[setComputeUnitLimit(20_000)], [setComputeUnitLimit(70_000)], [], [setComputeUnitLimit(20_000), setComputeUnitLimit(20_000)]];
  const prices = [[setComputeUnitPrice(1n)], [setComputeUnitPrice(6_000_000n)], []];
  const transfers = [[pay({})], [pay({ amount: PRICE - 1n })], [pay({ amount: PRICE + 1n })], [pay({ destination: theirs })], [pay({ source: theirs })], [pay({}), pay({})], [], [{ ...pay({}), data: Uint8Array.from([3, ...pay({}).data!.slice(1, 9)]) }]];
  const signedMemo = { ...memo("a"), accounts: [{ address: buyer, role: AccountRole.READONLY_SIGNER }] };
  const tails: Instruction[][] = [
    [signedMemo], [signedMemo, memo("b")], [signedMemo, guard(6)], [signedMemo, guard(0)], [{ ...signedMemo, accounts: [...signedMemo.accounts, us] }],
    [signedMemo, { programAddress: kitAddress(SYSTEM_PROGRAM), accounts: [{ address: buyer, role: AccountRole.WRITABLE_SIGNER }, { address: them, role: AccountRole.WRITABLE }], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }],
    [signedMemo, { programAddress: seller, data: new Uint8Array(1) }],
  ];
  const onlyUs = new Map<string, number>();
  let [n, both] = [0, 0];
  for (const a of limits) for (const b of prices) for (const c of transfers) for (const d of tails) for (const flip of c === transfers[0] ? [false, true] : [false]) {
    const req = await w.rewritten(() => (flip ? [...b, ...a, ...c, ...d] : [...a, ...b, ...c, ...d]));
    const [x, y] = [await ours(w, req), await ref(req)];
    n++;
    if (x === "ok") {
      assert.equal(y, "ok", `we accept what the reference refuses: ${y}`);
      both++;
    } else if (y === "ok") onlyUs.set(x, (onlyUs.get(x) ?? 0) + 1);
  }
  assert.equal(n, limits.length * prices.length * (transfers.length + 1) * tails.length);
  assert.ok(both >= 3, `${both} accepted by both`);
  const allowed = new Set<string>([SVM_ERR.sourceMismatch, SVM_ERR.computeLimitTooHigh, SVM_ERR.computePriceTooHigh, SVM_ERR.computePriceInstruction, SVM_ERR.computeLimitInstruction, SVM_ERR.memoCount, SVM_ERR.instructionOrder]);
  for (const reason of onlyUs.keys()) assert.ok(allowed.has(reason), `we refuse with ${reason} what the reference accepts`);
});

test("changed bytes: 1,500 random edits of a valid payment, none accepted by us alone", async () => {
  const w = await setup();
  const ref = reference(w);
  const good = await w.request();
  const wire = base64ToBytes((good.paymentPayload.payload as never as { transaction: string }).transaction)!;
  let accepted = 0;
  for (let i = 0; i < 1500; i++) {
    const b = wire.slice();
    for (let k = 1 + Math.floor(Math.random() * 3); k > 0; k--) b[Math.floor(Math.random() * b.length)] = Math.floor(Math.random() * 256);
    const req = w.wrap(bytesToBase64(b));
    if ((await ours(w, req)) !== "ok") continue;
    accepted++;
    assert.equal(await ref(req), "ok", bytesToBase64(b));
    assert.deepEqual(b.slice(65), wire.slice(65), "only the fee payer's empty slot may differ"); // anything else breaks the signature
  }
  assert.ok(accepted < 1000);
});
