// What was approved can change afterwards: sold answers are looked through, buyers can report a seller, and an admin can try an endpoint.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnlistable } from "@allotrxyz/shared";
import { FlagLog, isUrgent, useWords, wordIn, wordsFromFile } from "../src/scan.ts";
import { sendReport, type FullReport } from "../src/report.ts";
import { seal, readSealPublicKey, readSealPrivateKey, secretContext, unseal } from "../src/seal.ts";
import { createTry, TRY_PATH, type TryRequest } from "../src/try.ts";
import { HOST, KEYS, SECRET, world } from "./helpers.ts";

// Made-up words: our own list isn't in the repository
const words = () => useWords({ urgent: ["red flags?", "kirmizi bayrak"], other: ["blue flags?", "xyzzy"] });
words();

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const json = (v: unknown, status = 200) => Response.json(v, { status });
const settled = () => new Promise((r) => setTimeout(r, 30));

test("the word in an answer is found; an encoded picture isn't read as text", () => {
  assert.equal(wordIn(bytes({ title: "Tonight: online Poker tables" })), "poker");
  assert.equal(wordIn(bytes({ temp: 21, city: "istanbul" })), undefined);
  // The Seller Terms' other bans: looked for in answers, but no reason to refuse a listing (fraud detection is allowed)
  assert.equal(wordIn(bytes({ offer: "Fresh blue-flags, fast" })), "blue flags");
  assert.equal(wordIn(bytes({ offer: "Pure XYZZY" })), "xyzzy");
  assert.equal(isUnlistable({ description: "Finds blue flags" }), false);
  assert.equal(wordIn(bytes({ text: "Some xyzzying, a blue flagship" })), undefined);
  assert.equal(wordIn(bytes({ image: `${"Ab3/".repeat(60)}porn${"x9+Z".repeat(60)}` })), undefined);
});

test("an urgent word is found first, whatever else the answer mentions, and always gets into the report", () => {
  for (const [text, word] of [["Poker, casino and RED-FLAG", "red flag"], ["news: two red flags", "red flags"], ["KIRMIZI BAYRAK haberi", "kirmizi bayrak"], ["Kırmızı bayrak", "kirmizi bayrak"]] as const) {
    const found = wordIn(bytes({ text }));
    assert.deepEqual([found, isUrgent(found!)], [word, true]);
  }
  for (const w of ["poker", "porn", "blue flag", "red flag x"]) assert.equal(isUrgent(w), false);
  const log = new FlagLog();
  for (let i = 0; i < 50; i++) log.add("a", "/x", `w${i}`, 2);
  log.add("a", "/x", "red flag", 3);
  assert.equal(log.all().a!.at(-1)!.word, "red flag");
});

test("the word list comes from a file: a broken one is refused, and without one only the listing rule's words are found", () => {
  assert.deepEqual(wordsFromFile("/w.json", () => '{"urgent":["a b"],"other":[]}'), { urgent: ["a b"], other: [] });
  for (const bad of ['{"urgent":["a"]}', '{"urgent":"a","other":[]}', '{"urgent":[""],"other":[]}', "null", "x"]) assert.throws(() => wordsFromFile("/w.json", () => bad));
  useWords(wordsFromFile(undefined));
  try {
    assert.deepEqual([wordIn(bytes({ t: "red flag, blue flag" })), wordIn(bytes({ t: "red flag, poker" })), isUrgent("red flag")], [undefined, "poker", false]);
  } finally {
    words();
  }
});

test("found words: the last time counts, and an endpoint can't fill the list", () => {
  const log = new FlagLog();
  log.add("a", "/x", "poker", 1);
  log.add("a", "/x", "poker", 9);
  for (let i = 0; i < 50; i++) log.add("a", "/x", `w${i}`, 2);
  log.add("a", "/y", "casino", 3);
  const all = log.all().a!;
  assert.deepEqual(all[0], { path: "/x", word: "poker", at: 9 });
  assert.equal(all.length, 11); // ten for /x, one for /y
});

test("a sold answer that mentions what can't be sold is delivered and flagged; nothing of it is logged; an ordinary or unpaid one isn't flagged", async () => {
  let answer: () => Response = () => json({ text: "Join our casino, code SECRETBONUS" });
  const w = await world({ upstream: async () => answer() });
  try {
    const res = await w.buy("/joke");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /SECRETBONUS/);
    await settled();
    assert.deepEqual(w.flagged, ["/joke casino"]);
    assert.equal(w.logs.some((l) => /casino|SECRETBONUS/i.test(l)), false);
    answer = () => json({ text: "Why did the chicken cross the road?" });
    assert.equal((await w.buy("/joke")).status, 200);
    answer = () => json({ error: "no casino here" }, 500);
    assert.equal((await w.buy("/joke")).status, 502);
    await settled();
    assert.equal(w.flagged.length, 1);
  } finally {
    await w.close();
  }
});

