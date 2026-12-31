// One refusal per rule of the checklist (docs of verify.ts, groups A to E), each made by changing ONE thing in a valid payment.

import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountRole, type Instruction } from "@solana/kit";
import { ERR, SVM_ERR, SVM_NETWORKS, type FacilitatorRequest, type SolAddress } from "@allotrxyz/shared";
import {
  COMPUTE_BUDGET_PROGRAM, LIGHTHOUSE_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, addressBytes, base64ToBytes, buildMessage, bytesToBase64, encodeSigned, kitAddress, memo,
  paymentInstructions, setComputeUnitLimit, setComputeUnitPrice, tokenAccountOf, transferChecked,
} from "@allotrxyz/svm";
import { MemorySvmSettlementStore } from "../src/svm/index.ts";
import { DEVNET, MINT, NOW, PRICE, newHash, newSigner, setup } from "./svm-helpers.ts";

type World = Awaited<ReturnType<typeof setup>>;
/** /verify refuses, and /settle for the same reason, without our wallet having signed or sent anything. */
async function refused(w: World, req: FacilitatorRequest, reason: string, message?: string) {
  const v = await w.facilitator.verify(req);
  assert.deepEqual([v.isValid, v.invalidReason], [false, reason], message ?? String(v.invalidMessage));
  const s = await w.facilitator.settle(req);
  assert.deepEqual([s.success, s.errorReason, s.transaction], [false, reason, ""], message ?? String(v.invalidMessage));
  assert.equal(w.signedMessages.length, 0, "our wallet signed a refused payment");
  assert.equal(w.chain.sent.length, 0);
  assert.equal((await w.store.open()).length, 0, "a refused payment left an open record");
}
const guard = (tag: number, accounts: SolAddress[] = []): Instruction => ({
  programAddress: kitAddress(LIGHTHOUSE_PROGRAM), data: Uint8Array.from([tag, 0]), accounts: accounts.map((a) => ({ address: kitAddress(a), role: AccountRole.READONLY })),
});

test("a valid payment passes, with a seller's memo, legacy bytes or wallet guards too", async () => {
  const w = await setup();
  assert.deepEqual(await w.facilitator.verify(await w.request()), { isValid: true, payer: w.buyer.address });
  assert.equal((await w.facilitator.verify(await w.request({ requirements: { extra: { memo: "sipariş 7" } } }))).isValid, true);
  // Phantom and Solflare put guards anywhere, any number of them
  const guarded = await w.rewritten((ix) => [guard(6, [w.buyer.address]), ix[0]!, ix[1]!, guard(2), ix[2]!, guard(17), ix[3]!, guard(4)]);
  assert.equal((await w.facilitator.verify(guarded)).isValid, true);
  // More than one memo is fine unless the seller asked for a certain one
  assert.equal((await w.facilitator.verify(await w.rewritten((ix) => [...ix, memo("second")]))).isValid, true);
  // Legacy: the same message without the version byte and the (empty) list of tables
  const wire = base64ToBytes((await w.request()).paymentPayload.payload && ((await w.request()).paymentPayload.payload as never as { transaction: string }).transaction)!;
  const legacy = wire.slice(130, -1);
  assert.equal((await w.facilitator.verify(w.wrap(bytesToBase64(encodeSigned([new Uint8Array(64), await w.buyer.sign(legacy)], legacy))))).isValid, true);
  // Blockhash hints may differ between the offer the buyer took and the one of the retry
  const r = await w.request();
  r.paymentPayload.accepted = { ...r.paymentRequirements, extra: { ...r.paymentRequirements.extra, recentBlockhash: newHash(), lastValidBlockHeight: "5" } };
  assert.equal((await w.facilitator.verify(r)).isValid, true);
  assert.equal(w.signedMessages.length, 0, "verify never signs");
});

