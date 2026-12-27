// The sellers' keys at rest: only the proxy opens them, and only in the place they were given for.

import { test } from "node:test";
import assert from "node:assert/strict";
import { facilitatorKeyContext, generateSealKeys, readSealPrivateKey, readSealPublicKey, seal, sealPublicKeyOf, secretContext, unseal } from "../src/seal.ts";

const k = generateSealKeys();
const pub = readSealPublicKey(k.publicKey);
const priv = readSealPrivateKey(k.privateKey);
const place = { account: "a", api: "1", host: "api.x.example", place: { in: "header" as const, name: "X-Api-Key" }, path: "/w", upstreamPath: "/v1/w" };

test("sealed with the public key, opened with the private one, different every time", () => {
  const a = seal("sk-geheim-ü", pub, secretContext(place));
  assert.equal(unseal(a, priv, secretContext(place)), "sk-geheim-ü");
  assert.notEqual(a, seal("sk-geheim-ü", pub, secretContext(place)));
  assert.equal(a.includes("geheim"), false);
  assert.equal(sealPublicKeyOf(k.privateKey), k.publicKey);
});

test("a sealed key moved to another account, API, route, host, header or path doesn't open", () => {
  const s = seal("sk-secret-1", pub, secretContext(place));
  const moved = [
    { account: "b" }, { api: "2" }, { host: "evil.example" }, { path: "/other" }, { upstreamPath: "/v1/echo" },
    { place: { in: "query" as const, name: "X-Api-Key" } }, { place: { in: "header" as const, name: "X-Debug" } }, { place: { in: "header" as const, name: "X-Api-Key", scheme: "Bearer" as const } },
  ];
  for (const m of moved) assert.throws(() => unseal(s, priv, secretContext({ ...place, ...m })), /doesn't open/, JSON.stringify(m));
  assert.throws(() => unseal(s, priv, facilitatorKeyContext({ account: "a", api: "1" })), /doesn't open/);
});

test("changed bytes, another key pair and malformed keys are refused without showing them", () => {
  const s = seal("sk-secret-1", pub, ["x"]);
  for (const at of [3, 20, 400, 1135, 1150, 1160]) {
    const b = Buffer.from(s, "base64url");
    b[at]! ^= 1;
    assert.throws(() => unseal(b.toString("base64url"), priv, ["x"]), /doesn't open/, String(at));
  }
  assert.throws(() => unseal(s, readSealPrivateKey(generateSealKeys().privateKey), ["x"]), /doesn't open/);
  assert.throws(() => unseal("", priv, ["x"]), /doesn't open/);
  for (const bad of ["", "sell1.", "sell1.AAAA", k.publicKey, k.privateKey.slice(0, -40), "hunter2-hunter2"])
    assert.throws(() => readSealPrivateKey(bad), (e: Error) => /not a valid key/.test(e.message) && (bad.length < 8 || !e.message.includes(bad)));
  assert.throws(() => readSealPublicKey(k.privateKey), /not a valid key/);
});
