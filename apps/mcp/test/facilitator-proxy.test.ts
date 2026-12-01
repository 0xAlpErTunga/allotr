// facilitator.allotr.xyz → forwarding to the internal facilitator.

import { test } from "node:test";
import assert from "node:assert/strict";
import { facilitatorProxy } from "../src/facilitator-proxy.ts";

test("facilitator proxy: only the facilitator domain and endpoints; the client IP header is written by the proxy; headers are filtered", async () => {
  const seen: { url: string; method: string; headers: Headers; body?: string }[] = [];
  const proxy = facilitatorProxy({
    host: "facilitator.allotr.xyz",
    target: "http://127.0.0.1:4020/",
    clientIp: () => "9.9.9.9",
    fetch: (async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method!, headers: new Headers(init.headers), body: init.body ? new TextDecoder().decode(init.body as ArrayBuffer) : undefined });
      return new Response('{"ok":true}', { status: 401, headers: { "content-type": "application/json", "www-authenticate": "Bearer", "set-cookie": "x=1", "retry-after": "3" } });
    }) as typeof fetch,
  });

  assert.equal(proxy(new Request("https://app.allotr.xyz/mcp", { headers: { host: "app.allotr.xyz" } })), null); // stays with MCP

  const r = await proxy(new Request("https://facilitator.allotr.xyz/settle", {
    method: "POST",
    headers: { host: "Facilitator.Allotr.xyz:443", authorization: "Bearer alk_test_x", "content-type": "application/json", "x-allotr-client-ip": "1.2.3.4", cookie: "s=secret" },
    body: '{"a":1}',
  }))!;
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("www-authenticate"), "Bearer");
  assert.equal(r.headers.get("retry-after"), "3");
  assert.equal(r.headers.get("set-cookie"), null); // no cookies pass from the facilitator
  assert.equal(seen[0]!.url, "http://127.0.0.1:4020/settle");
  assert.equal(seen[0]!.body, '{"a":1}');
  assert.equal(seen[0]!.headers.get("x-allotr-client-ip"), "9.9.9.9"); // not the one the client made up
  assert.equal(seen[0]!.headers.get("authorization"), "Bearer alk_test_x");
  assert.equal(seen[0]!.headers.get("cookie"), null); // the MCP session cookie doesn't go to the facilitator

  for (const [m, p] of [["GET", "/mcp"], ["GET", "/app/"], ["POST", "/supported"], ["GET", "/health"]] as const) {
    const x = await proxy(new Request(`https://facilitator.allotr.xyz${p}`, { method: m, headers: { host: "facilitator.allotr.xyz" } }))!;
    assert.equal(x.status, 404, `${m} ${p}`);
  }
  assert.equal(seen.length, 1);
});
