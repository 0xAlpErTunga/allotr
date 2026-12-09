import { test } from "node:test";
import assert from "node:assert/strict";
import { redactRpc } from "../src/chain.ts";

test("redactRpc removes viem's URL / request-body lines and any configured RPC URL, keeping the rest", () => {
  const rpc = "https://base-sepolia.g.alchemy.com/v2/SECRETKEY123";
  const msg = `HTTP request failed.\n\nURL: ${rpc}\nRequest body: {"method":"eth_call"}\n\nDetails: fetch failed\nVersion: viem@2`;
  const out = redactRpc(msg, [rpc, "https://sepolia.base.org"]);
  assert.doesNotMatch(out, /SECRETKEY123|alchemy/);
  assert.match(out, /HTTP request failed\./);
  assert.match(out, /Details: fetch failed/);
  // Inline mentions are replaced too (the URL itself and its origin); the public RPC and seller URLs are left alone.
  assert.equal(redactRpc(`call to ${rpc} failed`, [rpc]), "call to <rpc> failed");
  assert.equal(redactRpc("no payment made: https://seller.example/api", [rpc]), "no payment made: https://seller.example/api");
});

test("redactRpc hides the whole URL on the provider's host even when spelled differently, with user:password, or in quotes", () => {
  const rpc = "https://base-sepolia.g.alchemy.com/v2/SECRETKEY123/";
  for (const text of [
    "failed: https://base-sepolia.g.alchemy.com/v2/SECRETKEY123 (no trailing slash)",
    "failed: HTTPS://Base-Sepolia.G.Alchemy.com/v2/SECRETKEY123?x=1",
    'failed: "https://user:pass@base-sepolia.g.alchemy.com/v2/SECRETKEY123"',
  ]) {
    const out = redactRpc(text, [rpc]);
    assert.doesNotMatch(out, /SECRETKEY123|alchemy|user:pass/i, out);
    assert.match(out, /<rpc>/);
  }
  const basic = "https://u:p@rpc.example.com/key";
  assert.equal(redactRpc("to https://u:p@rpc.example.com/key failed", [basic]), "to <rpc> failed");
});
