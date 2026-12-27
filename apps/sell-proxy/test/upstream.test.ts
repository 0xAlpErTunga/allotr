// The call to the seller's API: what it may contain, what counts as a usable answer.

import { test } from "node:test";
import assert from "node:assert/strict";
import { containsSecret } from "../src/leak.ts";
import { callUpstream, localUpstream, upstreamFetch, withLocalUpstream, type UpstreamCall } from "../src/upstream.ts";

const SECRET = "sk+live/0123456789==";
const call = (over: Partial<UpstreamCall> = {}): UpstreamCall => ({ host: "api.x.example", path: "/v1/w", query: [["city", "a&b=c\r\nX: 1"]], place: { in: "header", name: "X-Api-Key" }, secret: SECRET, ...over });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const answer = async (r: Response | Error, over: Partial<UpstreamCall> = {}) => {
  const a = await callUpstream(async () => { if (r instanceof Error) throw r; return r; }, call(over));
  return a.kind === "ok" ? { ...a, body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(a.body) } : a;
};

test("the request: fixed host and path, inputs encoded, the key only where the seller put it", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = async (url: string, init: RequestInit) => (seen.push({ url, init }), json({}));
  await callUpstream(f, call());
  assert.equal(seen[0]!.url, "https://api.x.example/v1/w?city=a%26b%3Dc%0D%0AX%3A+1");
  assert.deepEqual(seen[0]!.init.headers, { accept: "application/json", "x-allotr-sell": "1", "x-api-key": SECRET });
  assert.equal(seen[0]!.init.method, "GET");
  await callUpstream(f, call({ place: { in: "query", name: "key" }, query: [] }));
  assert.equal(new URL(seen[1]!.url).searchParams.get("key"), SECRET);
  assert.equal(JSON.stringify(seen[1]!.init.headers).includes("sk+"), false);
  await callUpstream(f, call({ place: { in: "header", name: "Authorization", scheme: "Bearer" } }));
  assert.equal((seen[2]!.init.headers as Record<string, string>).authorization, `Bearer ${SECRET}`);
});

test("only plain JSON with a success status is a result", async () => {
  assert.deepEqual(await answer(json({ a: 1 })), { kind: "ok", body: '{"a":1}' });
  assert.equal((await answer(json({ a: 1 }, 200, { "content-type": "application/vnd.api+json; charset=utf-8" }))).kind, "ok");
  const failed: [Response | Error, number, string][] = [
    [json("<h1>hi</h1>", 200, { "content-type": "text/html" }), 502, "not_json"],
    [json("<h1>hi</h1>"), 502, "not_json"],
    [json(""), 502, "not_json"],
    [new Response(Buffer.from([0x22, 0xff, 0x22]), { headers: { "content-type": "application/json" } }), 502, "not_json"],
    [json({}, 302, { location: "https://evil.example/" }), 502, "redirect"],
    [json({}, 500), 502, "status"], [json({}, 503), 502, "status"], [new Response(null, { status: 204 }), 502, "status"],
    [json({}, 401), 502, "key_refused"], [json({}, 402), 502, "key_refused"], [json({}, 403), 502, "key_refused"],
    [json({ pad: "x".repeat(1_000_001) }), 502, "too_large"],
    [new Error("response too large (at most 1000000 bytes)"), 502, "too_large"],
    [new Error("timed out (12 s)"), 504, "timeout"], [new DOMException("The operation was aborted due to timeout", "TimeoutError"), 504, "timeout"],
    [new Error("connection error: connect ECONNREFUSED 10.0.0.5:443"), 502, "unreachable"],
  ];
  for (const [r, status, why] of failed) {
    const got = await answer(r);
    assert.deepEqual([got.kind, got.kind === "failed" && got.status, got.kind === "failed" && got.why], ["failed", status, why], why);
    assert.equal(JSON.stringify(got).includes("10.0.0.5"), false);
  }
});

test("the buyer's mistake is passed on with a short JSON text, and nothing that names the seller's host", async () => {
  assert.deepEqual(await answer(json({ error: "unknown city" }, 404)), { kind: "client_error", status: 404, body: '{"error":"unknown city"}' });
  assert.deepEqual(await answer(json({ error: "no route on API.x.example" }, 404)), { kind: "client_error", status: 404, body: null });
  assert.deepEqual(await answer(json({ error: "x".repeat(3000) }, 422)), { kind: "client_error", status: 422, body: null });
  assert.deepEqual(await answer(json("<html>", 400, { "content-type": "text/html" })), { kind: "client_error", status: 400, body: null });
  assert.deepEqual(await answer(json({ error: `bad key ${SECRET}` }, 400)), { kind: "client_error", status: 400, body: null });
});

test("an answer that contains the key in any spelling isn't delivered", async () => {
  const bearer = "Bearer abcdef123456";
  const basic = `Basic ${Buffer.from("user:pass1234").toString("base64")}`;
  const spellings: [string, string][] = [
    [JSON.stringify({ headers: { "x-api-key": SECRET } }), SECRET],
    [JSON.stringify({ url: `https://x/?key=${encodeURIComponent(SECRET)}` }), SECRET],
    [`{"k":"${[...SECRET].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"}`, SECRET],
    [`{"${SECRET}":[1]}`, SECRET],
    [JSON.stringify([[[{ deep: [Buffer.from(SECRET).toString("base64")] }]]]), SECRET],
    [JSON.stringify({ token: "abcdef123456" }), bearer],
    [JSON.stringify({ login: "user:pass1234" }), basic],
  ];
  for (const [body, secret] of spellings) assert.deepEqual(await answer(json(body), { secret }), { kind: "failed", status: 502, why: "secret_in_answer" }, body.slice(0, 60));
  assert.equal(containsSecret('{"a":"fine"}', SECRET), false);
});

