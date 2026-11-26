// Giriş yolları: e-posta kodu (deneme ve gönderim sınırları), oturumlar, Google kimlik jetonu doğrulaması.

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

test("e-posta kodu: doğru kod bir kez geçer; yanlış kod sınırı; süre; gönderim sınırı; veritabanında düz kod yok", async () => {
  const w = emailWorld();
  await assert.rejects(w.login.start("adres-degil"), LoginError);
  await w.login.start("  Ali@Example.COM ");
  assert.equal(w.sent[0].to, "ali@example.com");
  const code = w.lastCode();
  assert.equal(JSON.stringify(w.db.auth.emailCode("ali@example.com")).includes(code), false);
  assert.throws(() => w.login.verify("ali@example.com", "000000" === code ? "111111" : "000000"), /kod yanlış/);
  assert.equal(w.login.verify("ALI@example.com", code), "ali@example.com");
  assert.throws(() => w.login.verify("ali@example.com", code), /geçersiz/); // tek kullanımlık

  await assert.rejects(w.login.start("ali@example.com"), /bekle/); // 30 sn içinde
  w.tick(31);
  await w.login.start("ali@example.com");
  const c2 = w.lastCode();
  for (let i = 0; i < 5; i++) assert.throws(() => w.login.verify("ali@example.com", c2 === "123456" ? "654321" : "123456"), LoginError);
  assert.throws(() => w.login.verify("ali@example.com", c2), /deneme/); // 5 yanlıştan sonra doğru kod da geçmez

  w.tick(31);
  await w.login.start("ali@example.com");
  const c3 = w.lastCode();
  w.tick(601);
  assert.throws(() => w.login.verify("ali@example.com", c3), /süresi/);

  for (let i = 0; i < 2; i++) (w.tick(31), await w.login.start("ali@example.com"));
  w.tick(31);
  await assert.rejects(w.login.start("ali@example.com"), /bir saat/); // saatte 5
  w.tick(3600);
  await w.login.start("ali@example.com");
});

test("oturum: düz jeton saklanmaz, süre dolar, silinir", () => {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "a1" });
  let clock = 1000;
  const s = new Sessions({ store: db.auth, now: () => clock, ttlSeconds: 60 });
  const { token, csrf } = s.create("a1");
  assert.deepEqual(s.get(token), { account: "a1", csrf });
  assert.equal(db.auth.session(token, clock), undefined); // düz jetonla bulunamaz (hash saklı)
  clock += 61;
  assert.equal(s.get(token), undefined);
  clock -= 61;
  s.destroy(token);
  assert.equal(s.get(token), undefined);
});

test("Google: kimlik jetonu imza, iss, aud, süre ve nonce ile doğrulanır; e-posta doğrulaması bildirilir", async () => {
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
  assert.deepEqual(await g.finish("kod", flow), { sub: "g-123", email: "ali@gmail.com", emailVerified: true });
  assert.equal(tokenBody?.get("code_verifier"), flow.verifier);
  assert.deepEqual(await g.verifyIdToken(jwt({ ...good, email_verified: false }), flow.nonce), { sub: "g-123", email: "ali@gmail.com", emailVerified: false });
  assert.equal(jwksCalls, 1); // anahtarlar önbellekte

  await assert.rejects(g.verifyIdToken(jwt({ ...good, aud: "baska" }), flow.nonce), /bu uygulama/);
  await assert.rejects(g.verifyIdToken(jwt({ ...good, iss: "https://evil.example" }), flow.nonce), /Google vermemiş/);
  await assert.rejects(g.verifyIdToken(jwt({ ...good, exp: clock - 120 }), flow.nonce), /süresi/);
  await assert.rejects(g.verifyIdToken(jwt(good), "baska-nonce"), /nonce/);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await assert.rejects(g.verifyIdToken(jwt(good, "k1", other), flow.nonce), /imzası geçersiz/);
  await assert.rejects(g.verifyIdToken(jwt(good, "yok"), flow.nonce), /anahtarı bulunamadı/);
});

test("ResendMailer: reddedilen istekte gerekçe günlüğe yazılır, adres maskelenir, kullanıcıya genel hata", async () => {
  const lines: string[] = [];
  const fake = (async () =>
    new Response(JSON.stringify({ name: "validation_error", message: "The allotr.xyz domain is not verified (to: kisi@ornek.com)" }), { status: 403 })) as typeof fetch;
  const m = new ResendMailer({ apiKey: "test", from: "Allotr <giris@allotr.xyz>", fetch: fake, log: (l) => lines.push(l) });
  await assert.rejects(m.send({ to: "kisi@ornek.com", subject: "s", text: "t" }), /HTTP 403/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not verified/);
  assert.doesNotMatch(lines[0], /kisi@ornek\.com/);
});
