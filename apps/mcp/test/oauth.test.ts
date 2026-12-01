// OAuth çekirdeği: istemci kaydı, yetki isteği doğrulama, PKCE, kod ve jeton akışı, yenileme döndürme, iptal, CIMD.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AuthorizeError, OAuthError, OAuthServer, redirectMatches } from "../src/oauth.ts";
import { createCimdFetcher, isPublicIp, CimdError } from "../src/cimd.ts";
import { validRedirectUri } from "../src/oauth.ts";

const ISS = "https://mcp.allotr.test";
const RES = `${ISS}/mcp`;
const verifier = "v".repeat(20) + "-._~" + "A1".repeat(10);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function world(cimd?: Parameters<typeof createCimdFetcher>[0]) {
  const db = openMcpDatabase(":memory:");
  db.accounts.create({ id: "acc-1" });
  let clock = 1_800_000_000;
  const oauth = new OAuthServer({
    store: db.auth, issuer: ISS, resource: RES, now: () => clock,
    ...(cimd ? { fetchClientMetadata: createCimdFetcher(cimd) } : {}),
  });
  const authorize = (over: Record<string, string> = {}, clientId?: string, redirect = "https://claude.ai/api/mcp/auth_callback") =>
    oauth.startAuthorization(
      new URLSearchParams({
        response_type: "code", client_id: clientId ?? "", redirect_uri: redirect, code_challenge: challenge,
        code_challenge_method: "S256", state: "st-1", scope: "mcp", resource: RES, ...over,
      }),
    );
  const form = (o: Record<string, string>) => new URLSearchParams(o);
  return { db, oauth, authorize, form, tick: (s: number) => (clock += s) };
}

test("meta veri: PKCE S256, kayıt ucu, CIMD bayrağı; korunan kaynak meta verisi AS'yi gösterir", () => {
  const { oauth } = world({ validRedirect: validRedirectUri });
  const m = oauth.metadata();
  assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
  assert.equal(m.registration_endpoint, `${ISS}/register`);
  assert.equal(m.client_id_metadata_document_supported, true);
  assert.deepEqual(oauth.resourceMetadata().authorization_servers, [ISS]);
  assert.equal(oauth.resourceMetadata().resource, RES);
});

test("dönüş adresi: birebir; sadece loopback'te port yok sayılır", () => {
  assert.ok(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1:53111/callback"));
  assert.ok(redirectMatches("http://localhost:3000/cb", "http://localhost:9999/cb"));
  assert.ok(!redirectMatches("http://localhost/cb", "http://127.0.0.1/cb"));
  assert.ok(!redirectMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback/x"));
  assert.ok(!redirectMatches("https://a.example/cb", "https://a.example:444/cb"));
  assert.ok(!validRedirectUri("http://evil.example/cb"));
  assert.ok(!validRedirectUri("https://a.example/cb#x"));
});

test("DCR + yetki kodu + PKCE + jeton; kod tek kullanımlık; yanlış doğrulayıcı / adres / istemci reddedilir", async () => {
  const w = world();
  assert.throws(() => w.oauth.register({ redirect_uris: ["http://evil.example/cb"] }), OAuthError);
  const reg = w.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"] });
  assert.equal(reg.token_endpoint_auth_method, "none");
  assert.equal("client_secret" in reg, false);

  // Doğrulanmamış istemci/adres → yönlendirme YOK (hata sayfası); doğrulanmış adres + hatalı parametre → istemciye hata.
  await assert.rejects(w.authorize({}, "yok"), (e: AuthorizeError) => e instanceof AuthorizeError && !e.redirect);
  await assert.rejects(w.authorize({}, reg.client_id, "https://evil.example/cb"), (e: AuthorizeError) => !e.redirect);
  await assert.rejects(w.authorize({ code_challenge_method: "plain" }, reg.client_id), (e: AuthorizeError) => !!e.redirect && e.redirect.includes("error=invalid_request") && e.redirect.includes("state=st-1"));
  await assert.rejects(w.authorize({ scope: "admin" }, reg.client_id), (e: AuthorizeError) => !!e.redirect?.includes("invalid_scope"));
  // ChatGPT vb. "mcp offline_access" ister: kabul edilir (yenileme jetonu zaten her zaman verilir).
  assert.equal((await w.authorize({ scope: "mcp offline_access" }, reg.client_id)).scope, "mcp offline_access");
  await assert.rejects(w.authorize({ resource: "https://baska.example/mcp" }, reg.client_id), (e: AuthorizeError) => !!e.redirect?.includes("invalid_target"));

  const req = await w.authorize({}, reg.client_id, "http://localhost:51234/callback"); // Claude Code: değişken port
  assert.equal(req.clientName, "Claude");
  const back = new URL(w.oauth.approve(req.id, "acc-1"));
  assert.equal(back.origin + back.pathname, "http://localhost:51234/callback");
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), ISS);
  const code = back.searchParams.get("code")!;
  assert.throws(() => w.oauth.approve(req.id, "acc-1"), AuthorizeError); // istek tek kullanımlık

  const base = { grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "http://localhost:51234/callback", resource: RES };
  await assert.rejects(w.oauth.token(w.form({ ...base, code_verifier: "x".repeat(43) })), /PKCE/);
  // Yanlış doğrulayıcı kodu yaktı mı? Evet: kod tek kullanımlık (başarısız denemede de silinir) → yeni akış.
  const req2 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code2 = new URL(w.oauth.approve(req2.id, "acc-1")).searchParams.get("code")!;
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code2, redirect_uri: "http://localhost:9/callback", code_verifier: verifier })), /redirect_uri/);
  const req3 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code3 = new URL(w.oauth.approve(req3.id, "acc-1")).searchParams.get("code")!;
  const tok = await w.oauth.token(w.form({ ...base, code: code3, code_verifier: verifier }));
  assert.equal(tok.token_type, "Bearer");
  assert.equal(tok.expires_in, 3600);
  assert.deepEqual(w.oauth.verifyAccess(tok.access_token), { account: "acc-1", clientId: reg.client_id, scope: "mcp" });
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code3, code_verifier: verifier })), /kod geçersiz/); // tekrar
  assert.equal(w.oauth.verifyAccess("uydurma"), undefined);

  // Kodun süresi 60 sn.
  const req4 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code4 = new URL(w.oauth.approve(req4.id, "acc-1")).searchParams.get("code")!;
  w.tick(61);
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code4, code_verifier: verifier })), /süresi dolmuş/);
  // Veritabanında düz jeton yok.
  assert.equal(w.db.auth.token(tok.access_token), undefined);
});

