// /verify rules: each test plays out an attack or error scenario.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSignature, serializeSignature, toHex } from "viem";
import { ERR } from "@allotrxyz/shared";
import { verify } from "../src/verify.ts";
import { FakeChain, NOW, fixture, networks, now } from "./helpers.ts";

const deps = (chain = new FakeChain()) => ({ chain, networks, now });

test("a valid check is accepted and the payer is returned", async () => {
  const f = fixture();
  const res = await verify(await f.request(), deps());
  assert.deepEqual(res, { isValid: true, payer: f.payer.address });
});

// ── A. Terms and format ───────────────────────────────────────────────────

test("a v1 request is rejected", async () => {
  const req = await fixture().request();
  const res = await verify({ ...req, x402Version: 1 as 2 }, deps());
  assert.equal(res.invalidReason, ERR.invalidVersion);
});

test("an unknown scheme is rejected", async () => {
  const res = await verify(await fixture().request({ requirements: { scheme: "upto" } }), deps());
  assert.equal(res.invalidReason, ERR.unsupportedScheme);
});

test("an unsupported network is rejected", async () => {
  const res = await verify(await fixture().request({ requirements: { network: "eip155:1" } }), deps());
  assert.equal(res.invalidReason, ERR.invalidNetwork);
});

test("a network named like an Object method ('toString', '__proto__') is an unsupported network, not a crash", async () => {
  for (const network of ["toString", "__proto__", "constructor"]) {
    const res = await verify(await fixture().request({ requirements: { network } }), deps());
    assert.equal(res.invalidReason, ERR.invalidNetwork, network);
  }
});

test("authorization fields that aren't strings are a malformed payload, not a crash", async () => {
  const req = await fixture().request();
  const au = req.paymentPayload.payload.authorization as unknown as Record<string, unknown>;
  const res = await verify({ ...req, paymentPayload: { ...req.paymentPayload, payload: { ...req.paymentPayload.payload, authorization: { ...au, value: 5 } as never } } }, deps());
  assert.equal(res.invalidReason, ERR.badEvmPayload);
});

test("rejected without EIP-712 domain info (extra.name/version)", async () => {
  const res = await verify(await fixture().request({ requirements: { extra: {} } }), deps());
  assert.equal(res.invalidReason, ERR.missingDomain);
});

test("only payment flows we can serve: escrow and unknown ones are rejected, not ignored", async () => {
  const withFlow = async (paymentFlow: unknown) =>
    verify(await fixture().request({ requirements: { extra: { name: "USDC", version: "2", paymentFlow: paymentFlow as "upfront" } } }), deps());
  for (const good of [undefined, null, "authorization", "upfront"]) assert.equal((await withFlow(good)).isValid, true, String(good));
  for (const bad of ["escrow", "something-new", "", 1, {}]) assert.equal((await withFlow(bad)).invalidReason, ERR.invalidRequirements, String(bad));
});

test("rejected if the terms the client accepted differ from the server's", async () => {
  const req = await fixture().request();
  req.paymentPayload.accepted.amount = "1"; // the client said "I'll settle for 1 unit"
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.acceptedMismatch);
});

test("a signature longer than 65 bytes (smart wallet) is rejected", async () => {
  const req = await fixture().request();
  req.paymentPayload.payload.signature = `${req.paymentPayload.payload.signature}00`;
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.unsupportedSignature);
});

// ── B. Contents of the check ──────────────────────────────────────────────

test("a check whose recipient isn't payTo is rejected", async () => {
  const f = fixture();
  const res = await verify(await f.request({ auth: { to: f.payer.address } }), deps());
  assert.equal(res.invalidReason, ERR.recipientMismatch);
});

test("rejected unless the amount is exactly equal (more is rejected too)", async () => {
  const res = await verify(await fixture().request({ auth: { value: "20000" } }), deps());
  assert.equal(res.invalidReason, ERR.valueMismatch);
});

test("a check with less than 6 seconds left is rejected", async () => {
  const res = await verify(await fixture().request({ auth: { validBefore: String(NOW + 3) } }), deps());
  assert.equal(res.invalidReason, ERR.validBefore);
});

test("a check that isn't valid yet is rejected", async () => {
  const res = await verify(await fixture().request({ auth: { validAfter: String(NOW + 100) } }), deps());
  assert.equal(res.invalidReason, ERR.validAfter);
});

// ── C. Signature ──────────────────────────────────────────────────────────

test("a check whose amount was changed after signing is rejected", async () => {
  const req = await fixture().request();
  // The attacker inflates the amount in both the check and the terms: format checks pass, the signature doesn't.
  req.paymentPayload.payload.authorization.value = "20000";
  req.paymentRequirements.amount = "20000";
  req.paymentPayload.accepted.amount = "20000";
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.badSignature);
});

test("a signature made with the wrong EIP-712 domain name is rejected ('USD Coin' ≠ 'USDC')", async () => {
  const res = await verify(await fixture().request({ domainName: "USD Coin" }), deps());
  assert.equal(res.invalidReason, ERR.badSignature);
});

test("a high-s (non-canonical) signature is rejected", async () => {
  const req = await fixture().request();
  const sig = parseSignature(req.paymentPayload.payload.signature);
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  // The signature's mathematical "twin": s → n - s, yParity flipped.
  req.paymentPayload.payload.signature = serializeSignature({
    r: sig.r,
    s: toHex(n - BigInt(sig.s), { size: 32 }),
    yParity: sig.yParity === 0 ? 1 : 0,
  });
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.nonCanonicalSignature);
});

