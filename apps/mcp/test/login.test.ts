// Sign-in paths: email code (attempt and send limits), sessions, Google identity token verification.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { openMcpDatabase } from "../src/sqlite.ts";
import { EmailLogin, LoginError, ResendMailer, Sessions, type Mailer } from "../src/login.ts";
import { GoogleLogin } from "../src/google.ts";
import { noticeEmail, signInCodeEmail, walletChangedEmail, welcomeEmail } from "../src/emails.ts";

const B = "browser-aaaaaaaaaaaaaaaaaaaa"; // the id in the asking browser's cookie

function emailWorld() {
  const db = openMcpDatabase(":memory:");
  let clock = 1_800_000_000;
  const sent: { to: string; text: string }[] = [];
  const mailer: Mailer = { send: async (m) => void sent.push(m) };
  const login = new EmailLogin({ store: db.auth, mailer, now: () => clock });
  const lastCode = () => /(\d{6})/.exec(sent[sent.length - 1].text)![1];
  return { db, login, sent, lastCode, tick: (s: number) => (clock += s), now: () => clock };
}

test("email code: the right code passes once; wrong-code limit; expiry; send limit; no plain code in the database", async () => {
  const w = emailWorld();
  await assert.rejects(w.login.start("not-an-address", B), LoginError);
  await w.login.start("  Ali@Example.COM ", B);
  assert.equal(w.sent[0].to, "ali@example.com");
  const code = w.lastCode();
  assert.equal(JSON.stringify(w.db.auth.emailCode("ali@example.com")).includes(code), false);
  assert.throws(() => w.login.verify("ali@example.com", "000000" === code ? "111111" : "000000", B), /wrong code/);
  assert.equal(w.login.verify("ALI@example.com", code, B), "ali@example.com");
  assert.throws(() => w.login.verify("ali@example.com", code, B), /invalid/); // single-use

  await assert.rejects(w.login.start("ali@example.com", B), /wait/); // within 30 s
  w.tick(31);
  await w.login.start("ali@example.com", B);
  const c2 = w.lastCode();
  for (let i = 0; i < 5; i++) assert.throws(() => w.login.verify("ali@example.com", c2 === "123456" ? "654321" : "123456", B), LoginError);
  assert.throws(() => w.login.verify("ali@example.com", c2, B), /attempts/); // after 5 wrong ones even the right code fails

  w.tick(31);
  await w.login.start("ali@example.com", B);
  const c3 = w.lastCode();
  w.tick(601);
  assert.throws(() => w.login.verify("ali@example.com", c3, B), /expired/);

  for (let i = 0; i < 2; i++) (w.tick(31), await w.login.start("ali@example.com", B));
  w.tick(31);
  await assert.rejects(w.login.start("ali@example.com", B), /an hour/); // 5 per hour
  w.tick(3600);
  await w.login.start("ali@example.com", B);
});

test("session: the plain token isn't stored, expires, is deleted", () => {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "a1" });
  let clock = 1000;
  const s = new Sessions({ store: db.auth, now: () => clock, ttlSeconds: 60 });
  const { token, csrf } = s.create("a1");
  assert.deepEqual(s.get(token), { account: "a1", csrf, since: 1000 });
  assert.equal(db.auth.session(token, clock), undefined); // not found by the plain token (hash stored)
  clock += 61;
  assert.equal(s.get(token), undefined);
  clock -= 61;
  s.destroy(token);
  assert.equal(s.get(token), undefined);
});

