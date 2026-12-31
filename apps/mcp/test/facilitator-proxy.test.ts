// facilitator.allotr.xyz → forwarding to the internal facilitator.

import { test } from "node:test";
import assert from "node:assert/strict";
import { demoProxy, facilitatorProxy } from "../src/facilitator-proxy.ts";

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

test("demo proxy: demo.allotr.xyz serves the sample API (GET only, query kept, x402 headers both ways); the 402 shows the public URL; allotr.json for the directory", async () => {
  const { createServerApp } = await import("../../server/src/app.ts");
  const { decodeHeader } = await import("@allotrxyz/shared");
  const payTo = "0x1111111111111111111111111111111111111111" as const;
  const notCalled = new Proxy({}, { get: () => () => { throw new Error("the facilitator isn't reached without a payment"); } });
  const app = createServerApp(notCalled as never, payTo, {
    publicUrl: "https://demo.allotr.xyz",
    wellKnown: { allotr: 1, account: "acc_1", payTo: [payTo], serviceName: "Allotr demo API", description: "x" },
  });
  const seen: { url: string; headers: Headers }[] = [];
  const proxy = demoProxy({
    host: "demo.allotr.xyz",
    target: "http://127.0.0.1:4021",
    fetch: (async (url: string, init: RequestInit) => (seen.push({ url, headers: new Headers(init.headers) }), app.request(url, init))) as typeof fetch,
  });

  assert.equal(proxy(new Request("https://app.allotr.xyz/", { headers: { host: "app.allotr.xyz" } })), null);
  assert.equal(proxy(new Request("https://facilitator.allotr.xyz/", { headers: { host: "facilitator.allotr.xyz" } })), null);

  const paid = await proxy(new Request("https://demo.allotr.xyz/api/weather?city=izmir", { headers: { host: "demo.allotr.xyz", cookie: "s=secret", "payment-signature": "" } }))!;
  assert.equal(paid.status, 402);
  assert.equal(seen[0]!.url, "http://127.0.0.1:4021/api/weather?city=izmir");
  assert.equal(seen[0]!.headers.get("cookie"), null);
  const required = decodeHeader<{ resource: { url: string }; accepts: { payTo: string }[] }>(paid.headers.get("payment-required")!);
  assert.equal(required.resource.url, "https://demo.allotr.xyz/api/weather?city=izmir"); // not the internal 127.0.0.1 address
  assert.equal(required.accepts[0]!.payTo, payTo);

  const wk = await proxy(new Request("https://demo.allotr.xyz/.well-known/allotr.json", { headers: { host: "demo.allotr.xyz" } }))!;
  assert.deepEqual(await wk.json(), { allotr: 1, account: "acc_1", payTo: [payTo], serviceName: "Allotr demo API", description: "x" });
  assert.equal((await proxy(new Request("https://demo.allotr.xyz/", { headers: { host: "demo.allotr.xyz" } }))!).status, 200); // catalog
  const spec = await proxy(new Request("https://demo.allotr.xyz/openapi.json", { headers: { host: "demo.allotr.xyz" } }))!;
  assert.equal(spec.status, 200);
  assert.ok(((await spec.json()) as { paths: Record<string, unknown> }).paths["/api/joke"]);

  for (const [m, p] of [["POST", "/api/joke"], ["GET", "/mcp"], ["GET", "/app/"], ["GET", "/api/../health"], ["GET", "/settle"]] as const) {
    const x = await proxy(new Request(`https://demo.allotr.xyz${p}`, { method: m, headers: { host: "demo.allotr.xyz" } }))!;
    assert.equal(x.status, 404, `${m} ${p}`);
  }
});

test("facilitator proxy: request bodies over 16 KB are rejected with 413, by content-length and while reading", async () => {
  let calls = 0;
  const proxy = facilitatorProxy({
    host: "facilitator.allotr.xyz",
    target: "http://127.0.0.1:4020",
    clientIp: () => "9.9.9.9",
    fetch: (async () => { calls++; return new Response("{}"); }) as typeof fetch,
  });
  const big = "x".repeat(16 * 1024 + 1);
  const declared = await proxy(new Request("https://facilitator.allotr.xyz/settle", { method: "POST", headers: { host: "facilitator.allotr.xyz", "content-length": String(big.length) }, body: big }))!;
  assert.equal(declared.status, 413);

  // no content-length: a streamed body is cut off once it passes the limit
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(1024));
      c.close();
    },
  });
  const streamed = await proxy(new Request("https://facilitator.allotr.xyz/settle", { method: "POST", headers: { host: "facilitator.allotr.xyz" }, body: stream, duplex: "half" } as RequestInit))!;
  assert.equal(streamed.status, 413);
  assert.equal(calls, 0);

  const ok = await proxy(new Request("https://facilitator.allotr.xyz/settle", { method: "POST", headers: { host: "facilitator.allotr.xyz" }, body: "x".repeat(16 * 1024) }))!;
  assert.equal(ok.status, 200);
  assert.equal(calls, 1);
});