test("1. terms: version, scheme, network, token, amount and addresses", async () => {
  const w = await setup();
  const good = await w.request();
  const edit = (f: (r: FacilitatorRequest) => void) => {
    const r = structuredClone(good);
    f(r);
    return r;
  };
  const both = (o: Record<string, unknown>) => edit((r) => {
    Object.assign(r.paymentRequirements, o);
    Object.assign(r.paymentPayload.accepted, o);
  });
  await refused(w, edit((r) => ((r as { x402Version: number }).x402Version = 1)), ERR.invalidVersion);
  await refused(w, edit((r) => ((r.paymentPayload as { x402Version: number }).x402Version = 1)), ERR.invalidVersion);
  await refused(w, both({ scheme: "upto" }), SVM_ERR.unsupportedScheme);
  await refused(w, both({ network: SVM_NETWORKS.solana.caip2 }), ERR.invalidNetwork); // mainnet payment at a devnet facilitator
  await refused(w, edit((r) => (r.paymentPayload.accepted.network = SVM_NETWORKS.solana.caip2)), SVM_ERR.networkMismatch);
  await refused(w, both({ asset: SVM_NETWORKS.solana.usdc.mint }), SVM_ERR.assetNotAllowed);
  await refused(w, both({ asset: "4zmmC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" }), SVM_ERR.assetNotAllowed, "a mint that differs only in case");
  for (const amount of ["0", "-1", "1.5", "0x10", "", "010000", String(2n ** 64n), 10_000]) await refused(w, both({ amount }), ERR.invalidRequirements, `amount ${amount}`);
  for (const payTo of ["", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", w.seller.address + "1111", null]) await refused(w, both({ payTo }), ERR.invalidRequirements, `payTo ${payTo}`);
  for (const bad of [{}, null, { x402Version: 2 }, { x402Version: 2, paymentPayload: 5, paymentRequirements: {} }]) assert.equal((await w.facilitator.verify(bad as never)).isValid, false);
});

test("1. the accepted terms must equal the server's in every field", async () => {
  const w = await setup();
  const other = (await newSigner()).address;
  for (const [field, value] of Object.entries({ amount: "9999", payTo: other, asset: other, maxTimeoutSeconds: 61 })) {
    const r = await w.request();
    r.paymentPayload.accepted = { ...r.paymentRequirements, [field]: value };
    await refused(w, r, SVM_ERR.acceptedMismatch, field);
  }
  for (const extra of [{ memo: "x" }, { feePayer: other }, { transactionVersions: [0, 1] }, { note: { a: 1 } }]) {
    const r = await w.request();
    r.paymentPayload.accepted = { ...r.paymentRequirements, extra: { ...r.paymentRequirements.extra, ...extra } };
    await refused(w, r, SVM_ERR.acceptedMismatch, JSON.stringify(extra));
  }
});

test("1. the offer must name our wallet as fee payer", async () => {
  const w = await setup();
  await refused(w, await w.request({ requirements: { extra: { feePayer: undefined } } }), SVM_ERR.missingFeePayer);
  await refused(w, await w.request({ requirements: { extra: { feePayer: (await newSigner()).address } } }), SVM_ERR.feePayerNotManaged);
});

test("2. the transaction must decode, be version 0 (or legacy), fit into 1,232 bytes and end where it ends", async () => {
  const w = await setup();
  const good = base64ToBytes(((await w.request()).paymentPayload.payload as never as { transaction: string }).transaction)!;
  const as = (b: Uint8Array) => w.wrap(bytesToBase64(b));
  for (const t of [undefined, "", "not base64!", 5, bytesToBase64(good).replace(/=*$/, " ")]) await refused(w, w.wrap(t as string), SVM_ERR.badPayload, String(t).slice(0, 20));
  await refused(w, as(good.slice(0, -5)), SVM_ERR.notDecodable);
  await refused(w, as(Uint8Array.from([...good, 0])), SVM_ERR.notDecodable);
  const v1 = good.slice();
  v1[129] = 0x81;
  await refused(w, as(v1), SVM_ERR.unsupportedVersion);
  await refused(w, as(Uint8Array.from([0x81, ...good])), SVM_ERR.unsupportedVersion);
  await refused(w, await w.rewritten((ix) => [...ix, ...[1, 2, 3, 4].map((n) => memo(String(n).repeat(256)))]), SVM_ERR.tooLarge);
  await refused(w, await w.request({ requirements: { extra: { transactionVersions: [1] } } }), ERR.invalidRequirements);
  await refused(w, await w.request({ requirements: { extra: { paymentFlow: "escrow" } } }), ERR.invalidRequirements);
  assert.equal((await w.facilitator.verify(await w.request({ requirements: { extra: { paymentFlow: "upfront" } } }))).isValid, true);
});

test("3. address lookup tables are refused", async () => {
  const w = await setup();
  const good = base64ToBytes(((await w.request()).paymentPayload.payload as never as { transaction: string }).transaction)!;
  const message = Uint8Array.from([...good.slice(129, -1), 1, ...addressBytes((await newSigner()).address), 1, 0, 0]);
  await refused(w, w.wrap(bytesToBase64(encodeSigned([new Uint8Array(64), await w.buyer.sign(message)], message))), SVM_ERR.lookupTables);
});

test("4. exactly two signers: our wallet first, the buyer second, with a valid signature", async () => {
  const w = await setup();
  const third = await newSigner();
  // A third signer
  const t = w.terms();
  const m3 = buildMessage({ ...t, instructions: [...(await paymentInstructions(w.buyer.address, t)), { ...memo("x"), accounts: [{ address: kitAddress(third.address), role: AccountRole.READONLY_SIGNER }] }] });
  await refused(w, w.wrap(bytesToBase64(encodeSigned([new Uint8Array(64), await w.buyer.sign(m3), await third.sign(m3)], m3))), SVM_ERR.signerCount);
  // Only one: the buyer pays their own fee
  const own = buildMessage({ ...t, feePayer: w.buyer.address, instructions: await paymentInstructions(w.buyer.address, t) });
  await refused(w, w.wrap(bytesToBase64(encodeSigned([await w.buyer.sign(own)], own))), SVM_ERR.signerCount);
  // Somebody else is the fee payer
  await refused(w, await w.request({ terms: { feePayer: third.address } }), SVM_ERR.feePayerMismatch);
  // The buyer didn't sign, signed something else, or somebody else signed
  const good = base64ToBytes(((await w.request()).paymentPayload.payload as never as { transaction: string }).transaction)!;
  const message = good.slice(129);
  for (const sig of [new Uint8Array(64), await w.buyer.sign(message.slice(1)), await third.sign(message)]) await refused(w, w.wrap(bytesToBase64(encodeSigned([new Uint8Array(64), sig], message))), SVM_ERR.badSignature);
  // One changed bit in a signed message (another blockhash)
  const flipped = message.slice();
  flipped[4 + 1 + message[4]! * 32]! ^= 1;
  await refused(w, w.wrap(bytesToBase64(encodeSigned([new Uint8Array(64), good.slice(65, 129)], flipped))), SVM_ERR.badSignature);
});

test("5. our wallet in ANY instruction is refused: as an account, an owner, a program, inside a guard or a memo", async () => {
  const w = await setup();
  const us = w.feePayer.address;
  const at = (role: AccountRole) => [{ address: kitAddress(us), role }];
  const cases: Record<string, (ix: Instruction[]) => Instruction[]> = {
    "SOL sent from our wallet": (ix) => [...ix, { programAddress: kitAddress(SYSTEM_PROGRAM), accounts: [...at(AccountRole.WRITABLE_SIGNER), { address: kitAddress(w.buyer.address), role: AccountRole.WRITABLE }], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }],
    "memo signed by our wallet": (ix) => [ix[0]!, ix[1]!, ix[2]!, { ...ix[3]!, accounts: at(AccountRole.READONLY_SIGNER) }],
    "guard over our wallet": (ix) => [...ix, guard(6, [us])],
    "compute budget with our wallet": (ix) => [{ ...ix[0]!, accounts: at(AccountRole.READONLY) }, ...ix.slice(1)],
  };
  for (const [name, edit] of Object.entries(cases)) await refused(w, await w.rewritten((ix) => edit(ix)), SVM_ERR.feePayerInInstruction, name);
  // Our own USDC as the source, with us as the owner: the payment our signature would make valid
  const ours = await w.chain.open(us, 1_000_000n);
  await refused(w, await w.rewritten((ix) => ix.map((x, i) => (i === 2 ? { ...x, accounts: [{ address: kitAddress(ours), role: AccountRole.WRITABLE }, ...x.accounts!.slice(1, 3), { address: kitAddress(us), role: AccountRole.READONLY_SIGNER }] } : i === 3 ? { ...x, accounts: [{ address: kitAddress(w.buyer.address), role: AccountRole.READONLY_SIGNER }] } : x))), SVM_ERR.feePayerInInstruction, "transfer from our own account");
});

test("6. only the four known programs, limit → price → transfer → memo, and only Lighthouse assertions", async () => {
  const w = await setup();
  const buyer = { address: kitAddress(w.buyer.address), role: AccountRole.WRITABLE_SIGNER };
  const strange: Record<string, Instruction> = {
    "system transfer": { programAddress: kitAddress(SYSTEM_PROGRAM), accounts: [buyer, { address: kitAddress(w.seller.address), role: AccountRole.WRITABLE }], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) },
    "token approve": { programAddress: kitAddress(TOKEN_PROGRAM), accounts: [{ address: kitAddress(w.buyerAccount), role: AccountRole.WRITABLE }, { address: kitAddress(w.seller.address), role: AccountRole.READONLY }, buyer], data: Uint8Array.from([4, 1, 0, 0, 0, 0, 0, 0, 0]) },
    "heap size": { programAddress: kitAddress(COMPUTE_BUDGET_PROGRAM), data: Uint8Array.from([1, 0, 0, 1, 0]) },
    "unknown program": { programAddress: kitAddress((await newSigner()).address), data: new Uint8Array(1) },
  };
  for (const [name, x] of Object.entries(strange)) for (const front of [true, false]) await refused(w, await w.rewritten((ix) => (front ? [x, ...ix] : [...ix, x])), SVM_ERR.unknownInstruction, name);
  for (const order of [[1, 0, 2, 3], [0, 2, 1, 3], [2, 0, 1, 3], [0, 1, 3, 2], [3, 0, 1, 2]]) await refused(w, await w.rewritten((ix) => order.map((i) => ix[i]!)), SVM_ERR.instructionOrder, order.join());
  for (const twice of [0, 1]) await refused(w, await w.rewritten((ix) => [ix[0]!, ix[1]!, ix[2]!, ix[3]!, ix[twice]!]), SVM_ERR.instructionOrder, `twice: ${twice}`);
  for (const tag of [0, 1, 18, 255]) await refused(w, await w.rewritten((ix) => [...ix, guard(tag)]), SVM_ERR.badLighthouse, `Lighthouse ${tag}`);
});

test("7. compute limit and price are required and capped", async () => {
  const w = await setup();
  await refused(w, await w.rewritten((ix) => ix.slice(1)), SVM_ERR.computeLimitInstruction);
  await refused(w, await w.rewritten((ix) => [ix[0]!, ...ix.slice(2)]), SVM_ERR.computePriceInstruction);
  const at = (units: number, price: bigint) => w.rewritten((ix) => [setComputeUnitLimit(units), setComputeUnitPrice(price), ...ix.slice(2)]);
  await refused(w, await at(60_001, 1n), SVM_ERR.computeLimitTooHigh);
  await refused(w, await at(20_000, 100_001n), SVM_ERR.computePriceTooHigh);
  await refused(w, await at(20_000, 2n ** 64n - 1n), SVM_ERR.computePriceTooHigh);
  assert.equal((await w.facilitator.verify(await at(60_000, 100_000n))).isValid, true); // the limits themselves are fine
  await refused(w, await w.rewritten((ix) => [{ ...ix[0]!, data: Uint8Array.from([...ix[0]!.data!, 0]) }, ...ix.slice(1)]), SVM_ERR.computeLimitInstruction, "extra byte");
});

test("8. exactly one transfer: USDC, the exact price, to payTo's own USDC account", async () => {
  const w = await setup();
  const signedMemo = { ...memo("x"), accounts: [{ address: kitAddress(w.buyer.address), role: AccountRole.READONLY_SIGNER }] };
  await refused(w, await w.rewritten((ix) => [ix[0]!, ix[1]!, signedMemo]), SVM_ERR.noTransfer);
  await refused(w, await w.rewritten((ix) => [ix[0]!, ix[1]!, ix[2]!, ix[2]!, ix[3]!]), SVM_ERR.instructionOrder, "two transfers");
  await refused(w, await w.request({ terms: { amount: PRICE - 1n } }), SVM_ERR.amountMismatch, "one unit less");
  await refused(w, await w.request({ terms: { amount: PRICE + 1n } }), SVM_ERR.amountMismatch, "one unit more");
  await refused(w, await w.request({ terms: { mint: SVM_NETWORKS.solana.usdc.mint } }), SVM_ERR.mintMismatch);
  await refused(w, await w.request({ terms: { decimals: 5 } }), SVM_ERR.mintMismatch);
  const thief = await newSigner();
  await w.chain.open(thief.address, 0n);
  await refused(w, await w.request({ terms: { payTo: thief.address } }), SVM_ERR.recipientMismatch);
  // To the wallet itself instead of its token account
  await refused(w, await w.rewritten((ix) => ix.map((x, i) => (i === 2 ? { ...x, accounts: x.accounts!.map((a, j) => (j === 2 ? { ...a, address: kitAddress(w.seller.address) } : a)) } : x))), SVM_ERR.recipientMismatch);
  // Token-2022's transfer has the same bytes in another program
  await refused(w, await w.rewritten((ix) => ix.map((x, i) => (i === 2 ? { ...x, programAddress: kitAddress(TOKEN_2022_PROGRAM) } : x))), SVM_ERR.unknownInstruction);
  // The old Transfer (without mint and decimals)
  await refused(w, await w.rewritten((ix) => ix.map((x, i) => (i === 2 ? { ...x, data: Uint8Array.from([3, ...x.data!.slice(1, 9)]) } : x))), SVM_ERR.unknownInstruction);
});

test("9. the money must come from the signer's own account, not one they're only a delegate of", async () => {
  const w = await setup();
  const victim = await newSigner();
  const theirs = await w.chain.open(victim.address, 1_000_000n);
  const destination = await tokenAccountOf(w.seller.address, MINT);
  await refused(w, await w.rewritten((ix) => [ix[0]!, ix[1]!, transferChecked({ source: theirs, mint: MINT, destination, owner: w.buyer.address, amount: PRICE, decimals: 6 }), ix[3]!]), SVM_ERR.sourceMismatch);
  // The buyer signs, but the transfer names somebody else as the owner
  const signedMemo = { ...memo("x"), accounts: [{ address: kitAddress(w.buyer.address), role: AccountRole.READONLY_SIGNER }] };
  const named = (x: Instruction) => ({ ...x, accounts: x.accounts!.map((a, i) => (i === 3 ? { address: kitAddress(victim.address), role: AccountRole.READONLY } : a)) });
  await refused(w, await w.rewritten((ix) => [ix[0]!, ix[1]!, named(ix[2]!), signedMemo]), SVM_ERR.sourceMismatch);
});

test("10. a memo is required, and the seller's own one must be there exactly once, byte for byte", async () => {
  const w = await setup();
  await refused(w, await w.rewritten((ix) => ix.slice(0, 3)), SVM_ERR.memoCount);
  const want = { requirements: { extra: { memo: "Order-7" } } };
  await refused(w, await w.request({ ...want, terms: { memo: "order-7" } }), SVM_ERR.memoMismatch);
  await refused(w, await w.request({ ...want, terms: { memo: "Order-7 " } }), SVM_ERR.memoMismatch);
  await refused(w, await w.rewritten((ix) => [...ix, memo("Order-7")], { ...want, terms: { memo: "Order-7" } }), SVM_ERR.memoCount);
  for (const m of ["", "x".repeat(257), "ü".repeat(129), 7, null]) await refused(w, await w.request({ requirements: { extra: { memo: m } }, terms: { memo: "x" } }), ERR.invalidRequirements, `memo ${String(m).slice(0, 5)}`);
});

test("11. split payments and sponsored token accounts are refused", async () => {
  const w = await setup();
  await refused(w, await w.request({ requirements: { extra: { splits: [{ payTo: w.seller.address, amount: "1" }] } } }), SVM_ERR.splitCountExceeded);
  for (const splits of [[], {}, "x", null]) await refused(w, await w.request({ requirements: { extra: { splits } } }), SVM_ERR.splitsInvalid);
  for (const v of [true, "false", 1]) await refused(w, await w.request({ requirements: { extra: { ataCreationRequired: v } } }), SVM_ERR.ataCreationNotAuthorized);
  assert.equal((await w.facilitator.verify(await w.request({ requirements: { extra: { ataCreationRequired: false } } }))).isValid, true);
});

test("12. our own wallets neither pay nor get paid; sanctioned wallets aren't served, and an unreadable list isn't 'clean'", async () => {
  const mine = await newSigner();
  const w = await setup({ ownWallets: [mine.address] });
  await w.chain.open(mine.address, 1_000_000n);
  await refused(w, await w.request({ buyer: mine }), SVM_ERR.payerNotAllowed);
  await refused(w, await w.request({ requirements: { payTo: mine.address }, terms: { payTo: mine.address } }), ERR.invalidRequirements);
  await refused(w, await w.request({ requirements: { payTo: w.feePayer.address }, terms: { payTo: w.feePayer.address } }), ERR.invalidRequirements);

  const listed = new Set<string>();
  const s = await setup({ sanctioned: async (a) => listed.has(a) });
  assert.equal((await s.facilitator.verify(await s.request())).isValid, true);
  for (const who of [s.buyer.address, s.seller.address]) {
    listed.add(who);
    await refused(s, await s.request(), ERR.addressNotAllowed);
    listed.clear();
  }
  const broken = await setup({ sanctioned: async () => Promise.reject(new Error("list unavailable")) });
  await assert.rejects(broken.facilitator.verify(await broken.request()));
  const res = await broken.facilitator.settle(await broken.request());
  assert.deepEqual([res.success, res.errorReason, broken.chain.sent.length], [false, ERR.unexpectedSettle, 0]);
});

test("13. the chain: both token accounts, balance and blockhash", async () => {
  const w = await setup();
  const seller = w.chain.accounts.get(w.sellerAccount)!;
  const buyer = w.chain.accounts.get(w.buyerAccount)!;
  assert.ok(seller !== "other" && buyer !== "other");
  const other = (await newSigner()).address;

  w.chain.accounts.delete(w.sellerAccount);
  await refused(w, await w.request(), SVM_ERR.recipientAtaMissing);
  for (const bad of ["other" as const, { ...seller, frozen: true }, { ...seller, owner: other }, { ...seller, mint: other }]) {
    w.chain.accounts.set(w.sellerAccount, bad);
    await refused(w, await w.request(), SVM_ERR.accountUnusable);
  }
  w.chain.accounts.set(w.sellerAccount, seller);

  w.chain.accounts.delete(w.buyerAccount);
  await refused(w, await w.request(), ERR.insufficientFunds);
  for (const bad of ["other" as const, { ...buyer, frozen: true }, { ...buyer, owner: other }]) {
    w.chain.accounts.set(w.buyerAccount, bad);
    await refused(w, await w.request(), SVM_ERR.accountUnusable);
  }
  w.chain.accounts.set(w.buyerAccount, { ...buyer, amount: PRICE - 1n });
  await refused(w, await w.request(), ERR.insufficientFunds);
  w.chain.accounts.set(w.buyerAccount, { ...buyer, amount: PRICE });
  assert.equal((await w.facilitator.verify(await w.request())).isValid, true);

  await refused(w, await w.request({ terms: { recentBlockhash: newHash() } }), SVM_ERR.blockhashExpired, "a blockhash the chain never made");
  await refused(w, await w.request({ terms: { recentBlockhash: w.chain.newBlockhash(151n) } }), SVM_ERR.blockhashExpired, "too old");
  assert.equal((await w.facilitator.verify(await w.request({ terms: { recentBlockhash: w.chain.newBlockhash(150n) } }))).isValid, true);
  w.chain.simulation = { ok: true }; // even if the simulating node hasn't noticed yet
  await refused(w, await w.request({ terms: { recentBlockhash: w.chain.newBlockhash(151n) } }), SVM_ERR.blockhashExpired);
});

test("14. the simulation must succeed; our own empty wallet isn't blamed on the buyer", async () => {
  const w = await setup();
  w.chain.simulation = { ok: false, kind: "failed", message: '{"InstructionError":[4,{"Custom":6400}]}' };
  await refused(w, await w.request(), SVM_ERR.simulationFailed);
  w.chain.simulation = { ok: false, kind: "blockhash", message: "BlockhashNotFound" };
  await refused(w, await w.request(), SVM_ERR.blockhashExpired);
  w.chain.simulation = { ok: false, kind: "fee_payer_funds", message: "InsufficientFundsForFee" };
  await refused(w, await w.request(), SVM_ERR.facilitatorNoSol);
});

test("three payments that failed on-chain within an hour: the wallet isn't served for a day", async () => {
  const w = await setup();
  const store = w.store as MemorySvmSettlementStore;
  const failure = (n: number, at: number, reason: string = SVM_ERR.txFailed) =>
    store.records.set(`f${n}`, { key: `f${n}`, network: DEVNET.caip2, payer: w.buyer.address, payTo: w.seller.address, asset: MINT, amount: "1", status: "failed", claim: n, errorReason: reason, updatedAt: at });
  failure(1, NOW - 3000);
  failure(2, NOW - 2000);
  failure(3, NOW - 10, SVM_ERR.blockhashExpired); // an expired payment cost us nothing: it doesn't count
  assert.equal((await w.facilitator.verify(await w.request())).isValid, true);
  failure(3, NOW - 10);
  await refused(w, await w.request(), SVM_ERR.payerNotAllowed);
  w.clock.now = NOW - 10 + 86_399;
  await refused(w, await w.request(), SVM_ERR.payerNotAllowed);
  w.clock.now = NOW - 10 + 86_400;
  assert.equal((await w.facilitator.verify(await w.request())).isValid, true);
  // Three spread over more than an hour don't block
  w.clock.now = NOW;
  failure(1, NOW - 3700);
  failure(3, NOW - 10);
  assert.equal((await w.facilitator.verify(await w.request())).isValid, true);
});

test("addresses that differ only in case are different: a payment to one never counts for the other", async () => {
  // Find a real pair: flip the case of one letter so that both are valid 32-byte addresses.
  const w = await setup();
  const text: string = w.seller.address;
  const twin = [...text].map((c, i) => text.slice(0, i) + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + text.slice(i + 1))
    .find((t) => t !== text && !/[0OIl]/.test(t) && (() => { try { return addressBytes(t as SolAddress).length === 32; } catch { return false; } })()) as SolAddress;
  assert.ok(twin && twin.toString().toLowerCase === String.prototype.toLowerCase);
  assert.notEqual(await tokenAccountOf(twin, MINT), w.sellerAccount);
  await refused(w, await w.request({ requirements: { payTo: twin } }), SVM_ERR.recipientMismatch);
  await refused(w, await w.request({ requirements: { payTo: twin }, terms: { payTo: twin } }), SVM_ERR.recipientAtaMissing); // the twin has no account
  const a = await w.request();
  a.paymentPayload.accepted = { ...a.paymentRequirements, payTo: twin };
  await refused(w, a, SVM_ERR.acceptedMismatch);
});
