// The decoder: reads what kit writes, refuses everything that isn't exactly one well-formed transaction, never crashes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import {
  LIGHTHOUSE_PROGRAM, SvmDecodeError, base64ToBytes, buildMessage, bytesToBase64, decodeTransaction, encodeSigned, kitAddress, memo, messageHash, parseInstruction,
  paymentInstructions, setComputeUnitLimit, solAddress, verifySignature, type DecodedTransaction,
} from "../src/index.ts";
import { payment, random } from "./helpers.ts";

const problem = (bytes: Uint8Array) => {
  try {
    decodeTransaction(bytes);
    return null;
  } catch (e) {
    assert.ok(e instanceof SvmDecodeError, `not a decode error: ${e}`);
    return e.problem;
  }
};

/** What kit (the chain's own codec library) makes of the same bytes; null if it refuses them or leaves some unread. */
function byKit(bytes: Uint8Array) {
  try {
    const [tx, end] = getTransactionDecoder().read(bytes, 0);
    const [m, mEnd] = getCompiledTransactionMessageDecoder().read(tx.messageBytes, 0);
    if (end !== bytes.length || mEnd !== tx.messageBytes.length || m.version === 1) return null;
    return { tx, m };
  } catch {
    return null;
  }
}

function assertSameAsKit(d: DecodedTransaction, bytes: Uint8Array) {
  const k = byKit(bytes);
  assert.ok(k, "we accept what kit refuses");
  const { m, tx } = k;
  assert.equal(d.version, m.version);
  assert.deepEqual(d.accounts.map(String), m.staticAccounts.map(String));
  assert.deepEqual([d.signers, d.readonlySigners, d.readonlyOthers], [m.header.numSignerAccounts, m.header.numReadonlySignerAccounts, m.header.numReadonlyNonSignerAccounts]);
  assert.equal(d.recentBlockhash, m.lifetimeToken);
  assert.deepEqual(d.message, new Uint8Array(tx.messageBytes));
  assert.deepEqual(Object.keys(tx.signatures), d.accounts.slice(0, d.signers).map(String));
  const tables = "addressTableLookups" in m ? (m.addressTableLookups ?? []) : [];
  assert.equal(d.lookupTables, tables.length);
  if (!d.lookupTables)
    assert.deepEqual(
      d.instructions.map((i) => ({ p: String(i.program), a: i.accounts.map(String), d: [...i.data] })),
      m.instructions.map((i) => ({ p: String(m.staticAccounts[i.programAddressIndex]), a: (i.accountIndices ?? []).map((x) => String(m.staticAccounts[x])), d: [...(i.data ?? [])] })),
    );
}

test("a payment decodes to what was built, exactly as kit reads it", async () => {
  const p = await payment({ memo: "order 7" });
  const bytes = base64ToBytes(p.transaction)!;
  const d = decodeTransaction(bytes);
  assertSameAsKit(d, bytes);
  assert.equal(d.version, 0);
  assert.deepEqual(d.accounts.slice(0, 2), [p.feePayer.address, p.buyer.address]);
  assert.equal(d.signers, 2);
  assert.deepEqual(d.signatures[0], new Uint8Array(64));
  assert.equal(await verifySignature(p.buyer.address, d.signatures[1]!, d.message), true);
  assert.equal(d.recentBlockhash, p.terms.recentBlockhash);
  const kinds = d.instructions.map(parseInstruction);
  assert.deepEqual(kinds.map((k) => k.kind), ["computeLimit", "computePrice", "transfer", "memo"]);
  assert.ok(kinds[2]!.kind === "transfer" && kinds[2]!.amount === 1_000n && kinds[2]!.decimals === 6 && kinds[2]!.authority === p.buyer.address);
  // Signing over the decoded message gives the same transaction with the empty slot filled.
  const ours = await p.feePayer.sign(d.message);
  const signed = decodeTransaction(encodeSigned([ours, d.signatures[1]!], d.message));
  assert.deepEqual(signed.message, d.message);
  assert.equal(await messageHash(signed.message), await messageHash(d.message));
});

test("every shortened or lengthened transaction is refused", async () => {
  const bytes = base64ToBytes((await payment()).transaction)!;
  for (let n = 0; n < bytes.length; n++) assert.ok(problem(bytes.slice(0, n)), `accepted the first ${n} bytes`);
  assert.equal(problem(Uint8Array.from([...bytes, 0])), "malformed");
  assert.equal(problem(Uint8Array.from([...bytes, ...bytes])), "malformed");
});

