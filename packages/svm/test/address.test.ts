import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddressFromPublicKey, generateKeyPair } from "@solana/kit";
import { SVM_NETWORKS, type SolAddress } from "@allotrxyz/shared";
import { addressBytes, addressFromBytes, base58Decode, base58Encode, isSolAddress, messageHash, signerFromSecretKey, solAddress, tokenAccountOf, verifySignature } from "../src/index.ts";
import { newSigner } from "./helpers.ts";

const USDC = SVM_NETWORKS.solana.usdc.mint;

test("addresses: exact case only; changing the case of one letter is another address or none", () => {
  assert.equal(solAddress(USDC), USDC);
  assert.deepEqual(addressFromBytes(addressBytes(USDC)), USDC);
  // Case-changing methods don't exist on the type; through a plain string they'd give something else.
  // @ts-expect-error toLowerCase is `never` on SolAddress
  const lower = () => USDC.toLowerCase();
  void lower;
  const plain: string = USDC;
  assert.ok(!isSolAddress(plain.toLowerCase())); // "l" isn't in the alphabet
  const flipped = plain.replace("EPj", "EPJ");
  assert.ok(isSolAddress(flipped));
  assert.notDeepEqual(addressBytes(flipped), addressBytes(USDC));
});

test("addresses: anything that isn't base58 of 32 bytes is refused", () => {
  for (const v of ["", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", USDC + "1", USDC.slice(4), ` ${USDC}`, `${USDC}\n`, USDC.replace("E", "0"), null, 5, {}]) {
    assert.equal(isSolAddress(v), false, String(v));
    assert.throws(() => solAddress(v as string));
  }
  // An EVM address doesn't fit the type either.
  // @ts-expect-error a plain string isn't a SolAddress
  const a: SolAddress = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  void a;
});

test("base58: leading zero bytes survive, bad characters throw", () => {
  const bytes = Uint8Array.from([0, 0, 1, 2, 255]);
  assert.equal(base58Encode(bytes), "11" + base58Encode(bytes.slice(2)));
  assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  assert.throws(() => base58Decode("0OIl"));
});

test("token account derivation matches an account read from the chain", async () => {
  // Two owners and their USDC accounts from mainnet transactions of 2026-12-27.
  assert.equal(await tokenAccountOf(solAddress("ARu4n5mFdZogZAravu7CcizaojWnS6oqka37gdLT5SZn"), USDC), "8XrtGP8RG33AnrN2yJ6H3gnXPNQ3dYXKqM72bpzhcsd6");
  assert.equal(await tokenAccountOf(solAddress("AiJ7TsxUDXD6U1fZksDRPWerncTcT8YdzKc26HvM7xqk"), USDC), "7v87sB924hEyqDxddcRP8XjqXKY1m7LLS45wfZqg4Mv");
});

test("secret keys: base58 of 64 bytes whose halves belong together; errors don't repeat the text", async () => {
  const pair = await generateKeyPair(true);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const secret = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).slice(-32);
  const text = base58Encode(Uint8Array.from([...secret, ...pub]));
  const s = await signerFromSecretKey(` ${text}\n`);
  assert.equal(s.address, await getAddressFromPublicKey(pair.publicKey));
  const wrongHalf = base58Encode(Uint8Array.from([...secret, ...addressBytes((await newSigner()).address)]));
  for (const bad of ["", "abc", "0x" + "ab".repeat(32), base58Encode(secret), wrongHalf]) {
    const e = await signerFromSecretKey(bad).then(() => null, (x: Error) => x);
    assert.ok(e, bad.slice(0, 4));
    assert.ok(!bad || !e.message.includes(bad));
    assert.equal(e.cause, undefined);
  }
});

test("signatures: valid only for the exact message and signer; garbage is false, not an error", async () => {
  const [a, b] = [await newSigner(), await newSigner()];
  const m = new TextEncoder().encode("message");
  const sig = await a.sign(m);
  assert.equal(await verifySignature(a.address, sig, m), true);
  assert.equal(await verifySignature(b.address, sig, m), false);
  assert.equal(await verifySignature(a.address, sig, m.slice(1)), false);
  assert.equal(await verifySignature(a.address, new Uint8Array(64), m), false);
  assert.equal(await verifySignature(a.address, sig.slice(1), m), false);
  assert.equal(await verifySignature(solAddress("11111111111111111111111111111111"), new Uint8Array(64), m), false);
  assert.match(await messageHash(m), /^[0-9a-f]{64}$/);
  assert.notEqual(await messageHash(m), await messageHash(m.slice(1)));
});