test("yenileme döndürülür; eski yenileme jetonu tekrar gelirse tüm zincir iptal; iptal ucu; erişim süresi", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const req = await w.authorize({}, reg.client_id);
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  const t1 = await w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: req.redirectUri, code_verifier: verifier }));
  const t2 = await w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id }));
  assert.notEqual(t2.refresh_token, t1.refresh_token);
  assert.ok(w.oauth.verifyAccess(t2.access_token));
  await assert.rejects(w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id })), /zaten kullanılmış/);
  assert.equal(w.oauth.verifyAccess(t2.access_token), undefined); // zincir iptal
  assert.equal(w.oauth.verifyAccess(t1.access_token), undefined);
  await assert.rejects(w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: reg.client_id })), /iptal/);

  const req2 = await w.authorize({}, reg.client_id);
  const code2 = new URL(w.oauth.approve(req2.id, "acc-1")).searchParams.get("code")!;
  const t3 = await w.oauth.token(w.form({ grant_type: "authorization_code", code: code2, client_id: reg.client_id, redirect_uri: req2.redirectUri, code_verifier: verifier }));
  assert.deepEqual(w.oauth.connectedClients("acc-1").map((c) => c.clientId), [reg.client_id]);
  await w.oauth.revoke(w.form({ token: t3.refresh_token, client_id: reg.client_id }));
  assert.equal(w.oauth.verifyAccess(t3.access_token), undefined);

  const req3 = await w.authorize({}, reg.client_id);
  const code3 = new URL(w.oauth.approve(req3.id, "acc-1")).searchParams.get("code")!;
  const t4 = await w.oauth.token(w.form({ grant_type: "authorization_code", code: code3, client_id: reg.client_id, redirect_uri: req3.redirectUri, code_verifier: verifier }));
  w.tick(3601);
  assert.equal(w.oauth.verifyAccess(t4.access_token), undefined); // erişim jetonu 1 saat
  assert.ok((await w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t4.refresh_token, client_id: reg.client_id }))).access_token);
});

test("gizli istemci: sır Basic ile; yanlış sır ya da yöntem reddedilir", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_basic" });
  assert.ok(reg.client_secret);
  const basic = (id: string, s: string) => `Basic ${Buffer.from(`${id}:${s}`).toString("base64")}`;
  const req = await w.authorize({}, reg.client_id, "https://app.example/cb");
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  const f = { grant_type: "authorization_code", code, redirect_uri: "https://app.example/cb", code_verifier: verifier };
  await assert.rejects(w.oauth.token(w.form(f), basic(reg.client_id, "yanlis")), (e: OAuthError) => e.status === 401);
  await assert.rejects(w.oauth.token(w.form({ ...f, client_id: reg.client_id, client_secret: reg.client_secret! })), /client_secret_basic/);
  // (yukarıdaki iki deneme kodu yakmadı: istemci doğrulaması koddan önce)
  assert.ok((await w.oauth.token(w.form(f), basic(reg.client_id, reg.client_secret!))).access_token);
});