test("size and version: more than 1,232 bytes, version 1 and unknown versions are refused as such", async () => {
  const p = await payment();
  const instructions = [...(await paymentInstructions(p.buyer.address, p.terms)), memo("x".repeat(256)), memo("y".repeat(256)), memo("z".repeat(150))];
  const sign = async (m: Uint8Array) => encodeSigned([new Uint8Array(64), await p.buyer.sign(m)], m);
  const fits = await sign(buildMessage({ ...p.terms, instructions }));
  assert.ok(fits.length <= 1232 && problem(fits) === null, `${fits.length}`);
  const over = await sign(buildMessage({ ...p.terms, instructions: [...instructions, memo("w".repeat(1232 - fits.length - 2))] }));
  assert.equal(over.length, 1233);
  assert.equal(problem(over), "size");

  const bytes = base64ToBytes(p.transaction)!;
  for (const v of [1, 2, 127]) {
    const b = bytes.slice();
    b[1 + 128] = 0x80 | v;
    assert.equal(problem(b), "version", String(v));
  }
  // A version 1 transaction puts its message first (0x81 …), whatever follows and however long it is.
  for (const n of [1, 200, 4096]) assert.equal(problem(Uint8Array.from([0x81, ...new Uint8Array(n)])), "version");
});

test("counts must be in their shortest form, and no account may be listed twice", async () => {
  const bytes = base64ToBytes((await payment()).transaction)!;
  assert.equal(problem(Uint8Array.from([0x82, 0x00, ...bytes.slice(1)])), "version"); // a long form here is read as "version 1 or later"
  const accountsAt = 1 + 128 + 1 + 3;
  const count = bytes[accountsAt]!;
  assert.equal(problem(Uint8Array.from([...bytes.slice(0, accountsAt), 0x80 | count, 0x00, ...bytes.slice(accountsAt + 1)])), "malformed");
  const twice = bytes.slice();
  twice.set(bytes.slice(accountsAt + 1, accountsAt + 33), accountsAt + 1 + 3 * 32);
  assert.equal(problem(twice), "malformed");
});

test("fuzz: random and mutated bytes never crash the decoder, and it never disagrees with kit", async () => {
  const seeds = [];
  for (let i = 0; i < 4; i++) {
    const p = await payment();
    const guard = { programAddress: kitAddress(LIGHTHOUSE_PROGRAM), data: Uint8Array.from([6, 1, 2, 3]) };
    const m = buildMessage({ ...p.terms, instructions: [...(await paymentInstructions(p.buyer.address, p.terms)), ...(i % 2 ? [guard] : [])] });
    seeds.push(encodeSigned([new Uint8Array(64), await p.buyer.sign(m)], m));
  }
  // One legacy and one with a lookup table, made by hand.
  const v0 = seeds[0]!;
  seeds.push(Uint8Array.from([...v0.slice(0, 129), ...v0.slice(130, -1)]));
  seeds.push(Uint8Array.from([...v0.slice(0, -1), 1, ...new Uint8Array(32).fill(7), 1, 0, 1, 1]));
  for (const s of seeds) assertSameAsKit(decodeTransaction(s), s);

  // More rounds or another start: SVM_FUZZ_ROUNDS, SVM_FUZZ_SEED.
  const rounds = Number(process.env.SVM_FUZZ_ROUNDS ?? 3_000);
  const r = random(Number(process.env.SVM_FUZZ_SEED ?? 20261227));
  let accepted = 0;
  for (let i = 0; i < rounds; i++) {
    let b: Uint8Array;
    if (i % 8 === 0) b = r.bytes(r.int(400));
    else {
      b = seeds[r.int(seeds.length)]!.slice();
      const edits = 1 + r.int(3);
      for (let e = 0; e < edits; e++) {
        const at = 128 + r.int(b.length - 128); // the message: changes in the signatures say nothing about the decoder
        const kind = r.int(4);
        if (kind === 0) b[at] = r.int(256);
        else if (kind === 1) b[at]! ^= 1 << r.int(8);
        else if (kind === 2) b = Uint8Array.from([...b.slice(0, at), ...r.bytes(1 + r.int(4)), ...b.slice(at)]);
        else b = Uint8Array.from([...b.slice(0, at), ...b.slice(at + 1 + r.int(4))]);
      }
    }
    if (problem(b) === null) {
      accepted++;
      assertSameAsKit(decodeTransaction(b), b);
    }
  }
  assert.ok(accepted > rounds / 40, `only ${accepted} mutated transactions were still well-formed`);
});

test("base64: one text per byte string", () => {
  assert.deepEqual(base64ToBytes("AQID"), Uint8Array.from([1, 2, 3]));
  assert.equal(bytesToBase64(Uint8Array.from([255, 254])), "//4=");
  for (const bad of ["", "AQI", "AQID ", "AQ\nID", "__4=", "//5=", "A===", "AQID=", null, 7, {}]) assert.equal(base64ToBytes(bad), null, String(bad));
});

test("builders refuse what doesn't fit", () => {
  const a = solAddress("11111111111111111111111111111111");
  assert.throws(() => setComputeUnitLimit(2 ** 32));
  assert.throws(() => memo("ü".repeat(129)));
  assert.throws(() => memo(""));
  void a;
});