test("a seller's page says where to report it", async () => {
  const w = await world();
  try {
    assert.match(((await (await w.get("/")).json()) as { report: string }).report, /help@example\.com.*https:\/\/weather\.sell\.example/);
  } finally {
    await w.close();
  }
});

test("trying an endpoint: only the panel service, never from outside, and a sealed key opens for its own address only", async () => {
  const key = "k".repeat(40);
  const calls: string[] = [];
  let answer: () => Response = () => json({ temp: 21 });
  const at = { account: "acc", api: "api1", host: HOST, place: { in: "header" as const, name: "X-Api-Key" }, path: "/weather", upstreamPath: "/v1/weather" };
  const request: TryRequest = { ...at, query: [["city", "istanbul"]], secret: seal(SECRET, readSealPublicKey(KEYS.publicKey), secretContext(at)) };
  const tryOut = createTry({
    key, upstream: async (u, init) => { calls.push(`${u} ${new Headers(init.headers).get("x-api-key")}`); return answer(); },
    open: (r) => unseal(r.secret, readSealPrivateKey(KEYS.privateKey), secretContext(r)),
  });
  const ask = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${key}` }, path = TRY_PATH, method = "POST") =>
    tryOut(new Request(`http://127.0.0.1:4050${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }));

  for (const h of [{}, { authorization: "Bearer x" }, { authorization: `Bearer ${key}`, "x-allotr-host": "weather.sell.example" }, { authorization: `Bearer ${key}`, "fly-client-ip": "9.9.9.9" }] as Record<string, string>[])
    assert.equal(await ask(request, h), undefined);
  assert.equal(await ask(request, undefined, "/weather"), undefined);
  assert.equal(await ask(request, undefined, TRY_PATH, "GET"), undefined);
  for (const other of [{ host: "evil.example" }, { upstreamPath: "/echo" }, { account: "other" }, { place: { in: "query", name: "q" } }])
    assert.deepEqual(await (await ask({ ...request, ...other }))!.json(), { ok: false, why: "setup" });
  assert.equal(calls.length, 0);

  assert.deepEqual(await (await ask(request))!.json(), { ok: true, text: '{"temp":21}', cut: false });
  assert.deepEqual(calls, [`https://${HOST}/v1/weather?city=istanbul ${SECRET}`]);
  answer = () => json({ long: "x".repeat(30_000) });
  const long = (await (await ask(request))!.json()) as { text: string; cut: boolean };
  assert.equal(long.text.length, 20_000);
  assert.equal(long.cut, true);
  answer = () => json({ youSent: SECRET });
  assert.deepEqual(await (await ask(request))!.json(), { ok: false, why: "secret_in_answer" });
  answer = () => json({}, 401);
  assert.deepEqual(await (await ask(request))!.json(), { ok: false, why: "key_refused", status: 401 });
});

test("the report: many flagged sellers never make one request larger than the panel service takes, and the sales always go first", async () => {
  const log = new FlagLog();
  for (let api = 0; api < 40; api++) for (let path = 0; path < 5; path++) for (let word = 0; word < 10; word++) log.add(`api_${api}`, `/${"p".repeat(78)}${path}`, `sports betting ${word}`, 1_800_000_000);
  const sent: FullReport[] = [];
  const row = { account: "acc", api: "api_1", day: "2026-12-28", paidCalls: 1, paidSum: "10000", unpaidAnswers: 0 };
  await sendReport("http://panel", "k", { instance: "i", rows: Array.from({ length: 250 }, () => row), problems: { api_1: { why: "timeout", at: 1 } }, flags: log.all(), alerts: ["x"] }, async (_, init) => {
    assert.ok((init!.body as string).length < 60_000);
    sent.push(JSON.parse(init!.body as string) as FullReport);
    return json({ ok: true });
  });
  assert.deepEqual(sent.slice(0, 2).map((p) => [p.rows.length, p.flags]), [[200, undefined], [50, undefined]]);
  assert.deepEqual([sent[0]!.problems, sent[0]!.alerts, sent[1]!.alerts], [{ api_1: { why: "timeout", at: 1 } }, ["x"], undefined]);
  assert.deepEqual(Object.assign({}, ...sent.map((p) => p.flags ?? {})), log.all());
});