test("Google: the identity token is verified by signature, iss, aud, expiry and nonce; email verification is reported", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  let clock = 1_800_000_000;
  const jwt = (claims: Record<string, unknown>, kid = "k1", key = privateKey) => {
    const h = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
    const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${h}.${p}.${sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key).toString("base64url")}`;
  };
  let jwksCalls = 0;
  let tokenBody: URLSearchParams | undefined;
  let idToken = "";
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).includes("certs")) return (jwksCalls++, new Response(JSON.stringify({ keys: [jwk] }), { headers: { "cache-control": "public, max-age=600" } }));
    tokenBody = new URLSearchParams(String(init?.body));
    return new Response(JSON.stringify({ id_token: idToken }));
  }) as typeof fetch;
  const g = new GoogleLogin({ clientId: "cid.apps.googleusercontent.com", clientSecret: "s", redirectUri: "https://mcp.test/login/google/callback", fetch: fakeFetch, now: () => clock });
  const { url, flow } = g.begin();
  const u = new URL(url);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("nonce"), flow.nonce);
  const good = { iss: "https://accounts.google.com", aud: "cid.apps.googleusercontent.com", exp: clock + 300, sub: "g-123", email: "Ali@Gmail.com", email_verified: true, nonce: flow.nonce };

  idToken = jwt(good);
  assert.deepEqual(await g.finish("code", flow), { sub: "g-123", email: "ali@gmail.com", emailVerified: true });
  assert.equal(tokenBody?.get("code_verifier"), flow.verifier);
  assert.deepEqual(await g.verifyIdToken(jwt({ ...good, email_verified: false }), flow.nonce), { sub: "g-123", email: "ali@gmail.com", emailVerified: false });
  assert.equal(jwksCalls, 1); // keys cached

  await assert.rejects(g.verifyIdToken(jwt({ ...good, aud: "other" }), flow.nonce), /this app/);
  await assert.rejects(g.verifyIdToken(jwt({ ...good, iss: "https://evil.example" }), flow.nonce), /wasn't issued by Google/);
  await assert.rejects(g.verifyIdToken(jwt({ ...good, exp: clock - 120 }), flow.nonce), /expired/);
  await assert.rejects(g.verifyIdToken(jwt(good), "other-nonce"), /nonce/);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await assert.rejects(g.verifyIdToken(jwt(good, "k1", other), flow.nonce), /signature/);
  await assert.rejects(g.verifyIdToken(jwt(good, "missing"), flow.nonce), /couldn't find/);
});

test("ResendMailer: on a rejected request the reason is logged, the address masked, the user gets a generic error", async () => {
  const lines: string[] = [];
  const fake = (async () =>
    new Response(JSON.stringify({ name: "validation_error", message: "The allotr.xyz domain is not verified (to: person@example.org)" }), { status: 403 })) as typeof fetch;
  const m = new ResendMailer({ apiKey: "test", from: "Allotr <no-reply@allotr.xyz>", fetch: fake, log: (l) => lines.push(l) });
  await assert.rejects(m.send({ to: "person@example.org", subject: "s", text: "t" }), /HTTP 403/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not verified/);
  assert.doesNotMatch(lines[0], /person@example\.org/);
});

test("email code: wrong codes are counted per address over 24 h, across new codes", async () => {
  const w = emailWorld();
  const wrong = (code: string) => (code === "123456" ? "654321" : "123456");
  let fails = 0;
  // 3 codes × 5 wrong attempts = 15 → locked, even though each code still had its own attempts budget
  for (let round = 0; round < 3; round++) {
    await w.login.start("bob@example.com", B);
    const c = w.lastCode();
    for (let i = 0; i < 5; i++) {
      fails++;
      assert.throws(() => w.login.verify("bob@example.com", wrong(c), B), fails >= 15 ? /24 hours/ : /wrong code/);
    }
    w.tick(31);
  }
  await assert.rejects(w.login.start("bob@example.com", B), /24 hours/); // no new code (nor email) while locked
  const before = w.sent.length;
  w.tick(86_400);
  await w.login.start("bob@example.com", B); // the window passed
  assert.equal(w.sent.length, before + 1);
  assert.equal(w.login.verify("bob@example.com", w.lastCode(), B), "bob@example.com");
});

test("email code: a code belongs to the browser that asked; another browser can't use it, replace it, use up its attempts or lock the address", async () => {
  const w = emailWorld();
  const wrong = (code: string) => (code === "123456" ? "654321" : "123456");
  const victim = "victim-browser-aaaaaaaaaaaa", other = "other-browser-aaaaaaaaaaaaa";
  await w.login.start("vic@example.com", victim);
  const code = w.lastCode();
  // Without the cookie, or from a browser that asked for nothing: the plain "invalid" answer, and nothing is counted
  for (let i = 0; i < 40; i++) {
    assert.throws(() => w.login.verify("vic@example.com", wrong(code), undefined), /invalid/);
    assert.throws(() => w.login.verify("vic@example.com", i ? wrong(code) : code, other), /invalid/); // not even the right code
  }
  assert.equal(w.db.auth.emailCode("vic@example.com")!.failCount, 0);
  // Another browser asking for the same address gets its own code; the first one stays pending
  w.tick(31);
  await w.login.start("vic@example.com", other);
  // That browser guessing wrong until it is locked out (3 codes × 5) doesn't lock the first browser
  let fails = 0;
  for (let round = 0; round < 3; round++) {
    if (round) (w.tick(31), await w.login.start("vic@example.com", other));
    for (let i = 0; i < 5; i++) assert.throws(() => w.login.verify("vic@example.com", "abc", other), ++fails >= 15 ? /24 hours/ : /wrong code/);
  }
  w.tick(31);
  await assert.rejects(w.login.start("vic@example.com", other), /24 hours/);
  assert.equal(w.login.verify("vic@example.com", code, victim), "vic@example.com");
});

test("email code: once an address saw a day's worth of wrong codes, each code gets one try (a guesser changing browsers), and the owner still signs in", async () => {
  const w = emailWorld();
  for (let n = 0; n < 3; n++) {
    await w.login.start("vic@example.com", `guesser-${n}-aaaaaaaaaaaaaaaa`);
    for (let i = 0; i < 5; i++) assert.throws(() => w.login.verify("vic@example.com", "abc", `guesser-${n}-aaaaaaaaaaaaaaaa`), /wrong code/);
    w.tick(31);
  }
  await w.login.start("vic@example.com", "guesser-3-aaaaaaaaaaaaaaaa");
  assert.throws(() => w.login.verify("vic@example.com", "abc", "guesser-3-aaaaaaaaaaaaaaaa"), /wrong code/);
  assert.throws(() => w.login.verify("vic@example.com", w.lastCode(), "guesser-3-aaaaaaaaaaaaaaaa"), /attempts/); // one try per code now
  w.tick(3600); // the hourly send limit (shared by everyone asking for this address) passed
  await w.login.start("vic@example.com", B);
  assert.equal(w.login.verify("vic@example.com", w.lastCode(), B), "vic@example.com");
});

test("email code: a check that fails after the right code leaves the code usable; a code pending in the old per-address row is no longer accepted", async () => {
  const w = emailWorld();
  await w.login.start("new@example.com", B);
  const code = w.lastCode();
  for (let i = 0; i < 6; i++) assert.throws(() => w.login.verify("new@example.com", code, B, undefined, () => { throw new Error("no invite"); }), /no invite/);
  assert.equal(w.login.verify("new@example.com", code, B), "new@example.com");
  // A row written before codes were bound to browsers: reading it doesn't break, its code just doesn't sign in
  w.db.auth.saveEmailCode({ email: "old@example.com", codeHash: "ab".repeat(32), expiresAt: w.now() + 600, attempts: 0, sentWindowStart: w.now() - 100, sentCount: 1 });
  assert.throws(() => w.login.verify("old@example.com", "123456", B), /invalid/);
  w.tick(31);
  await w.login.start("old@example.com", B);
  assert.equal(w.login.verify("old@example.com", w.lastCode(), B), "old@example.com");
});

test("sessions slide: used within 30 days they're extended (at most once a day), but never past 90 days after sign-in", () => {
  const db = openMcpDatabase(":memory:");
  let clock = 1_800_000_000;
  const day = 86_400;
  db.accounts.create({ id: "acc-1" });
  db.accounts.create({ id: "acc-2" });
  const s = new Sessions({ store: db.auth, now: () => clock });
  const { token } = s.create("acc-1");
  assert.equal(s.renew(token), undefined); // just created: nothing to extend
  clock += 12 * 3600;
  assert.equal(s.renew(token), undefined); // under a day since the last extension: no write, no cookie
  clock += 20 * day;
  assert.equal(s.renew(token), 30 * day); // extended to 30 days from now
  clock += 29 * day;
  assert.ok(s.get(token)); // would have expired at day 30 without the extension
  for (let i = 0; i < 4; i++) {
    clock += 20 * day;
    s.renew(token);
  }
  // 9.5 + 20×4 = ~110 days after sign-in: the 90-day cap stopped the extensions
  assert.equal(s.get(token), undefined);
  assert.equal(s.renew(token), undefined);
  assert.equal(s.renew(undefined), undefined);
  // unused for 30 days → expired
  const b = s.create("acc-2").token;
  clock += 30 * day + 1;
  assert.equal(s.get(b), undefined);
});

test("emails: sign-in code in the page's language, HTML escaped, plain-text alternative, safety line", () => {
  const en = signInCodeEmail("en", "042137", 10);
  assert.equal(en.subject, "042137 is your Allotr sign-in code");
  assert.match(en.text, /042137/);
  assert.match(en.text, /10 minutes/);
  assert.match(en.html, /042137/);
  assert.match(en.html, /<html lang="en">/);
  assert.match(en.html, /never ask for your recovery phrase or private key/);
  assert.match(en.html, /https:\/\/allotr\.xyz\/email\/logo\.png/);
  const tr = signInCodeEmail("tr", "042137", 10);
  assert.equal(tr.subject, "Allotr giriş kodun: 042137");
  assert.match(tr.html, /<html lang="tr">/);
  assert.match(tr.text, /10 dakika/);
  const w = welcomeEmail("en", "https://app.allotr.xyz/app/", "https://app.allotr.xyz/mcp");
  assert.match(w.text, /Gemini with https:\/\/app\.allotr\.xyz\/mcp\./);
  assert.match(w.html, /href="https:\/\/app\.allotr\.xyz\/app\/"/);
  assert.match(w.text, /1\. Link your crypto wallet/);
  const wallet = "0x1111111111111111111111111111111111111111";
  for (const lang of ["en", "tr", "de", "es", "ru", "ja", "ko", "zh"] as const)
    for (const change of ["added", "removed"] as const) {
      const c = walletChangedEmail(lang, { change, wallet, when: "2026-12-30 10:00 UTC", accountUrl: "https://app.allotr.xyz/app/account" });
      assert.match(c.text, new RegExp(wallet));
      assert.match(c.text, /2026-12-30 10:00 UTC/);
      assert.match(c.text, /security@allotr\.xyz/);
      assert.match(c.html, /href="https:\/\/app\.allotr\.xyz\/app\/account"/);
    }
  // seller-controlled text (a domain, a suspension reason) can't inject markup
  const n = noticeEmail("en", { subject: "Allotr: x suspended", paragraphs: [`Reason: <img src=x onerror=alert(1)> & "q"`], url: "https://app.allotr.xyz/app/sellers/directory" });
  assert.doesNotMatch(n.html, /<img src=x/);
  assert.match(n.html, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;q&quot;/);
  assert.match(n.text, /<img src=x/); // plain text stays as is
});

test("ResendMailer: sends the HTML version and the reply-to address", async () => {
  let body: Record<string, unknown> = {};
  const fake = (async (_url: string, init: RequestInit) => ((body = JSON.parse(String(init.body))), new Response("{}", { status: 200 }))) as unknown as typeof fetch;
  const m = new ResendMailer({ apiKey: "test", from: "Allotr <no-reply@allotr.xyz>", replyTo: "Allotr <hello@allotr.xyz>", fetch: fake });
  await m.send({ to: "a@example.org", ...signInCodeEmail("en", "123456", 10) });
  assert.equal(body.from, "Allotr <no-reply@allotr.xyz>");
  assert.equal(body.reply_to, "Allotr <hello@allotr.xyz>");
  assert.match(String(body.html), /123456/);
  assert.match(String(body.text), /123456/);
  const plain = new ResendMailer({ apiKey: "test", from: "Allotr <no-reply@allotr.xyz>", fetch: fake });
  await plain.send({ to: "a@example.org", subject: "s", text: "t" });
  assert.equal("reply_to" in body, false);
  assert.equal("html" in body, false);
});

test("email code: the email is in the requested language", async () => {
  const w = emailWorld();
  await w.login.start("tr@example.com", B, "tr");
  assert.match(w.sent[0].text, /Giriş kodun/);
  w.tick(31);
  await w.login.start("en@example.com", B);
  assert.match(w.sent[1].text, /Your sign-in code/);
});

test("email code limits: per inbox whatever the spelling, per network, and all together; a browser that signed in before keeps its own allowance", async () => {
  const w = emailWorld();
  const from = (n: number) => ({ ip: `203.0.113.${n}` });
  const start = (email: string, asker = {}) => w.login.start(email, B, "en", undefined, asker);
  const too = (code: string) => (e: unknown) => e instanceof LoginError && e.code === code;
  // One inbox: 5 to a network, 10 to all networks, however the address is written
  const spellings = ["ayse.y@gmail.com", "a.y.s.e.y@gmail.com", "ayse.y+1@gmail.com", "aysey+shop@googlemail.com", "ayseY@gmail.com"];
  for (const s of spellings) (await start(s, from(1)), w.tick(31));
  assert.equal(w.sent[1].to, "a.y.s.e.y@gmail.com"); // sent to the address as typed
  await assert.rejects(start("ayse.y@gmail.com", from(1)), too("email_too_many"));
  for (const s of spellings) (await start(s, from(2)), w.tick(31));
  await assert.rejects(start("ayse.y@gmail.com", from(3)), too("email_too_many"));
  await start("ayse.y@gmail.com", { ip: "203.0.113.4", known: true }); // the owner's own browser still gets one
  assert.equal(w.login.verify("ayse.y@gmail.com", w.lastCode(), B), "ayse.y@gmail.com");
  // Someone else asking a moment ago doesn't make another network wait
  await start("mia@example.com", from(5));
  await assert.rejects(start("mia@example.com", from(5)), too("email_wait"));
  await start("mia@example.com", from(6));
  // Dots are only ignored where they mean nothing
  await start("m.ia@example.com", from(5));
  for (const bad of ["x<mia@example.com>", "mia@example.com,ali@example.com", "mi\u200ba@example.com", "\"mia\"@example.com"]) await assert.rejects(start(bad, from(7)), too("email_invalid"));
  for (const good of ["o'brien@example.co.uk", "müşteri@örnek.com.tr", "a+b@example.com", "+49170@example.com"]) await start(good, from(8));

  // One network: 30 an hour over all addresses, an IPv6 /48 as one
  const v = emailWorld();
  let ok = 0;
  for (let i = 0; i < 40; i++) await v.login.start(`p${i}@example.com`, B, "en", undefined, { ip: `2001:db8:1:${i.toString(16)}::1` }).then(() => ok++, () => {});
  assert.equal(ok, 30);
});

test("email code limits: past half of the hour's total each network gets a few; the full total is reported once and known browsers still get theirs", async () => {
  const lines: string[] = [];
  let clock = 1_800_000_000;
  const sent: string[] = [];
  const login = new EmailLogin({ store: openMcpDatabase(":memory:").auth, mailer: { send: async (m) => void sent.push(m.to) }, now: () => clock, totalPerHour: 60, log: (l) => lines.push(l) });
  const ask = (i: number, ip: string, known = false) => login.start(`p${i}@example.com`, B, "en", undefined, { ip, known }).then(() => 1, () => 0);
  let n = 0;
  for (let i = 0; i < 40; i++) n += await ask(i, "203.0.113.1");
  assert.equal(n, 30);
  for (let net = 2; net <= 7; net++) {
    let got = 0;
    for (let i = 0; i < 10; i++) got += await ask(net * 100 + i, `203.0.113.${net}`);
    assert.equal(got, 5);
  }
  assert.equal(await ask(1000, "203.0.113.8"), 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^!!! 60 email codes/);
  assert.equal(await ask(1001, "203.0.113.8", true), 1);
  clock += 3600;
  assert.equal(await ask(1000, "203.0.113.8"), 1);
});
