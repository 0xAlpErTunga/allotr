// SSRF-protected fetch: against a real local HTTPS server (self-signed certificate generated with openssl).
// In the test, DNS turns a name we treat as "public" into 127.0.0.1; the default lookup must reject the local address.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo, LookupFunction, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSafeFetch, safeUrlProblem, SafeFetchError, type CutReason } from "../src/net.ts";

let dir: string;
let server: Server;
let port: number;
let cert: string;
let lastConnection: Socket;

// In the test "seller.test" → 127.0.0.1 (in reality publicLookup would reject it)
const toLocal: LookupFunction = (_h, options, cb) =>
  (options as { all?: boolean }).all
    ? (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }])
    : cb(null, "127.0.0.1", 4);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "allotr-net-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=seller.test",
    "-addext", "subjectAltName=DNS:seller.test,DNS:localhost",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ], { stdio: "ignore" });
  cert = readFileSync(join(dir, "cert.pem"), "utf8");
  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/redirect") return res.writeHead(302, { location: "https://other.test/" }).end();
      if (req.url === "/big") return res.writeHead(200).end(Buffer.alloc(5000, 97));
      if (req.url === "/pieces" || req.url === "/bytes") {
        const [n, piece] = req.url === "/pieces" ? [9_000, "0123456789"] : [90_000, "a"];
        res.writeHead(200, { "transfer-encoding": "chunked" });
        res.flushHeaders();
        return res.socket!.end(`${`${piece.length.toString(16)}\r\n${piece}\r\n`.repeat(n)}0\r\n\r\n`);
      }
      if (req.url === "/large") return res.writeHead(200).end(Buffer.alloc(300_000, "0123456789"));
      if (req.url === "/stops") return res.writeHead(200, { "content-length": "300000" }), void res.write(Buffer.alloc(150_000, "0123456789"));
      if (req.url === "/breaks") return res.writeHead(200, { "content-length": "300000" }), void res.write(Buffer.alloc(150_000, "0123456789"), () => setTimeout(() => res.destroy(), 50));
      if (req.url === "/resets") return res.writeHead(200, { "content-length": "300000" }), void res.write(Buffer.alloc(150_000, "0123456789"), () => setTimeout(() => lastConnection.resetAndDestroy(), 50));
      if (req.url === "/badly") return res.writeHead(200, { "transfer-encoding": "chunked" }), void res.write(Buffer.alloc(150_000, "0123456789"), () => setTimeout(() => res.socket!.write("ZZZ\r\n"), 50));
      if (req.url === "/slow") return setTimeout(() => res.writeHead(200).end("late"), 2000);
      res.writeHead(402, { "set-cookie": ["a=1", "b=2"], "x-yontem": req.method ?? "" });
      res.end(JSON.stringify({ body: Buffer.concat(chunks).toString(), ua: req.headers["user-agent"], enc: req.headers["accept-encoding"] }));
    });
  });
  server.on("connection", (c: Socket) => (lastConnection = c));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("safeUrlProblem: https only, public IP, no username", () => {
  assert.equal(safeUrlProblem("https://api.example.com/x?y=1"), null);
  assert.equal(safeUrlProblem("https://93.184.216.34/"), null);
  assert.match(safeUrlProblem("http://api.example.com/")!, /https/);
  assert.match(safeUrlProblem("ftp://x/")!, /https/);
  for (const u of ["https://127.0.0.1/", "https://10.0.0.5/", "https://[::1]/", "https://169.254.169.254/", "https://[::ffff:192.168.1.1]/"])
    assert.match(safeUrlProblem(u)!, /private\/local/, u);
  assert.match(safeUrlProblem("https://a:b@api.example.com/")!, /username/);
  assert.match(safeUrlProblem("api.example.com")!, /valid/);
});

test("the request goes out; method, body, multiple headers and status are preserved; no compression requested", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert });
  const r = await f(`https://seller.test:${port}/x`, { method: "POST", body: '{"q":1}', headers: { "content-type": "application/json" } });
  assert.equal(r.status, 402);
  assert.equal(r.headers.get("x-yontem"), "POST");
  assert.deepEqual(r.headers.getSetCookie(), ["a=1", "b=2"]);
  const j = (await r.json()) as { body: string; ua: string; enc: string };
  assert.deepEqual(j, { body: '{"q":1}', ua: "Allotr/1", enc: "identity" });
});

test("redirects aren't followed: 3xx is returned as is", async () => {
  const r = await createSafeFetch({ lookup: toLocal, ca: cert })(`https://seller.test:${port}/redirect`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://other.test/");
});

test("the default DNS lookup rejects a name resolving to a local address (no connection made)", async () => {
  await assert.rejects(createSafeFetch({ ca: cert })(`https://localhost:${port}/x`), (e: Error) => e instanceof SafeFetchError && /private\/local/.test(e.message));
});

test("a literal private IP is rejected without going to DNS", async () => {
  await assert.rejects(createSafeFetch({ lookup: toLocal, ca: cert })(`https://127.0.0.1:${port}/x`), /private\/local/);
});

test("response size, request size and time are capped", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert, maxResponseBytes: 1000, maxRequestBytes: 10, timeoutMs: 300 });
  await assert.rejects(f(`https://seller.test:${port}/big`), /too large/);
  await assert.rejects(f(`https://seller.test:${port}/x`, { method: "POST", body: "12345678901" }), /request body/);
  await assert.rejects(f(`https://seller.test:${port}/slow`), /timed out/);
});

