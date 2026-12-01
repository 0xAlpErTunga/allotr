// RPC URL list: read from the environment variable; the public URL is always appended last as a fallback.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PUBLIC_RPC, rpcTransport, rpcUrlsFrom } from "../src/chain.ts";

test("no environment variable: only the public URL", () => {
  assert.deepEqual(rpcUrlsFrom(undefined), [PUBLIC_RPC]);
  assert.deepEqual(rpcUrlsFrom(" "), [PUBLIC_RPC]);
});

test("comma-separated URLs in order, the public URL last and without duplicates", () => {
  assert.deepEqual(rpcUrlsFrom("https://a.example/v2/x, https://b.example"), ["https://a.example/v2/x", "https://b.example", PUBLIC_RPC]);
  assert.deepEqual(rpcUrlsFrom(`https://a.example,${PUBLIC_RPC}`), ["https://a.example", PUBLIC_RPC]);
});

test("fallback transport with several URLs, plain http transport with one", () => {
  assert.equal(rpcTransport([PUBLIC_RPC])({}).config.type, "http");
  assert.equal(rpcTransport(["https://a.example", PUBLIC_RPC])({}).config.type, "fallback");
});