// ── D. Chain state ──────────────────────────────────────────────────────

test("rejected if the payer address is a smart contract", async () => {
  const f = fixture();
  const chain = new FakeChain();
  chain.code.set(f.payer.address.toLowerCase(), "0x6080");
  const res = await verify(await f.request(), deps(chain));
  assert.equal(res.invalidReason, ERR.smartWalletUnsupported);
});

test("rejected if there's no contract at the token address", async () => {
  const chain = new FakeChain();
  chain.code.clear();
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.assetNotContract);
});

test("a previously used nonce is rejected (replay)", async () => {
  const req = await fixture().request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  const chain = new FakeChain();
  chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
  const res = await verify(req, deps(chain));
  assert.equal(res.invalidReason, ERR.nonceUsed);
});

test("rejected if the balance is insufficient", async () => {
  const chain = new FakeChain();
  chain.balance = 9_999n;
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.insufficientFunds);
});

test("if the simulation reverts it's rejected with the contract's reason", async () => {
  const chain = new FakeChain();
  chain.simulation = { ok: false, message: "Blacklistable: account is blacklisted" };
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.simulationFailed);
  assert.match(res.invalidMessage ?? "", /blacklisted/);
});

// ── Allowed tokens ───────────────────────────────────────────────────────

test("a token other than the network's configured USDC is rejected", async () => {
  const res = await verify(await fixture().request({ requirements: { asset: "0x1111111111111111111111111111111111111111" } }), deps());
  assert.equal(res.invalidReason, ERR.assetNotAllowed);
});

test("USDC with a domain other than name 'USDC' / version '2' is rejected", async () => {
  const res = await verify(await fixture().request({ domainName: "USD Coin", requirements: { extra: { name: "USD Coin", version: "2" } } }), deps());
  assert.equal(res.invalidReason, ERR.missingDomain);
  const res2 = await verify(await fixture().request({ requirements: { extra: { name: "USDC", version: "1" } } }), deps());
  assert.equal(res2.invalidReason, ERR.missingDomain);
});

test("the allowed token list is configurable per network", async () => {
  const other = { address: "0x2222222222222222222222222222222222222222" as const, name: "USDC", version: "2" };
  const res = await verify(await fixture().request(), { ...deps(), assets: { "eip155:84532": other } });
  assert.equal(res.invalidReason, ERR.assetNotAllowed);
});

test("a 65-byte value that isn't a signature (bad v, r or s out of range) is an invalid check, not an error", async () => {
  const req = await fixture().request();
  const good = req.paymentPayload.payload.signature;
  const deps = { chain: new FakeChain(), networks, now };
  for (const bad of [
    `${good.slice(0, 130)}05`, // v outside 0/1/27/28
    `0x${"00".repeat(32)}${good.slice(66)}`, // r = 0
    `${good.slice(0, 66)}${"00".repeat(32)}${good.slice(130)}`, // s = 0
    `0x${"ff".repeat(32)}${good.slice(66)}`, // r past the curve order
  ]) {
    req.paymentPayload.payload.signature = bad as `0x${string}`;
    const res = await verify(req, deps);
    assert.equal(res.isValid, false, bad);
    assert.equal(res.invalidReason, ERR.badSignature, bad);
  }
});

test("a signature seen before is good only for the very same check: any other field, domain or signature is refused as ever", async () => {
  const f = fixture();
  const req = await f.request();
  const d = deps();
  for (let i = 0; i < 3; i++) assert.equal((await verify(req, d)).isValid, true);
  const { authorization, signature } = req.paymentPayload.payload as { authorization: Record<string, string>; signature: `0x${string}` };
  const other = fixture();
  const changed = async (auth: Record<string, string>, requirements: object = {}, sig = signature) => {
    const accepted = { ...req.paymentRequirements, ...requirements };
    return verify({ ...req, paymentRequirements: accepted, paymentPayload: { ...req.paymentPayload, ...("accepted" in req.paymentPayload && { accepted }), payload: { ...req.paymentPayload.payload, authorization: { ...authorization, ...auth }, signature: sig } as never } }, d);
  };
  assert.equal((await changed({})).isValid, true);
  const to = other.payer.address;
  const amount = String(BigInt(authorization.value!) + 1n);
  for (const [what, r] of Object.entries({
    from: await changed({ from: to }),
    to: await changed({ to }, { payTo: to }),
    value: await changed({ value: amount }, { amount }),
    validAfter: await changed({ validAfter: String(BigInt(authorization.validAfter!) + 1n) }),
    validBefore: await changed({ validBefore: String(BigInt(authorization.validBefore!) - 1n) }),
    nonce: await changed({ nonce: `0x${"7".repeat(64)}` }),
    signature: await changed({}, {}, (await other.request()).paymentPayload.payload.signature as `0x${string}`),
  })) assert.deepEqual([what, r.isValid, r.invalidReason], [what, false, ERR.badSignature]);
  assert.equal((await changed({}, { extra: { name: "Other", version: "2" } })).isValid, false);
  // … and what may change with time is looked at each time
  assert.equal((await verify(req, { ...d, now: () => Number(authorization.validBefore) + 1 })).invalidReason, ERR.validBefore);
  d.chain.usedNonces.add(`${authorization.from!.toLowerCase()}:${authorization.nonce}`);
  assert.equal((await verify(req, d)).invalidReason, ERR.nonceUsed);
});
