// Sign-in paths: email code (attempt and send limits), sessions, Google identity token verification.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { openMcpDatabase } from "../src/sqlite.ts";
import { EmailLogin, LoginError, ResendMailer, Sessions, type Mailer } from "../src/login.ts";
import { GoogleLogin } from "../src/google.ts";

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
  await assert.rejects(w.login.start("not-an-address"), LoginError);
  await w.login.start("  Ali@Example.COM ");
  assert.equal(w.sent[0].to, "ali@example.com");
  const code = w.lastCode();
  assert.equal(JSON.stringify(w.db.auth.emailCode("ali@example.com")).includes(code), false);
  assert.throws(() => w.login.verify("ali@example.com", "000000" === code ? "111111" : "000000"), /wrong code/);
  assert.equal(w.login.verify("ALI@example.com", code), "ali@example.com");
  assert.throws(() => w.login.verify("ali@example.com", code), /invalid/); // single-use

  await assert.rejects(w.login.start("ali@example.com"), /wait/); // within 30 s
  w.tick(31);
  await w.login.start("ali@example.com");
  const c2 = w.lastCode();
  for (let i = 0; i < 5; i++) assert.throws(() => w.login.verify("ali@example.com", c2 === "123456" ? "654321" : "123456"), LoginError);
  assert.throws(() => w.login.verify("ali@example.com", c2), /attempts/); // after 5 wrong ones even the right code fails

  w.tick(31);
  await w.login.start("ali@example.com");
  const c3 = w.lastCode();
  w.tick(601);
  assert.throws(() => w.login.verify("ali@example.com", c3), /expired/);

  for (let i = 0; i < 2; i++) (w.tick(31), await w.login.start("ali@example.com"));
  w.tick(31);
  await assert.rejects(w.login.start("ali@example.com"), /an hour/); // 5 per hour
  w.tick(3600);
  await w.login.start("ali@example.com");
});

test("session: the plain token isn't stored, expires, is deleted", () => {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "a1" });
  let clock = 1000;
  const s = new Sessions({ store: db.auth, now: () => clock, ttlSeconds: 60 });
  const { token, csrf } = s.create("a1");
  assert.deepEqual(s.get(token), { account: "a1", csrf });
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
  const m = new ResendMailer({ apiKey: "test", from: "Allotr <giris@allotr.xyz>", fetch: fake, log: (l) => lines.push(l) });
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
    await w.login.start("bob@example.com");
    const c = w.lastCode();
    for (let i = 0; i < 5; i++) {
      fails++;
      assert.throws(() => w.login.verify("bob@example.com", wrong(c)), fails >= 15 ? /24 hours/ : /wrong code/);
    }
    w.tick(31);
  }
  await assert.rejects(w.login.start("bob@example.com"), /24 hours/); // no new code (nor email) while locked
  const before = w.sent.length;
  w.tick(86_400);
  await w.login.start("bob@example.com"); // the window passed
  assert.equal(w.sent.length, before + 1);
  assert.equal(w.login.verify("bob@example.com", w.lastCode()), "bob@example.com");
});