test("facilitator proxy: the public catalog keeps its query string; EXTENSION-RESPONSES reaches the seller's server", async () => {
  const seen: string[] = [];
  const proxy = facilitatorProxy({
    host: "facilitator.allotr.xyz", target: "http://127.0.0.1:4020", clientIp: () => "9.9.9.9",
    fetch: (async (url: string) => {
      seen.push(url);
      return new Response("{}", { headers: { "extension-responses": "eyJ4IjoxfQ==", "access-control-allow-origin": "*", "cache-control": "public, max-age=60" } });
    }) as typeof fetch,
  });
  const call = (method: string, path: string) => proxy(new Request(`https://facilitator.allotr.xyz${path}`, { method, headers: { host: "facilitator.allotr.xyz" }, ...(method === "POST" ? { body: "{}" } : {}) }))!;
  const r = await call("GET", "/discovery/search?query=weather%20now&limit=5");
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  await call("GET", "/discovery/resources?offset=20");
  const settled = await call("POST", "/settle?x=1");
  assert.equal(settled.headers.get("extension-responses"), "eyJ4IjoxfQ==");
  assert.deepEqual(seen, [
    "http://127.0.0.1:4020/discovery/search?query=weather%20now&limit=5", "http://127.0.0.1:4020/discovery/resources?offset=20",
    "http://127.0.0.1:4020/settle", // other endpoints take no query
  ]);
  assert.equal((await call("POST", "/discovery/search")).status, 404);
  assert.equal((await call("GET", "/discovery/other")).status, 404);
});

test("facilitator proxy against a real server: the body, status and listed headers pass; an empty answer, a chunked body, a server that is gone", async () => {
  const { createServer } = await import("node:http");
  const seen: { url?: string; body: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      seen.push({ url: req.url, body, headers: req.headers });
      if (req.url === "/pricing") return void res.writeHead(204).end();
      res.writeHead(402, { "content-type": "application/json", "retry-after": "2", "set-cookie": "a=1" }).end('{"b":"ö"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const proxy = facilitatorProxy({ host: "f.example", target: `http://127.0.0.1:${(server.address() as { port: number }).port}`, clientIp: () => "9.9.9.9" });
  const call = (path: string, init: RequestInit = {}) => proxy(new Request(`https://f.example${path}`, { ...init, headers: { host: "f.example", "x-allotr-client-ip": "1.1.1.1", cookie: "s=1", ...(init.headers as object) } }))!;
  try {
    const r = await call("/settle", { method: "POST", body: '{"a":"ö"}', headers: { "content-length": "10", authorization: "Bearer k" } });
    assert.deepEqual([r.status, await r.text(), r.headers.get("retry-after"), r.headers.get("set-cookie")], [402, '{"b":"ö"}', "2", null]);
    assert.deepEqual([seen[0]!.url, seen[0]!.body, seen[0]!.headers["x-allotr-client-ip"], seen[0]!.headers.authorization, seen[0]!.headers.cookie], ["/settle", '{"a":"ö"}', "9.9.9.9", "Bearer k", undefined]);
    const empty = await call("/pricing");
    assert.deepEqual([empty.status, await empty.text()], [204, ""]);
    const big = "x".repeat(16 * 1024 + 1);
    assert.equal((await call("/verify", { method: "POST", body: big, headers: { "content-length": "5" } })).status, 413); // a length that isn't true
    assert.equal((await call("/verify", { method: "POST", body: new Blob([big]).stream(), duplex: "half", headers: { "transfer-encoding": "chunked" } } as RequestInit)).status, 413);
    assert.equal(seen.length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  assert.equal((await call("/supported")).status, 502);
});
