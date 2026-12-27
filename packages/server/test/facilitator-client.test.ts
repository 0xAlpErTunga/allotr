// httpFacilitator: the API key header for a hosted facilitator.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FacilitatorHttpError, httpFacilitator } from "../src/facilitator-client.ts";

test("httpFacilitator: with apiKey, a Bearer goes to /verify and /settle but not to /supported", async () => {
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

test("a facilitator that turns a request away says with what status and when to come back", async () => {
  const original = globalThis.fetch;
  const answers = [new Response("busy", { status: 429, headers: { "retry-after": "7" } }), new Response("x", { status: 503 }), new Response("x", { status: 429, headers: { "retry-after": "soon" } })];
  globalThis.fetch = (async () => answers.shift()!) as unknown as typeof fetch;
  try {
    const f = httpFacilitator("https://f.example");
    const err = async () => f.settle({} as never).then(() => assert.fail(), (e: FacilitatorHttpError) => e);
    const busy = await err();
    assert.ok(busy instanceof FacilitatorHttpError);
    assert.deepEqual([busy.status, busy.retryAfter, busy.message], [429, 7, "facilitator /settle → HTTP 429: busy"]);
    const down = await err();
    assert.deepEqual([down.status, down.retryAfter], [503, undefined]);
    assert.equal((await err()).retryAfter, undefined);
  } finally {
    globalThis.fetch = original;
  }
});
