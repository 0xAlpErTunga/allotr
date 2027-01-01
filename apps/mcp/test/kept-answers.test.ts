// Long answers and files: what the agent sees, reading on without paying again, the download link, limits and leftovers.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseUnits } from "viem";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { HEADERS, X402_VERSION, encodeHeader } from "@allotrxyz/shared";
import type { LargerAnswer } from "@allotrxyz/shared/net";
import { readAnswer } from "../src/answer.ts";
import { AllocationBook } from "../src/book.ts";
import { answerLinks, headOf, KeptAnswers, type KeptAnswersOptions } from "../src/kept-answers.ts";
import { createTools, SHOWN_CHARS } from "../src/tools.ts";

const u = (s: string) => parseUnits(s, 6);
const enc = (s: string) => new TextEncoder().encode(s);
const text = (host = "s.example") => ({ text: true, type: "text/plain", name: "a.txt", host });

const running = new AbortController().signal; // of a download that goes on

function shelf(o: Partial<KeptAnswersOptions> = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "answers-"));
  const clock = { now: 1_800_000_000 };
  const logs: string[] = [];
  const make = () => new KeptAnswers({ dir, link: (id) => `https://files.sell.example/${id}`, now: () => clock.now, log: (l) => logs.push(l), ...o });
  return { dir, clock, logs, make, answers: make(), done: () => rmSync(dir, { recursive: true, force: true }) };
}

