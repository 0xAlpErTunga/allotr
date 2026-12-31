// Requests to our own fixed addresses over kept connections (kept-http.ts).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { keptFetch, keptRequest } from "../src/kept-http.ts";

const closers: (() => void)[] = [];
after(() => closers.forEach((c) => c()));

async function serve(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const seen = { requests: 0, sockets: new Set<unknown>() };
  const server = createServer((req, res) => {
    seen.requests++;
    seen.sockets.add(req.socket);
    const parts: Buffer[] = [];
    req.on("data", (p: Buffer) => parts.push(p)).on("end", () => handler(req, res, Buffer.concat(parts).toString()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen };
}

test("kept requests: body, headers and status arrive; requests one after another share a connection", async () => {
  const s = await serve((req, res, body) => {
    res.writeHead(req.method === "POST" ? 201 : 404, { "content-type": "application/json", "x-n": ["a", "b"] });
    res.end(JSON.stringify({ body, length: req.headers["content-length"] ?? null, key: req.headers["x-key"] ?? null }));
  });
  const r = await keptRequest(s.url, { method: "POST", headers: { "x-key": "1" }, body: "ödeme" });
  assert.deepEqual([r.ok, r.status, r.headers.get("X-N"), r.headers.get("nothing")], [true, 201, "a, b", null]);
  assert.deepEqual(await r.json(), { body: "ödeme", length: "6", key: "1" });
  const again = await keptRequest(s.url);
  assert.deepEqual([again.ok, again.status], [false, 404]);
  assert.equal((await keptRequest(s.url, { method: "POST", body: new Uint8Array([104, 105]) }).then((x) => x.json()) as { body: string }).body, "hi");
  assert.equal(s.seen.sockets.size, 1);
});

test("kept requests: the signal ends a request before, while waiting and while the answer is being read; the connection isn't used again", async () => {
  const s = await serve((req, res) => {
    if (req.url === "/half") res.writeHead(200), res.write("half");
    else if (req.url === "/ok") res.end("ok");
  });
  const stop = new Error("stopped");
  await assert.rejects(keptRequest(s.url, { signal: AbortSignal.abort(stop) }), stop);
  assert.equal(s.seen.requests, 0);
  for (const path of ["silent", "half"]) {
    const c = new AbortController();
    setTimeout(() => c.abort(stop), 50);
    await assert.rejects(keptRequest(s.url + path, { signal: c.signal }), stop, path);
  }
  await assert.rejects(keptRequest(s.url + "silent", { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  assert.equal(await (await keptRequest(s.url + "ok")).text(), "ok");
  assert.equal(s.seen.sockets.size, 4);
});

test("kept requests: a cut or refused connection, a compressed answer and one that is too large are errors; redirects aren't followed", async () => {
  const s = await serve((req, res) => {
    if (req.url === "/cut") res.writeHead(200, { "content-length": "100" }), res.write("some", () => req.socket.destroy());
    else if (req.url === "/dropped") req.socket.destroy();
    else if (req.url === "/br") res.writeHead(200, { "content-encoding": "br" }), res.end("x");
    else if (req.url === "/gzip") res.writeHead(200, { "content-encoding": "gzip" }), res.end(gzipSync("y".repeat(2_000)));
    else if (req.url === "/redirect") res.writeHead(302, { location: "/ok" }), res.end();
    else res.end("x".repeat(2_000));
  });
  await assert.rejects(keptRequest(s.url + "cut"));
  await assert.rejects(keptRequest(s.url + "dropped"));
  await assert.rejects(keptRequest(s.url + "br"), /compressed/);
  assert.equal(await (await keptRequest(s.url + "gzip")).text(), "y".repeat(2_000));
  await assert.rejects(keptRequest(s.url + "gzip", { maxBytes: 1_999 }));
  await assert.rejects(keptRequest(s.url + "big", { maxBytes: 1_999 }), /larger than 1999/);
  assert.equal((await keptRequest(s.url + "big", { maxBytes: 2_000 })).bytes().length, 2_000);
  assert.equal((await keptRequest(s.url + "redirect")).status, 302);
  assert.equal(s.seen.requests, 8);
  await assert.rejects(keptRequest("file:///etc/hosts"), /unsupported protocol/);
  await assert.rejects(keptRequest("http://127.0.0.1:1/"));
});

test("kept requests in viem's transport: answers, errors of the node, a timeout and another try after a cut connection", async () => {
  let cut = 1;
  const s = await serve((req, res, body) => {
    const { id, method } = JSON.parse(body) as { id: number; method: string };
    if (method === "eth_chainId") return;
    if (cut-- > 0) return void req.socket.destroy();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(method === "eth_blockNumber" ? { jsonrpc: "2.0", id, result: "0x10" } : { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } }));
  });
  const client = createPublicClient({ chain: base, transport: http(s.url, { fetchFn: keptFetch, retryDelay: 1, timeout: 100 }) });
  assert.equal(await client.getBlockNumber(), 16n);
  await assert.rejects(client.getBalance({ address: "0x1111111111111111111111111111111111111111" }), /reverted/);
  const hasty = createPublicClient({ chain: base, transport: http(s.url, { fetchFn: keptFetch, retryCount: 0, timeout: 50 }) });
  await assert.rejects(hasty.getChainId(), /took too long/);
});
