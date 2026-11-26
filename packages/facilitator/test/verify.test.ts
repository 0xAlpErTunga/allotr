// /verify kuralları: her test bir saldırı ya da hata senaryosunu canlandırır.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSignature, serializeSignature, toHex } from "viem";
import { ERR } from "@allotr/shared";
import { verify } from "../src/verify.ts";
import { FakeChain, NOW, fixture, networks, now } from "./helpers.ts";

const deps = (chain = new FakeChain()) => ({ chain, networks, now });

test("geçerli çek kabul edilir ve ödeyen döner", async () => {
  const f = fixture();
  const res = await verify(await f.request(), deps());
  assert.deepEqual(res, { isValid: true, payer: f.payer.address });
});

// ── A. Şartlar ve format ──────────────────────────────────────────────────

test("v1 isteği reddedilir", async () => {
  const req = await fixture().request();
  const res = await verify({ ...req, x402Version: 1 as 2 }, deps());
  assert.equal(res.invalidReason, ERR.invalidVersion);
});

test("bilinmeyen şema reddedilir", async () => {
  const res = await verify(await fixture().request({ requirements: { scheme: "upto" } }), deps());
  assert.equal(res.invalidReason, ERR.unsupportedScheme);
});

test("desteklenmeyen ağ reddedilir", async () => {
  const res = await verify(await fixture().request({ requirements: { network: "eip155:1" } }), deps());
  assert.equal(res.invalidReason, ERR.invalidNetwork);
});

test("EIP-712 domain bilgisi (extra.name/version) yoksa reddedilir", async () => {
  const res = await verify(await fixture().request({ requirements: { extra: {} } }), deps());
  assert.equal(res.invalidReason, ERR.missingDomain);
});

test("istemcinin kabul ettiği şartlar sunucununkiyle farklıysa reddedilir", async () => {
  const req = await fixture().request();
  req.paymentPayload.accepted.amount = "1"; // istemci "1 birime razıyım" demiş
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.acceptedMismatch);
});

test("65 bayttan uzun (akıllı cüzdan) imza reddedilir", async () => {
  const req = await fixture().request();
  req.paymentPayload.payload.signature = `${req.paymentPayload.payload.signature}00`;
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.unsupportedSignature);
});

// ── B. Çekin içeriği ──────────────────────────────────────────────────────

test("alıcısı payTo olmayan çek reddedilir", async () => {
  const f = fixture();
  const res = await verify(await f.request({ auth: { to: f.payer.address } }), deps());
  assert.equal(res.invalidReason, ERR.recipientMismatch);
});

test("tutar tam eşit değilse reddedilir (fazlası da)", async () => {
  const res = await verify(await fixture().request({ auth: { value: "20000" } }), deps());
  assert.equal(res.invalidReason, ERR.valueMismatch);
});

test("süresi 6 saniyeden az kalmış çek reddedilir", async () => {
  const res = await verify(await fixture().request({ auth: { validBefore: String(NOW + 3) } }), deps());
  assert.equal(res.invalidReason, ERR.validBefore);
});

test("henüz geçerli olmayan çek reddedilir", async () => {
  const res = await verify(await fixture().request({ auth: { validAfter: String(NOW + 100) } }), deps());
  assert.equal(res.invalidReason, ERR.validAfter);
});

// ── C. İmza ───────────────────────────────────────────────────────────────

test("imzalandıktan sonra tutarı değiştirilen çek reddedilir", async () => {
  const req = await fixture().request();
  // Saldırgan hem çekteki hem şartlardaki tutarı büyütür: format kontrolleri geçer, imza geçmez.
  req.paymentPayload.payload.authorization.value = "20000";
  req.paymentRequirements.amount = "20000";
  req.paymentPayload.accepted.amount = "20000";
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.badSignature);
});

test("yanlış EIP-712 domain adıyla atılan imza reddedilir ('USD Coin' ≠ 'USDC')", async () => {
  const res = await verify(await fixture().request({ domainName: "USD Coin" }), deps());
  assert.equal(res.invalidReason, ERR.badSignature);
});

test("yüksek-s (standart dışı) imza reddedilir", async () => {
  const req = await fixture().request();
  const sig = parseSignature(req.paymentPayload.payload.signature);
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  // Aynı imzanın matematiksel "ikizi": s → n - s, yParity ters çevrilir.
  req.paymentPayload.payload.signature = serializeSignature({
    r: sig.r,
    s: toHex(n - BigInt(sig.s), { size: 32 }),
    yParity: sig.yParity === 0 ? 1 : 0,
  });
  const res = await verify(req, deps());
  assert.equal(res.invalidReason, ERR.nonCanonicalSignature);
});

// ── D. Zincir durumu ──────────────────────────────────────────────────────

test("ödeyen adres akıllı kontratsa reddedilir", async () => {
  const f = fixture();
  const chain = new FakeChain();
  chain.code.set(f.payer.address.toLowerCase(), "0x6080");
  const res = await verify(await f.request(), deps(chain));
  assert.equal(res.invalidReason, ERR.smartWalletUnsupported);
});

test("token adresinde kontrat yoksa reddedilir", async () => {
  const chain = new FakeChain();
  chain.code.clear();
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.assetNotContract);
});

test("daha önce kullanılmış nonce reddedilir (replay)", async () => {
  const req = await fixture().request();
  const { from, nonce } = req.paymentPayload.payload.authorization;
  const chain = new FakeChain();
  chain.usedNonces.add(`${from.toLowerCase()}:${nonce}`);
  const res = await verify(req, deps(chain));
  assert.equal(res.invalidReason, ERR.nonceUsed);
});

test("bakiye yetersizse reddedilir", async () => {
  const chain = new FakeChain();
  chain.balance = 9_999n;
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.insufficientFunds);
});

test("simülasyon düşerse kontratın gerekçesiyle reddedilir", async () => {
  const chain = new FakeChain();
  chain.simulation = { ok: false, message: "Blacklistable: account is blacklisted" };
  const res = await verify(await fixture().request(), deps(chain));
  assert.equal(res.invalidReason, ERR.simulationFailed);
  assert.match(res.invalidMessage ?? "", /blacklisted/);
});