// A seller at https://s.example that takes one payment and answers with `reply`
type Reply = { body: string | Uint8Array; type?: string; status?: number; receipt?: boolean; disposition?: string };
function world(reply: Reply | ((larger?: LargerAnswer) => Promise<Reply>), o: { free?: boolean; answers?: KeptAnswers; account?: string } = {}) {
  let paid = 0;
  const offer = {
    x402Version: X402_VERSION, resource: { url: "https://s.example/report" },
    accepts: [{ scheme: "exact", network: "eip155:84532", asset: BASE_SEPOLIA_USDC.asset, amount: "1000", payTo: "0x9abd4Fe9df2D580A68A9872e9efbe186a5389368", maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" } }],
  };
  const tools = createTools({
    book: new AllocationBook({ maxTaskBudget: u("1") }),
    apiBase: "http://localhost:4021",
    signer: privateKeyToAccount(generatePrivateKey()),
    policy: { assets: [BASE_SEPOLIA_USDC] },
    approvalThresholdPct: 50,
    ...(o.answers ? { answers: o.answers.for(o.account ?? "acc") } : {}),
    externalFetch: async (_url, init, larger) => {
      const signed = new Headers(init?.headers).has(HEADERS.paymentSignature);
      assert.equal(!!larger, signed, "only the request with the payment may read more than the ordinary size");
      if (!signed && !o.free) return new Response("{}", { status: 402, headers: { [HEADERS.paymentRequired]: encodeHeader(offer) } });
      if (signed) paid++;
      const r = typeof reply === "function" ? await reply(larger) : reply;
      return new Response(r.body as BodyInit, {
        status: r.status ?? 200,
        headers: {
          ...(r.type ? { "content-type": r.type } : {}), ...(r.disposition ? { "content-disposition": r.disposition } : {}),
          ...(signed && r.receipt !== false ? { [HEADERS.paymentResponse]: encodeHeader({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532" }) } : {}),
        },
      });
    },
  });
  return { tools, paid: () => paid, buy: async () => (tools.start_task({ title: "t", budget_usdc: "1" }), await tools.allocate_budget({ agent: "a", amount_usdc: "0.5" }), tools.paid_fetch({ agent: "a", url: "https://s.example/report" })) };
}
const inside = (t: string) => /--- answer from s\.example \(([0-9a-f]{8})\) ---\n([\s\S]*)\n--- end of the answer \(\1\) ---$/.exec(t)?.[2];
const follow = (t: string) => {
  const m = /read_answer \(answer_id: ([\w-]+), from: (\d+)\)/.exec(t);
  return m ? { answer_id: m[1]!, from: Number(m[2]) } : undefined;
};
const linkIn = (t: string) => /https:\/\/files\.sell\.example\/([\w-]+)/.exec(t)?.[1];

test("a short answer is shown whole and not kept", async () => {
  const s = shelf(), w = world({ body: '{"a":1}', type: "application/json" }, { answers: s.answers });
  const r = await w.buy();
  assert.equal(inside(r.text), '{"a":1}');
  assert.doesNotMatch(r.text, /read_answer|files\.sell/);
  assert.deepEqual(readdirSync(s.dir), []);
  s.done();
});

test("a long answer: the agent is told, reads on without paying again, and the pieces make the whole", async () => {
  // Letters of 1 to 4 bytes, so pieces end in the middle of letters if anything is miscounted
  const whole = JSON.stringify(Array.from({ length: 9000 }, (_, i) => `satır ${i} ğüşiöç 漢字 😀`));
  const s = shelf(), w = world({ body: whole, type: "application/json" }, { answers: s.answers });
  const r = await w.buy();
  assert.match(r.text, /paid 0\.001 USDC/);
  assert.match(r.text, /already paid for: read on with read_answer/);
  let got = inside(r.text)!, next = follow(r.text), calls = 0;
  assert.ok(got.length <= SHOWN_CHARS && got.length > SHOWN_CHARS - 2);
  while (next) {
    const p = await w.tools.read_answer(next);
    assert.ok(!p.isError && inside(p.text)!.length <= SHOWN_CHARS, p.text.slice(0, 200));
    got += inside(p.text)!;
    next = follow(p.text);
    assert.ok(++calls < 50);
  }
  assert.equal(got, whole);
  assert.equal(w.paid(), 1);
  // Past the end, from the middle of a letter, from the beginning
  const id = linkIn(r.text)!;
  assert.match((await w.tools.read_answer({ answer_id: id, from: 999_999_999 })).text, /this is the end/);
  const at = Buffer.byteLength(whole.slice(0, whole.indexOf("漢"))) + 1;
  assert.ok(inside((await w.tools.read_answer({ answer_id: id, from: at })).text)!.startsWith("字"));
  assert.ok(whole.startsWith(inside((await w.tools.read_answer({ answer_id: id })).text)!));
  // The link gives the same bytes
  const d = await s.answers.download(id, "GET");
  assert.equal(await d.text(), whole);
  assert.equal(d.headers.get("content-disposition"), 'attachment; filename="report.json"');
  s.done();
});

test("a file: a link instead of broken text, and the bytes are the seller's", async () => {
  const png = new Uint8Array(200_000).map((_, i) => (i * 7) % 256);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const s = shelf(), w = world({ body: png, type: "image/png" }, { answers: s.answers });
  const r = await w.buy();
  assert.match(r.text, /the answer is a file \(image\/png, 200\.0 KB\), not text/);
  assert.equal(inside(r.text), undefined);
  const id = linkIn(r.text)!;
  const d = await s.answers.download(id, "GET");
  assert.deepEqual(new Uint8Array(await d.arrayBuffer()), png);
  assert.equal(d.headers.get("content-type"), "image/png");
  assert.equal(d.headers.get("content-length"), "200000");
  assert.equal(d.headers.get("content-disposition"), 'attachment; filename="report.png"');
  assert.match(d.headers.get("content-security-policy")!, /sandbox/);
  assert.match((await w.tools.read_answer({ answer_id: id })).text, /is a file .*https:\/\/files\.sell\.example\//);
  s.done();
});

test("free answers aren't kept; an unconfirmed payment's answer is; without a shelf the agent is still told", async () => {
  const s = shelf(), long = "x".repeat(50_000);
  const free = await world({ body: long, type: "text/plain" }, { free: true, answers: s.answers }).buy();
  assert.match(free.text, /· free ·[\s\S]*Nothing was paid for it, so the rest isn't kept/);
  assert.deepEqual(readdirSync(s.dir), []);
  const pending = await world({ body: long, type: "text/plain", receipt: false }, { answers: s.answers }).buy();
  assert.match(pending.text, /payment not settled[\s\S]*read_answer/);
  const none = await world({ body: long, type: "text/plain" }).buy();
  assert.match(none.text, /The rest couldn't be kept/);
  assert.equal(inside(none.text)!.length, SHOWN_CHARS);
  s.done();
});

test("an answer cut at the largest size: the agent hears that the end is missing", async () => {
  const s = shelf();
  const w = world(async (larger) => {
    assert.equal(await larger!.room(running), true);
    larger!.onCut("size");
    return { body: enc("ş".repeat(600_000)).subarray(0, 1_199_999), type: "text/plain" }; // ends in the middle of a letter
  }, { answers: s.answers });
  const r = await w.buy();
  assert.match(r.text, /only the first 1\.2 MB of the answer arrived, the end is missing: it is larger than what Allotr takes/);
  const last = await w.tools.read_answer({ answer_id: linkIn(r.text)!, from: 1_199_000 });
  assert.match(last.text, /this is the end/);
  assert.equal(inside(last.text), "ş".repeat(499));
  s.done();
});

test("large answers wait for a place: one per account, two in all, sixty an hour; places come back when a call ends", async () => {
  const gates: (() => void)[] = [];
  let inside = 0, most = 0;
  const reply = async (larger?: LargerAnswer): Promise<Reply> => {
    await larger!.room(running);
    most = Math.max(most, ++inside);
    await new Promise<void>((r) => gates.push(r));
    inside--;
    return { body: "ok", type: "text/plain" };
  };
  const one = world(reply);
  await one.tools.start_task({ title: "t", budget_usdc: "1" });
  await one.tools.allocate_budget({ agent: "a", amount_usdc: "0.5" });
  const mine = Array.from({ length: 3 }, (_, i) => one.tools.paid_fetch({ agent: "a", url: `https://s.example/r${i}` }));
  const settle = () => new Promise((r) => setTimeout(r, 80));
  await settle();
  assert.equal(inside, 1);
  const others = Array.from({ length: 5 }, () => world(reply).buy());
  await settle();
  assert.equal(inside, 2);
  while (gates.length) (gates.splice(0).forEach((g) => g()), await settle());
  for (const r of await Promise.all([...mine, ...others])) assert.match(r.text, /HTTP 200/);
  assert.equal(most, 2);
  // Someone who gives up waiting leaves no place taken
  const w = world(async (larger) => (void larger!.room(running), { body: "ok", type: "text/plain" }));
  for (let i = 0; i < 8; i++) assert.match((await w.buy().catch((e: Error) => ({ text: e.message }))).text, /HTTP 200|task/);
  assert.equal(await Promise.race([world(async (l) => (await l!.room(running), { body: "ok" })).buy().then(() => "got it"), settle().then(() => "stuck")]), "got it");
  const got: boolean[] = [], many = world(async (l) => (got.push(await l!.room(running)), { body: "ok" }));
  await many.tools.start_task({ title: "t", budget_usdc: "1" });
  await many.tools.allocate_budget({ agent: "a", amount_usdc: "0.5" });
  for (let i = 0; i < 61; i++) await many.tools.paid_fetch({ agent: "a", url: `https://s.example/r${i}` });
  assert.deepEqual([got.slice(0, 60).every(Boolean), got[60]], [true, false]);
});

test("places: an account that had none comes before an account that had one; a download that ended waits for nothing", async () => {
  const order: string[] = [], gates: (() => void)[] = [];
  const over = new AbortController();
  const calls = async (name: string, n: number, signal = running) => {
    const w = world(async (l) => {
      if (!(await l!.room(signal))) return order.push(`${name}: no`), { body: "x" };
      order.push(name);
      await new Promise<void>((r) => gates.push(r));
      return { body: "ok" };
    });
    await w.tools.start_task({ title: "t", budget_usdc: "1" });
    await w.tools.allocate_budget({ agent: "a", amount_usdc: "0.5" });
    return Array.from({ length: n }, (_, i) => w.tools.paid_fetch({ agent: "a", url: `https://s.example/r${i}` }));
  };
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const all = [await calls("a", 3), await calls("b", 3)];
  await settle();
  all.push(await calls("ended", 1, over.signal), await calls("c", 1));
  await settle();
  over.abort();
  gates.shift()!(); // a's place: a has more calls waiting, but c had none yet
  await settle();
  assert.deepEqual(order, ["a", "b", "ended: no", "c"]);
  while (gates.length) (gates.splice(0).forEach((g) => g()), await settle());
  await Promise.all(all.flat());
});

test("a paid answer isn't lost when keeping it fails, and one with only spaces at its beginning isn't called empty", async () => {
  const s = shelf({ volume: () => { throw new Error("EIO"); } });
  const r = await world({ body: "x".repeat(30_000), type: "text/plain" }, { answers: s.answers }).buy();
  assert.ok(!r.isError);
  assert.match(r.text, /paid 0\.001 USDC[\s\S]*The rest couldn't be kept/);
  assert.equal(inside(r.text)!.length, SHOWN_CHARS);
  assert.match(s.logs.join(), /EIO/);
  s.done();
  const spaces = " ".repeat(1_100_000);
  assert.doesNotMatch((await world({ body: `${spaces}x`, type: "text/plain" }).buy()).text, /empty answer/);
  assert.match((await world({ body: spaces, type: "text/plain" }).buy()).text, /empty answer/);
});

// ── The shelf ───────────────────────────────────────────────────────────────

test("shelf: another account, a wrong id and a run-out answer get nothing; a restart keeps the rest", async () => {
  const s = shelf(), bytes = enc("secret words ".repeat(20_000));
  const k = (await s.answers.keep("a", bytes, text()))!;
  assert.ok(await s.answers.read("a", k.id, 0, 10));
  assert.equal(await s.answers.read("b", k.id, 0, 10), null);
  for (const id of ["", "x".repeat(32), "../../etc/passwd", `${k.id}x`]) assert.equal((await s.answers.download(id, "GET")).status, 404);
  // On the disk: neither the text nor the id nor the account
  const [file] = readdirSync(s.dir);
  const raw = readFileSync(join(s.dir, file!));
  assert.ok(!raw.includes("secret") && !raw.includes("s.example") && !raw.includes(k.id) && !file!.includes(k.id));
  writeFileSync(join(s.dir, "1-x.part"), "half"); // left by a crash
  s.clock.now += 86_000;
  const again = s.make();
  assert.deepEqual(readdirSync(s.dir), [file]);
  assert.equal((await again.read("a", k.id, 0, 12))!.text, "secret words");
  s.clock.now += 500;
  assert.equal(await again.read("a", k.id, 0, 12), null);
  assert.equal((await again.download(k.id, "GET")).status, 404);
  again.sweep();
  assert.deepEqual(readdirSync(s.dir), []);
  s.done();
});

test("shelf: a changed or shortened file isn't handed out", async () => {
  const s = shelf();
  const k = (await s.answers.keep("a", new Uint8Array(150_000).fill(65), text()))!;
  const path = join(s.dir, readdirSync(s.dir)[0]!), whole = readFileSync(path);
  const bad = Buffer.from(whole);
  bad[100_000]! ^= 1;
  writeFileSync(path, bad);
  await assert.rejects(s.answers.read("a", k.id, 70_000, 10));
  await assert.rejects((await s.answers.download(k.id, "GET")).arrayBuffer());
  writeFileSync(path, whole.subarray(0, 140_000));
  await assert.rejects((await s.answers.download(k.id, "GET")).arrayBuffer());
  s.done();
});

test("shelf: limits per account and in all; the account that keeps the most gives way, oldest first", async () => {
  const s = shelf({ maxPerAccount: 40_000, volume: () => ({ total: 700_000, free: 700_000 }) }); // room for six: each counts as at least 16,384
  const put = async (a: string, n: number) => (s.clock.now++, (await s.answers.keep(a, new Uint8Array(n), text()))?.id);
  const has = async (a: string, id?: string) => !!id && !!(await s.answers.read(a, id, 0, 1));
  const small = await put("small", 5_000);
  const a = [await put("a", 15_000), await put("a", 15_000), await put("a", 15_000)];
  assert.deepEqual([await has("a", a[0]), await has("a", a[1]), await has("a", a[2])], [false, true, true]); // its own limit
  const b = [await put("b", 15_000), await put("b", 15_000)];
  const c = await put("c", 15_000);
  const d = await put("d", 15_000); // over the limit for all: from a, not from "small"
  assert.ok(await has("small", small) && await has("c", c) && await has("d", d));
  assert.equal([await has("a", a[1]), await has("a", a[2]), await has("b", b[0]), await has("b", b[1])].filter(Boolean).length, 3);
  assert.equal(await put("e", 41_000), undefined);
  s.answers.forget("a");
  assert.equal(await has("a", a[2]), false);
  s.done();
  const full = shelf({ volume: () => ({ total: 1_000_000, free: 250_000 }) });
  assert.equal(await full.answers.keep("a", new Uint8Array(1000), text()), null); // the databases keep their space
  full.done();
});

test("shelf: many accounts with one answer each don't keep a new one out", async () => {
  const s = shelf({ volume: () => ({ total: 1_000_000, free: 900_000 }) });
  for (let i = 0; i < 20; i++) assert.ok(await s.answers.keep(`x${i}`, new Uint8Array(20_000), text()));
  s.done();
});

test("shelf: a link has an end: how often, and how many at once", async () => {
  const s = shelf(), k = (await s.answers.keep("a", new Uint8Array(500_000), text()))!;
  const open = await Promise.all([1, 2, 3, 4].map(() => s.answers.download(k.id, "GET")));
  assert.deepEqual(open.map((r) => r.status), [200, 200, 200, 429]);
  await open[0]!.body!.cancel();
  await open[1]!.arrayBuffer();
  for (let i = 0; i < 17; i++) assert.equal((await (await s.answers.download(k.id, "GET")).arrayBuffer()).byteLength, 500_000);
  assert.equal((await s.answers.download(k.id, "GET")).status, 410);
  assert.equal((await s.answers.download(k.id, "HEAD")).headers.get("content-length"), "500000");
  assert.equal((await s.answers.download(k.id, "POST")).status, 405);
  s.done();
});

test("shelf: an answer whose payment wasn't confirmed goes first, and pushes out nothing that was paid for; a restart remembers", async () => {
  const s = shelf({ volume: () => ({ total: 640_000, free: 640_000 }) }); // room for five small ones
  const put = async (a: string, paid: boolean) => (s.clock.now++, (await s.answers.keep(a, new Uint8Array(100), text(), paid))?.id);
  const paid = [await put("a", true), await put("a", true), await put("b", true), await put("c", true)];
  const not = await put("d", false);
  const newer = await put("e", false);
  assert.ok(newer && !(await s.answers.read("d", not!, 0, 1)));
  const again = s.make();
  assert.ok(await again.keep("f", new Uint8Array(100), text(), true));
  assert.equal(await again.read("e", newer, 0, 1), null);
  assert.equal(await again.keep("g", new Uint8Array(100), text(), false), null);
  for (const [i, id] of paid.entries()) assert.ok(await again.read("aabc"[i]!, id!, 0, 1));
  s.done();
});

test("shelf: answers that arrive together don't share the same free space", async () => {
  const s = shelf({ volume: () => ({ total: 10_000_000, free: 2_700_000 }) }); // 2,500,000 stay free
  const got = await Promise.all([1, 2, 3, 4].map((i) => s.answers.keep(`x${i}`, new Uint8Array(90_000), text())));
  assert.equal(got.filter(Boolean).length, 2);
  s.done();
});

test("downloads: with all places taken the slowest one ends, not the newcomer; a removed answer's downloads end too", async () => {
  const s = shelf();
  const ids: string[] = [];
  for (let i = 0; i < 21; i++) ids.push((await s.answers.keep(`x${i}`, new Uint8Array(300_000), text()))!.id);
  const readers = [];
  for (let i = 0; i < 60; i++) readers.push((await s.answers.download(ids[Math.floor(i / 3)]!, "GET")).body!.getReader());
  for (const [i, r] of readers.entries()) if (i !== 7) await r.read();
  assert.equal((await s.answers.download(ids[20]!, "GET")).status, 429); // all of them have just begun
  s.clock.now += 11;
  const mine = await s.answers.download(ids[20]!, "GET");
  assert.equal(mine.status, 200);
  await assert.rejects(readers[7]!.read(), /ended/);
  await readers[8]!.read();
  s.answers.forget("x0");
  await assert.rejects(readers[0]!.read(), /ended/);
  assert.equal((await mine.arrayBuffer()).byteLength, 300_000);
  for (const [i, r] of readers.entries()) if (i > 8) await r.cancel();
  s.done();
});

test("downloads: a reader that takes nothing for half a minute is let go", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const s = shelf(), k = (await s.answers.keep("a", new Uint8Array(300_000), text()))!;
  const r = (await s.answers.download(k.id, "GET")).body!.getReader();
  await r.read();
  s.clock.now += 25;
  mock.timers.tick(5000);
  await r.read();
  s.clock.now += 31;
  mock.timers.tick(5000);
  mock.timers.reset();
  await assert.rejects(r.read(), /ended/);
  s.done();
});

test("links: by their own host, or by path at our address", async () => {
  const s = shelf(), k = (await s.answers.keep("a", enc("hello"), text()))!;
  const own = answerLinks({ answers: s.answers, base: "https://files.sell.example/" });
  const ask = (h: (r: Request) => Promise<Response> | null, url: string) => h(new Request(url, { headers: { host: new URL(url).host } }));
  assert.equal(await (await ask(own, `https://files.sell.example/${k.id}`))!.text(), "hello");
  assert.equal(ask(own, `https://weather.sell.example/${k.id}`), null);
  assert.equal(ask(own, `https://app.example/files/${k.id}`), null);
  const path = answerLinks({ answers: s.answers, base: "https://app.example/files/" });
  assert.equal(await (await ask(path, `https://app.example/files/${k.id}`))!.text(), "hello");
  assert.equal(ask(path, "https://app.example/app/"), null);
  assert.equal(ask(path, `https://weather.sell.example/files/${k.id}`), null); // a seller may have such a path
  s.done();
});

// ── Text or file ────────────────────────────────────────────────────────────

test("readAnswer: what is text and what is a file", () => {
  const kind = (body: string | Uint8Array, type: string | null, url = "https://s.example/x", cd: string | null = null, encoding?: string) => {
    const given = Object.entries({ "content-type": type, "content-disposition": cd, "content-encoding": encoding }).filter((e): e is [string, string] => !!e[1]);
    const a = readAnswer(typeof body === "string" ? enc(body) : body, { get: (n: string) => given.find(([k]) => k === n)?.[1] ?? null } as Headers, url);
    return `${a.text ? new TextDecoder().decode(a.bytes) : "file"}|${a.type}|${a.name}`;
  };
  assert.equal(kind('{"a":"ş"}', "application/json; charset=utf-8", "https://s.example/v1/prices.json?key=1"), '{"a":"ş"}|text/plain|prices.json');
  assert.equal(kind("plain", null), "plain|text/plain|x.txt");
  assert.equal(kind("<script>", "text/html", "https://s.example/"), "<script>|text/plain|answer.txt"); // never a page of ours
  assert.equal(kind("a,b", "application/octet-stream"), "a,b|text/plain|x.txt");
  assert.equal(kind("%PDF-1.7 all ascii", "application/octet-stream"), "file|application/pdf|x.pdf");
  assert.equal(kind(new Uint8Array([1, 0, 2, 255]), "application/x-msdownload", "https://s.example/setup.exe"), "file|application/octet-stream|setup.bin");
  assert.equal(kind(new Uint8Array([1, 0, 2, 255]), null, "https://s.example/x", 'attachment; filename="../../My report.pdf\r\n"'), "file|application/octet-stream|My-report.bin");
  assert.equal(kind(new Uint8Array([0xfe, 0x20]), "text/plain; charset=windows-1254"), "ş |text/plain|x.txt");
  assert.equal(kind(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), "text/plain"), "a|text/plain|x.txt");
  assert.equal(kind(new Uint8Array([0x61, 0xff]), "text/plain"), "a\ufffd|text/plain|x.txt");
  // A mark that a text can begin with; bytes said to be text that aren't; compressed although we asked for none
  assert.equal(kind("ID3,name\n1,a", "text/csv"), "ID3,name\n1,a|text/plain|x.csv");
  assert.equal(kind(new Uint8Array([0x49, 0x44, 0x33, 4, 0]), null), "file|audio/mpeg|x.mp3");
  assert.equal(kind(new Uint8Array([0x61, 0, 0xff]), "text/plain"), "file|application/octet-stream|x.bin");
  assert.equal(kind(new Uint8Array(1000).fill(0xff), "application/json"), "file|application/octet-stream|x.bin");
  assert.equal(readAnswer(new Uint8Array(9_000_000).fill(0x80), new Headers({ "content-type": "text/plain; charset=windows-1252" }), "https://s.example/x").bytes.length, 9_000_000);
  assert.equal(kind(new Uint8Array([0x1f, 0x8b, 8]), "application/json", undefined, null, "gzip"), "file|application/gzip|x.gz");
  assert.equal(kind("x", "constructor"), "x|text/plain|x.txt");
  assert.equal(kind(new Uint8Array([0, 255]), "constructor"), "file|application/octet-stream|x.bin");
  assert.equal(headOf(enc("ab😀"), 3), "ab");
});

test("what a closed seller sold isn't handed out any more, to nobody, and comes back when it is opened again", async () => {
  const shut = new Set<string>(), s = shelf({ closed: (host, payTo) => shut.has(host) || shut.has(payTo ?? "") });
  const mine = s.answers.for("acc1"), file = { text: false, type: "image/png", name: "x.png", host: "evil.example", payTo: "0xabc" };
  const a = (await mine.keep(new Uint8Array(3000), file, true))!, t = (await mine.keep(enc("long text"), text("evil.example"), true))!, other = (await mine.keep(enc("other"), text("fine.example"), true))!;
  const get = async (k: { id: string }, method = "GET") => { const r = await s.answers.download(k.id, method); const size = (await r.arrayBuffer()).byteLength; return [r.status, size > 200]; };
  assert.deepEqual(await get(a), [200, true]);
  for (const why of ["evil.example", "0xabc"]) {
    shut.add(why);
    assert.deepEqual([await get(a), await get(a, "HEAD")], [[403, false], [403, false]]);
    shut.delete(why);
  }
  shut.add("evil.example");
  assert.equal(await mine.read(t.id, 0, 100), null);
  assert.equal((await mine.read(other.id, 0, 100))?.text, "other");
  shut.clear();
  assert.equal((await mine.read(t.id, 0, 100))?.text, "long text");
  s.done();
});