test("CIMD: belge çekilir ve önbelleğe alınır; özel adres, uyuşmayan client_id, büyük belge reddedilir", async () => {
  const CID = "https://client.example/oauth/metadata.json";
  let calls = 0;
  let doc: unknown = { client_id: CID, client_name: "Örnek Ajan", redirect_uris: ["https://client.example/cb"] };
  const fakeFetch = (async () => (calls++, new Response(JSON.stringify(doc), { status: 200 }))) as typeof fetch;
  const w = world({ fetch: fakeFetch, lookup: async () => ["93.184.216.34"], validRedirect: validRedirectUri });
  const req = await w.authorize({}, CID, "https://client.example/cb");
  assert.equal(req.clientName, "Örnek Ajan");
  await w.authorize({}, CID, "https://client.example/cb");
  assert.equal(calls, 1); // önbellek

  const f = (lookup: string[], d: unknown, extra: Partial<Parameters<typeof createCimdFetcher>[0]> = {}) =>
    createCimdFetcher({ fetch: (async () => new Response(JSON.stringify(d), { status: 200 })) as typeof fetch, lookup: async () => lookup, validRedirect: validRedirectUri, ...extra });
  await assert.rejects(f(["10.0.0.5"], doc)(CID), /özel\/yerel/);
  await assert.rejects(f(["93.184.216.34", "127.0.0.1"], doc)(CID), /özel\/yerel/); // biri bile yerelse
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), client_id: "https://baska.example/x" })(CID), /client_id/);
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), redirect_uris: ["http://evil.example/cb"] })(CID), /redirect_uris/);
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), pad: "x".repeat(6000) })(CID), /çok büyük/);
  await assert.rejects(f(["93.184.216.34"], doc)("http://client.example/m.json"), CimdError);
  await assert.rejects(f(["93.184.216.34"], doc)("https://169.254.169.254/latest"), /özel\/yerel/);
  doc = {};
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "100.64.0.1"]) assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ["93.184.216.34", "2606:4700::1111"]) assert.equal(isPublicIp(ip), true, ip);
});

test("bağlı uygulamalar: yeniden kayıt olan aynı araç tek grupta; eskiler kesilebilir; süresi dolan listelenmez", async () => {
  const w = world();
  const connect = async (clientId: string, redirect = "https://claude.ai/api/mcp/auth_callback") => {
    const req = await w.authorize({}, clientId, redirect);
    const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
    return w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: req.redirectUri, code_verifier: verifier }));
  };
  // claude.ai iki kez kendini kaydetti (bağlayıcıyı yeniden ekleme), bir de yerel araç (loopback, farklı portlar)
  const web1 = w.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  await connect(web1.client_id);
  w.tick(10);
  const web2 = w.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const t2 = await connect(web2.client_id);
  w.tick(10);
  const cli1 = w.oauth.register({ client_name: "Claude Code", redirect_uris: ["http://localhost:5555/callback"] });
  await connect(cli1.client_id, "http://localhost:5555/callback");
  w.tick(10);
  const cli2 = w.oauth.register({ client_name: "Claude Code", redirect_uris: ["http://localhost:6666/callback"] });
  await connect(cli2.client_id, "http://localhost:6666/callback");

  const apps = w.oauth.connectedClients("acc-1");
  assert.equal(apps.length, 4);
  assert.equal(new Set(apps.map((a) => a.group)).size, 2);
  assert.equal(apps.find((a) => a.clientId === web1.client_id)!.source, "claude.ai");
  assert.equal(apps.find((a) => a.clientId === cli1.client_id)!.source, "local");

  assert.equal(w.oauth.pruneDuplicates("acc-1"), 2);
  assert.deepEqual(w.oauth.connectedClients("acc-1").map((a) => a.clientId), [cli2.client_id, web2.client_id]); // en yeniler kaldı
  assert.ok(w.oauth.verifyAccess(t2.access_token));

  // yenileme jetonu (30 gün) bitince bağlantı listeden düşer
  w.tick(31 * 86400);
  assert.deepEqual(w.oauth.connectedClients("acc-1"), []);
});