test("the ways frameworks echo a request: each is recognized, and an ordinary answer isn't", async () => {
  const key = "ab+cd/ef0123456789==";
  const enc = encodeURIComponent(key);
  const echoes: Record<string, unknown> = {
    "Python quote(), which leaves the slash": { next: `https://api.x.example/items?page=2&api_key=${enc.replaceAll("%2F", "/")}` },
    "lower-case percent codes (.NET)": { self: `?api_key=${enc.replace(/%../g, (m) => m.toLowerCase())}` },
    "JSON inside JSON with \\/ (PHP)": { request: JSON.stringify({ key }).replaceAll("/", "\\/") },
    "JSON inside JSON inside JSON with \\u codes": { a: JSON.stringify({ b: JSON.stringify({ key }).replace("+", "\\u002B") }) },
    "a link inside a link": { login: `https://x/?next=${encodeURIComponent(`https://y/?k=${enc}`)}` },
    "a blank written for the plus": { q: key.replace("+", " ") },
    "HTML, named and numbered": { page: `<b>${key.replace("+", "&plus;").replace("/", "&#x2F;").replace("==", "&#61;&equals;")}</b>` },
    "base64 of user:key": { authorization: `Basic ${Buffer.from(`user:${key}`).toString("base64")}` },
    "base64 of a:key:b, URL alphabet": { t: Buffer.from(`ab:${key}:more`).toString("base64url") },
    "base64 broken into lines": { pem: Buffer.from(`x-api-key: ${key}`).toString("base64").replace(/(.{10})/g, "$1\r\n") },
    "hex": { h: Buffer.from(key).toString("hex").toUpperCase() },
    "a backslash before the key": { path: `\\${key}` },
  };
  for (const [name, body] of Object.entries(echoes)) assert.equal((await answer(json(body), { secret: key })).kind, "failed", name);
  // "\\t" + "oken…": the tab takes the first letter
  assert.equal(containsSecret('{"p":"C:\\\\token-0123456789"}', "token-0123456789"), true);
  // What a key in base64 says, and the password in it
  assert.equal(containsSecret('{"user":"u","password":"hunter2hunter2"}', Buffer.from("u:hunter2hunter2").toString("base64")), true);
  const ordinary = { next: "https://api.x.example/items?page=2&q=caf%C3%A9+au+lait", html: "<b>1 &lt; 2 &amp;&amp; &unknown; &#x41;</b> 100% \\ \u00e9 \ud83d\ude00", n: [0, 1.5e10, null], b: Buffer.from("something else entirely").toString("base64") };
  assert.deepEqual(await answer(json(ordinary), { secret: key }), { kind: "ok", body: JSON.stringify(ordinary) });
  assert.deepEqual(await answer(json("\ufeff" + '{"a":1}'), { secret: key }), { kind: "ok", body: '{"a":1}' });
});

test("1 MB of anything is judged in a fraction of the old time", { timeout: 60_000 }, () => {
  const fill = (unit: string) => `[${unit.repeat(Math.floor(999_000 / unit.length))}0]`;
  for (const [name, text] of Object.entries({ numbers: fill("0,"), objects: fill('{"a":1},'), codes: `"${fill("%25")}"`, escapes: `"${fill("\\u0025")}"`, entities: `"${fill("&#x26;")}"`, ampersands: `"${fill("&")}"`, slashes: `"${"\\".repeat(999_000)}"` })) {
    const at = performance.now();
    assert.equal(containsSecret(text, SECRET), false, name);
    // Generous for a busy machine; walking the numbers of such an answer took more than 600 ms
    assert.ok(performance.now() - at < 400, `${name}: ${Math.round(performance.now() - at)} ms`);
  }
});

test("a very deep answer neither crashes the search nor hides the key", async () => {
  const deep = (inner: string) => "[".repeat(5_000) + inner + "]".repeat(5_000);
  assert.equal((await answer(json(deep("1")))).kind, "ok");
  assert.equal((await answer(json(deep(`"${SECRET.replace("s", "\\u0073")}"`)))).kind, "failed");
});

test("private and local addresses can't be reached: written as an IP, or a name that resolves to one", async () => {
  const f = upstreamFetch();
  for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "[::1]", "[::ffff:127.0.0.1]", "2130706433", "localhost"])
    assert.deepEqual(await callUpstream(f, call({ host })), { kind: "failed", status: 502, why: "unreachable" }, host);
});

test("the local setting for development opens this machine only, for one exact name", async () => {
  assert.equal(localUpstream(undefined), undefined);
  for (const bad of ["api.x=http://10.0.0.1:80", "api.x=https://127.0.0.1:4021", "api.x=http://127.0.0.1:4021/path", "api.x=http://127.0.0.1.evil.example:80", "x"]) assert.throws(() => localUpstream(bad), bad);
  const seen: string[] = [];
  const f = withLocalUpstream(async (u) => (seen.push(u), json({})), localUpstream("api.x.example=http://127.0.0.1:1234"));
  await f("https://api.x.example.evil.example/a", {});
  await f("https://other.example/a", {});
  assert.equal(seen.length, 2);
});
