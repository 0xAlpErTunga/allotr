import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeProof, encodeProof, readSignRequest, safeAppLink } from "../src/safe-proof.ts";

const SAFE = "0x9abd4Fe9df2D580A68A9872e9efbe186a5389368";

test("proof codes round-trip and reject anything else", () => {
  const p = { domain: "demo.allotr.xyz", address: SAFE, deadline: "1796300000", signature: `0x${"ab".repeat(65)}` } as const;
  assert.deepEqual(decodeProof(`  ${encodeProof(p)}\n`), p);
  assert.equal(decodeProof("0x1234"), undefined);
  assert.equal(decodeProof("allotr-proof:not-base64!"), undefined);
  const bad = (o: object) => "allotr-proof:" + btoa(JSON.stringify(o));
  assert.equal(decodeProof(bad({ ...p, address: "0x12" })), undefined);
  assert.equal(decodeProof(bad({ ...p, deadline: 5 })), undefined);
  assert.equal(decodeProof(bad({ ...p, signature: "zz" })), undefined);
});

test("the Safe App link carries the request the signing page reads back", () => {
  const req = { domain: "demo.allotr.xyz", account: "acc-1", payTo: SAFE, chainId: 8453, lang: "tr" } as const;
  const link = safeAppLink("https://app.allotr.xyz", req)!;
  const u = new URL(link);
  assert.equal(`${u.origin}${u.pathname}`, "https://app.safe.global/apps/open");
  assert.equal(u.searchParams.get("safe"), `base:${SAFE}`);
  const app = new URL(u.searchParams.get("appUrl")!);
  assert.ok(app.pathname.startsWith("/app/safe-sign/") && !app.search, app.href);
  assert.ok(new URL(`${app.href}/manifest.json`).pathname.endsWith("/manifest.json")); // how Safe{Wallet} finds the manifest
  assert.deepEqual(readSignRequest(app.pathname), req);
  assert.deepEqual(readSignRequest(`${app.pathname}/`), req);
  assert.equal(safeAppLink("https://x", { ...req, chainId: 1 }), undefined); // not a network Allotr runs on
  assert.equal(readSignRequest("/app/safe-sign/" + btoa("d=a&a=b&p=0x12&c=8453")), undefined);
  // Only Allotr's networks, and nothing in a link can set the EIP-712 domain: extra parameters are ignored
  assert.equal(readSignRequest("/app/safe-sign/" + btoa(`d=a.com&a=b&p=${SAFE}&c=1`)), undefined);
  assert.deepEqual(readSignRequest("/app/safe-sign/" + btoa(`d=a.com&a=b&p=${SAFE}&c=84532&n=Permit2&v=9&l=EN`)), { domain: "a.com", account: "b", payTo: SAFE, chainId: 84532 });
  assert.equal(readSignRequest("/app/safe-sign/%%%"), undefined);
});