test("a body in many small pieces arrives whole; one sent a byte at a time is refused, unless Node joins the pieces itself", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert, maxResponseBytes: 100_000 });
  assert.equal(await (await f(`https://seller.test:${port}/pieces`)).text(), "0123456789".repeat(9_000));
  // Node 24 hands over every byte on its own, Node 26 joins them into larger pieces: then there is nothing to refuse
  const bytes = await f(`https://seller.test:${port}/bytes`).then((r) => r.text(), (e: Error) => e);
  if (bytes instanceof Error) assert.match(bytes.message, /response too large \(sent in too many small pieces\)/);
  else assert.equal(bytes, "a".repeat(90_000));
});

test("a larger answer, once there is leave for it: whole, cut at the largest size, or what had arrived", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert, maxResponseBytes: 100_000, timeoutMs: 400 });
  const get = async (path: string, maxBytes: number, room: () => Promise<boolean>) => {
    const cuts: CutReason[] = [];
    let asked = 0;
    const r = await f(`https://seller.test:${port}${path}`, undefined, { maxBytes, room: () => (asked++, room()), onCut: (why) => cuts.push(why) });
    const body = await r.text();
    assert.ok("0123456789".repeat(30_000).startsWith(body));
    return { size: body.length, cuts: cuts.join(), asked };
  };
  const yes = async () => true;
  assert.deepEqual(await get("/large", 300_000, yes), { size: 300_000, cuts: "", asked: 1 });
  assert.deepEqual(await get("/large", 299_999, yes), { size: 299_999, cuts: "size", asked: 1 });
  assert.deepEqual(await get("/large", 300_000, async () => false), { size: 100_000, cuts: "room", asked: 1 });
  assert.deepEqual(await get("/large", 300_000, () => Promise.reject(new Error("x"))), { size: 100_000, cuts: "room", asked: 1 });
  // Leave that takes a while, but comes: whole. That never comes: what was there when the time ran out, not an error
  assert.equal((await get("/large", 300_000, () => new Promise((r) => setTimeout(() => r(true), 200)))).size, 300_000);
  const late = await get("/large", 300_000, () => new Promise(() => {}));
  assert.ok(late.cuts === "room" && late.size > 0 && late.size <= 100_000);
  // The seller stops or breaks off in the middle
  assert.deepEqual(await get("/stops", 300_000, yes), { size: 150_000, cuts: "time", asked: 1 });
  for (const how of ["/breaks", "/resets", "/badly"]) assert.deepEqual(await get(how, 300_000, yes), { size: 150_000, cuts: "broken", asked: 1 }, how);
  // Not large: never asked, and it ends as before
  assert.equal((await f(`https://seller.test:${port}/x`, undefined, { maxBytes: 300_000, room: () => assert.fail(), onCut: () => assert.fail() })).status, 402);
  await assert.rejects(f(`https://seller.test:${port}/large`), /too large/);
});

test("a seller that has stopped sending doesn't keep a place for the whole time limit", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert, maxResponseBytes: 100_000 });
  let why: CutReason | undefined, ended = false;
  const began = Date.now();
  const r = await f(`https://seller.test:${port}/stops`, undefined, { maxBytes: 300_000, minBytesPerSecond: 50_000, room: async (over) => (over.addEventListener("abort", () => (ended = true)), true), onCut: (w) => (why = w) });
  assert.equal((await r.arrayBuffer()).byteLength, 150_000);
  assert.ok(why === "time" && ended && Date.now() - began < 7000);
});

test("never connects to an http URL", async () => {
  await assert.rejects(createSafeFetch()("http://seller.test/x"), /https addresses only/);
});

test("isPublicIp judges IPv6 on its canonical form: uncompressed spellings of an embedded IPv4 are refused too", async () => {
  const { isPublicIp } = await import("../src/net.ts");
  for (const ip of [
    "0:0:0:0:0:0:7f00:1", "::ffff:0:7f00:1", "0:0:0:0:0:ffff:7f00:1", "0000:0000:0000:0000:0000:0000:0000:0001", "0:0:0:0:0:0:0:0",
    "::ffff:0:127.0.0.1", "0:0:0:0:0:0:127.0.0.1", "::7F00:1", "FE80:0:0:0:0:0:0:1", "fe80::1%eth0", "2001:DB8:0:0:0:0:0:1", "::ffff:7f00:1", "::1", "::",
    "fec0::1", "fdaa::3", "5f00::1", "2001:2::1", "2001::1", "2002:7f00:1::", "3fff::1", "64:ff9b::7f00:1", "100::1", "ff02::1", "192.0.2.1", "192.88.99.1", "198.51.100.1", "203.0.113.7",
  ]) assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ["2606:4700:0:0:0:0:0:1111", "2606:4700::1111", "2A00:1450:4001::1", "2001:4860:4860::8888", "::ffff:93.184.216.34", "93.184.216.34"]) assert.equal(isPublicIp(ip), true, ip);
});

test("a request that can't be built is refused and leaves nothing behind that fails later", async () => {
  const f = createSafeFetch({ timeoutMs: 30 });
  await assert.rejects(f("https://seller.test/", { method: "GE T" }));
  await new Promise((r) => setTimeout(r, 80)); // the time limit would have run out now
});

test("normalizeHost takes a very long name in its stride", async () => {
  const { normalizeHost } = await import("../src/index.ts");
  const started = Date.now();
  assert.equal(normalizeHost(`${".".repeat(200_000)}A.`).length, 200_001);
  assert.ok(Date.now() - started < 500);
});

test("normalizeHost: lowercase, trailing dots dropped", async () => {
  const { normalizeHost } = await import("../src/index.ts");
  assert.equal(normalizeHost("Example.COM."), "example.com");
  assert.equal(normalizeHost("example.com.."), "example.com");
  assert.equal(normalizeHost("example.com"), "example.com");
});
