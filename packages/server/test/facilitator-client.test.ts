// httpFacilitator: barındırılan facilitator için API anahtarı başlığı.

import { test } from "node:test";
import assert from "node:assert/strict";
import { httpFacilitator } from "../src/facilitator-client.ts";

test("httpFacilitator: apiKey verilirse /verify ve /settle'a Bearer gider, /supported'a gitmez", async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ isValid: true, success: true, kinds: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    const f = httpFacilitator("https://f.example/", { apiKey: "alk_test_abc" });
    const req = {} as never;
    await f.verify(req);
    await f.settle(req);
    await f.supported!();
    await httpFacilitator("https://f.example").settle(req);
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen, [
    { url: "https://f.example/verify", auth: "Bearer alk_test_abc" },
    { url: "https://f.example/settle", auth: "Bearer alk_test_abc" },
    { url: "https://f.example/supported", auth: null },
    { url: "https://f.example/settle", auth: null },
  ]);
});
