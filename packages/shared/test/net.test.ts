// SSRF korumalı fetch: gerçek bir yerel HTTPS sunucusuna karşı (kendi imzalı sertifika, openssl ile üretilir).
// Testte DNS araması "herkese açık" saydığımız bir adı 127.0.0.1'e çevirir; varsayılan arama ise yerel adresi reddetmeli.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSafeFetch, safeUrlProblem, SafeFetchError } from "../src/net.ts";

let dir: string;
let server: Server;
let port: number;
let cert: string;

// Testte "satici.test" → 127.0.0.1 (gerçekte publicLookup bunu reddederdi)
const toLocal: LookupFunction = (_h, options, cb) =>
  (options as { all?: boolean }).all
    ? (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }])
    : cb(null, "127.0.0.1", 4);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "allotr-net-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=satici.test",
    "-addext", "subjectAltName=DNS:satici.test,DNS:localhost",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ], { stdio: "ignore" });
  cert = readFileSync(join(dir, "cert.pem"), "utf8");
  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/yonlendir") return res.writeHead(302, { location: "https://baska.test/" }).end();
      if (req.url === "/buyuk") return res.writeHead(200).end(Buffer.alloc(5000, 97));
      if (req.url === "/yavas") return setTimeout(() => res.writeHead(200).end("geç"), 2000);
      res.writeHead(402, { "set-cookie": ["a=1", "b=2"], "x-yontem": req.method ?? "" });
      res.end(JSON.stringify({ body: Buffer.concat(chunks).toString(), ua: req.headers["user-agent"], enc: req.headers["accept-encoding"] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("safeUrlProblem: sadece https, herkese açık IP, kullanıcı adı yok", () => {
  assert.equal(safeUrlProblem("https://api.ornek.com/x?y=1"), null);
  assert.equal(safeUrlProblem("https://93.184.216.34/"), null);
  assert.match(safeUrlProblem("http://api.ornek.com/")!, /https/);
  assert.match(safeUrlProblem("ftp://x/")!, /https/);
  for (const u of ["https://127.0.0.1/", "https://10.0.0.5/", "https://[::1]/", "https://169.254.169.254/", "https://[::ffff:192.168.1.1]/"])
    assert.match(safeUrlProblem(u)!, /özel\/yerel/, u);
  assert.match(safeUrlProblem("https://a:b@api.ornek.com/")!, /kullanıcı adı/);
  assert.match(safeUrlProblem("api.ornek.com")!, /geçerli/);
});

test("istek gider; yöntem, gövde, çoklu başlıklar ve durum korunur; sıkıştırma istenmez", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert });
  const r = await f(`https://satici.test:${port}/x`, { method: "POST", body: '{"q":1}', headers: { "content-type": "application/json" } });
  assert.equal(r.status, 402);
  assert.equal(r.headers.get("x-yontem"), "POST");
  assert.deepEqual(r.headers.getSetCookie(), ["a=1", "b=2"]);
  const j = (await r.json()) as { body: string; ua: string; enc: string };
  assert.deepEqual(j, { body: '{"q":1}', ua: "Allotr/1", enc: "identity" });
});

test("yönlendirme izlenmez: 3xx olduğu gibi döner", async () => {
  const r = await createSafeFetch({ lookup: toLocal, ca: cert })(`https://satici.test:${port}/yonlendir`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://baska.test/");
});

test("varsayılan DNS araması yerel adrese çözülen adı reddeder (bağlantı kurulmaz)", async () => {
  await assert.rejects(createSafeFetch({ ca: cert })(`https://localhost:${port}/x`), (e: Error) => e instanceof SafeFetchError && /özel\/yerel/.test(e.message));
});

test("IP yazılmış özel adres DNS'e gitmeden reddedilir", async () => {
  await assert.rejects(createSafeFetch({ lookup: toLocal, ca: cert })(`https://127.0.0.1:${port}/x`), /özel\/yerel/);
});

test("cevap boyutu, istek boyutu ve süre sınırlı", async () => {
  const f = createSafeFetch({ lookup: toLocal, ca: cert, maxResponseBytes: 1000, maxRequestBytes: 10, timeoutMs: 300 });
  await assert.rejects(f(`https://satici.test:${port}/buyuk`), /çok büyük/);
  await assert.rejects(f(`https://satici.test:${port}/x`, { method: "POST", body: "12345678901" }), /istek gövdesi/);
  await assert.rejects(f(`https://satici.test:${port}/yavas`), /zaman aşımı/);
});

test("http adresine hiç bağlanılmaz", async () => {
  await assert.rejects(createSafeFetch()("http://satici.test/x"), /sadece https/);
});
