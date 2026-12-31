// OAuth core: client registration, authorization request validation, PKCE, code and token flow, refresh rotation, revocation, CIMD.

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

test("metadata: PKCE S256, registration endpoint, CIMD flag; the protected resource metadata points to the AS", () => {
  const { oauth } = world({ validRedirect: validRedirectUri });
  const m = oauth.metadata();
  assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
  assert.equal(m.registration_endpoint, `${ISS}/register`);
  assert.equal(m.client_id_metadata_document_supported, true);
  assert.deepEqual(oauth.resourceMetadata().authorization_servers, [ISS]);
  assert.equal(oauth.resourceMetadata().resource, RES);
});

test("redirect URI: exact; the port is ignored only on loopback", () => {
  assert.ok(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1:53111/callback"));
  assert.ok(redirectMatches("http://localhost:3000/cb", "http://localhost:9999/cb"));
  assert.ok(!redirectMatches("http://localhost/cb", "http://127.0.0.1/cb"));
  assert.ok(!redirectMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback/x"));
  assert.ok(!redirectMatches("https://a.example/cb", "https://a.example:444/cb"));
  assert.ok(!validRedirectUri("http://evil.example/cb"));
  assert.ok(!validRedirectUri("https://a.example/cb#x"));
});

test("DCR + authorization code + PKCE + token; the code is single-use; wrong verifier / URI / client is rejected", async () => {
  const w = world();
  assert.throws(() => w.oauth.register({ redirect_uris: ["http://evil.example/cb"] }), OAuthError);
  const reg = w.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"] });
  assert.equal(reg.token_endpoint_auth_method, "none");
  assert.equal("client_secret" in reg, false);

  // A bad request is an error for the user to see (the HTTP layer renders a page); the client is never redirected to from here.
  await assert.rejects(w.authorize({}, "missing"), AuthorizeError);
  await assert.rejects(w.authorize({}, reg.client_id, "https://evil.example/cb"), AuthorizeError);
  await assert.rejects(w.authorize({ code_challenge_method: "plain" }, reg.client_id), (e: AuthorizeError) => e instanceof AuthorizeError && /invalid_request/.test(e.message) && !("redirect" in e));
  await assert.rejects(w.authorize({ scope: "admin" }, reg.client_id), /invalid_scope/);
  // ChatGPT etc. ask for "mcp offline_access": accepted (a refresh token is always issued anyway).
  assert.equal((await w.authorize({ scope: "mcp offline_access" }, reg.client_id)).scope, "mcp offline_access");
  await assert.rejects(w.authorize({ resource: "https://other.example/mcp" }, reg.client_id), /invalid_target/);

  const req = await w.authorize({}, reg.client_id, "http://localhost:51234/callback"); // Claude Code: variable port
  assert.equal(req.clientName, "Claude");
  const back = new URL(w.oauth.approve(req.id, "acc-1"));
  assert.equal(back.origin + back.pathname, "http://localhost:51234/callback");
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), ISS);
  const code = back.searchParams.get("code")!;
  assert.throws(() => w.oauth.approve(req.id, "acc-1"), AuthorizeError); // the request is single-use

  const base = { grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "http://localhost:51234/callback", resource: RES };
  await assert.rejects(w.oauth.token(w.form({ ...base, code_verifier: "x".repeat(43) })), /PKCE/);
  // Did the wrong verifier burn the code? Yes: the code is single-use (deleted on a failed attempt too) → a new flow.
  const req2 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code2 = new URL(w.oauth.approve(req2.id, "acc-1")).searchParams.get("code")!;
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code2, redirect_uri: "http://localhost:9/callback", code_verifier: verifier })), /redirect_uri/);
  const req3 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code3 = new URL(w.oauth.approve(req3.id, "acc-1")).searchParams.get("code")!;
  const tok = await w.oauth.token(w.form({ ...base, code: code3, code_verifier: verifier }));
  assert.equal(tok.token_type, "Bearer");
  assert.equal(tok.expires_in, 3600);
  assert.deepEqual(w.oauth.verifyAccess(tok.access_token), { account: "acc-1", clientId: reg.client_id, scope: "mcp" });
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code3, code_verifier: verifier })), /code invalid/); // again
  assert.equal(w.oauth.verifyAccess("uydurma"), undefined);

  // The code expires in 60 s.
  const req4 = await w.authorize({}, reg.client_id, "http://localhost:51234/callback");
  const code4 = new URL(w.oauth.approve(req4.id, "acc-1")).searchParams.get("code")!;
  w.tick(61);
  await assert.rejects(w.oauth.token(w.form({ ...base, code: code4, code_verifier: verifier })), /expired/);
  // No plain tokens in the database.
  assert.equal(w.db.auth.token(tok.access_token), undefined);
});

test("refresh grace: a few retries at most; the next reuse within the window revokes the chain", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const req = await w.authorize({}, reg.client_id);
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  const t1 = await w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: req.redirectUri, code_verifier: verifier }));
  const reuse = () => w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id }));
  const t2 = await reuse(); // the rotation
  for (let i = 0; i < 3; i++) await reuse(); // lost responses retried
  await assert.rejects(reuse(), /already used/);
  assert.equal(w.oauth.verifyAccess(t2.access_token), undefined);
});

test("refresh is rotated; a reuse within 30 s gets a new pair, later the whole chain is revoked; revoke endpoint; access expiry", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const req = await w.authorize({}, reg.client_id);
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  const t1 = await w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: req.redirectUri, code_verifier: verifier }));
  const t2 = await w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id }));
  assert.notEqual(t2.refresh_token, t1.refresh_token);
  assert.ok(w.oauth.verifyAccess(t2.access_token));
  // Within the grace window a reuse (lost response, two racing requests) gets a new pair and keeps the chain.
  w.tick(10);
  const t2b = await w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id }));
  assert.ok(w.oauth.verifyAccess(t2b.access_token));
  assert.ok(w.oauth.verifyAccess(t2.access_token));
  // After it, a reuse is treated as theft.
  w.tick(25);
  await assert.rejects(w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: reg.client_id })), /already used/);
  assert.equal(w.oauth.verifyAccess(t2.access_token), undefined); // chain revoked
  assert.equal(w.oauth.verifyAccess(t1.access_token), undefined);
  await assert.rejects(w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: reg.client_id })), /revoked/);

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
  assert.equal(w.oauth.verifyAccess(t4.access_token), undefined); // the access token lasts 1 hour
  assert.ok((await w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t4.refresh_token, client_id: reg.client_id }))).access_token);
});

test("a connection ends 180 days after its approval however often it is refreshed; one from before this was kept counts from its next refresh", async () => {
  const w = world();
  const day = 86_400;
  const reg = w.oauth.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const connect = async () => {
    const req = await w.authorize({}, reg.client_id);
    const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
    return w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: req.redirectUri, code_verifier: verifier }));
  };
  const refresh = (t: { refresh_token: string }) => w.oauth.token(w.form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id }));
  let t = await connect();
  let old = { ...t, refresh_token: "from-before" };
  w.db.auth.putToken({ hash: createHash("sha256").update(old.refresh_token).digest("hex"), kind: "refresh", account: "acc-1", clientId: reg.client_id, scope: "mcp", resource: RES, family: "old", createdAt: 1_800_000_000 - 25 * day, expiresAt: 1_800_000_000 + 15 * day, revoked: false });
  for (let d = 0; d < 170; d += 10) {
    w.tick(10 * day);
    t = await refresh(t);
    old = await refresh(old);
  }
  assert.equal(t.expires_in, 3600);
  w.tick(10 * day - 60); // one minute before the end
  t = await refresh(t);
  assert.equal(t.expires_in, 60);
  w.tick(61);
  assert.equal(w.oauth.verifyAccess(t.access_token), undefined);
  await assert.rejects(refresh(t), (e: OAuthError) => e.code === "invalid_grant");
  old = await refresh(old); // counted from day 10
  assert.ok(w.oauth.verifyAccess(old.access_token));
  w.tick(10 * day);
  await assert.rejects(refresh(old), (e: OAuthError) => e.code === "invalid_grant");
});

test("confidential client: the secret via Basic; a wrong secret or method is rejected", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_basic" });
  assert.ok(reg.client_secret);
  const basic = (id: string, s: string) => `Basic ${Buffer.from(`${id}:${s}`).toString("base64")}`;
  const req = await w.authorize({}, reg.client_id, "https://app.example/cb");
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  const f = { grant_type: "authorization_code", code, redirect_uri: "https://app.example/cb", code_verifier: verifier };
  await assert.rejects(w.oauth.token(w.form(f), basic(reg.client_id, "wrong")), (e: OAuthError) => e.status === 401);
  await assert.rejects(w.oauth.token(w.form({ ...f, client_id: reg.client_id, client_secret: reg.client_secret! })), /client_secret_basic/);
  // (the two attempts above didn't burn the code: client authentication comes before the code)
  assert.ok((await w.oauth.token(w.form(f), basic(reg.client_id, reg.client_secret!))).access_token);
});

test("token request: redirect_uri may be left out (PKCE binds the code) but must match when sent; malformed Basic credentials are a 401", async () => {
  const w = world();
  const reg = w.oauth.register({ redirect_uris: ["https://app.example/cb"] });
  const code = async () => new URL(w.oauth.approve((await w.authorize({}, reg.client_id, "https://app.example/cb")).id, "acc-1")).searchParams.get("code")!;
  const f = { grant_type: "authorization_code", client_id: reg.client_id, code_verifier: verifier };
  assert.ok((await w.oauth.token(w.form({ ...f, code: await code() }))).access_token);
  await assert.rejects(w.oauth.token(w.form({ ...f, code: await code(), redirect_uri: "" })), /redirect_uri/);
  await assert.rejects(w.oauth.token(w.form({ ...f, code: await code(), redirect_uri: "https://app.example/other" })), /redirect_uri/);
  await assert.rejects(w.oauth.token(w.form({ ...f, code: await code(), code_verifier: "y".repeat(43) })), /PKCE/); // still required without it
  const basic = (raw: string) => `Basic ${Buffer.from(raw).toString("base64")}`;
  for (const raw of ["%E0%A4%A:secret", `${reg.client_id}:%zz`, "no-colon"])
    await assert.rejects(w.oauth.token(w.form(f), basic(raw)), (e: OAuthError) => e instanceof OAuthError && e.code === "invalid_client" && e.status === 401);
});

test("client names: one visible line, also for a client registered before names were cleaned", async () => {
  const w = world();
  const uris = { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] };
  const name = (client_name: unknown) => w.oauth.register({ client_name, ...uris }).client_name;
  assert.equal(name("  Claude\u202e\u200b \n\tCode\u2028x "), "Claude Code x");
  assert.equal(name("\u200b\u3164"), "Unnamed app");
  assert.equal(name(undefined), "Unnamed app");
  assert.equal(name("Asistanım – 助手 🚀"), "Asistanım – 助手 🚀");
  w.db.auth.saveClient({ id: "dcr_old", kind: "dcr", name: "Cur\u200bsor\u202e", redirectUris: uris.redirect_uris, authMethod: "none", createdAt: 1, refreshedAt: 1 });
  assert.equal((await w.authorize({}, "dcr_old")).clientName, "Cursor");
});

test("registration and authorization requests store a bounded amount", async () => {
  const w = world();
  const long = (n: number) => `https://app.example/${"a".repeat(n - "https://app.example/".length)}`;
  assert.throws(() => w.oauth.register({ redirect_uris: [long(1_001)] }), (e: OAuthError) => e.code === "invalid_redirect_uri");
  assert.throws(() => w.oauth.register({ redirect_uris: Array.from({ length: 5 }, () => long(900)) }), (e: OAuthError) => e.code === "invalid_redirect_uri");
  const reg = w.oauth.register({ redirect_uris: [long(1_000)] });
  assert.equal((await w.authorize({ state: "s".repeat(4_096) }, reg.client_id, long(1_000))).state?.length, 4_096);
  await assert.rejects(w.authorize({ state: "s".repeat(4_097) }, reg.client_id, long(1_000)), /invalid_request/);
});

test("purge: of the clients nobody connected with the newest 10,000 are kept; a connected one stays however old", () => {
  const w = world();
  const now = 1_800_000_000;
  const save = (id: string, at: number, lastUsedAt?: number) =>
    w.db.auth.saveClient({ id, kind: "dcr", name: id, redirectUris: ["https://app.example/cb"], authMethod: "none", createdAt: at, refreshedAt: at, ...(lastUsedAt ? { lastUsedAt } : {}) });
  save("connected", now - 500, now - 400);
  for (let i = 0; i < 10_003; i++) save(`c${i}`, now - 200 + Math.floor(i / 100));
  w.db.auth.touchClient("c0", now);
  w.db.auth.purge(now);
  assert.ok(w.db.auth.client("connected") && w.db.auth.client("c0"));
  assert.equal(w.db.auth.client("c2"), undefined);
  assert.ok(w.db.auth.client("c3") && w.db.auth.client("c10002"));
});

test("purge: clients unused for 30 days without a live token are removed, registered ones and cached metadata documents alike", async () => {
  const CID = "https://client.example/oauth/metadata.json";
  const doc = { client_id: CID, client_name: "Example Agent", redirect_uris: ["https://client.example/cb"] };
  const w = world({ fetch: (async () => new Response(JSON.stringify(doc), { status: 200 })) as typeof fetch, lookup: async () => ["93.184.216.34"], validRedirect: validRedirectUri });
  const now = () => 1_800_000_000 + elapsed;
  let elapsed = 0;
  const tick = (s: number) => (w.tick(s), (elapsed += s));
  await w.authorize({}, CID, "https://client.example/cb"); // cached, never connected
  const idle = w.oauth.register({ redirect_uris: ["https://app.example/cb"] });
  const used = w.oauth.register({ redirect_uris: ["https://app.example/cb"] });
  tick(29 * 86400);
  const req = await w.authorize({}, used.client_id, "https://app.example/cb");
  const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
  await w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: used.client_id, code_verifier: verifier }));
  w.db.auth.purge(now());
  assert.ok(w.db.auth.client(CID) && w.db.auth.client(idle.client_id)); // not 30 days yet
  tick(2 * 86400);
  w.db.auth.purge(now());
  assert.equal(w.db.auth.client(CID), undefined);
  assert.equal(w.db.auth.client(idle.client_id), undefined);
  assert.ok(w.db.auth.client(used.client_id)); // holds a live token
});

test("CIMD: the document is fetched and cached; a private address, mismatched client_id, large document are rejected", async () => {
  const CID = "https://client.example/oauth/metadata.json";
  let calls = 0;
  let doc: unknown = { client_id: CID, client_name: "Example Agent", redirect_uris: ["https://client.example/cb"] };
  const fakeFetch = (async () => (calls++, new Response(JSON.stringify(doc), { status: 200 }))) as typeof fetch;
  const w = world({ fetch: fakeFetch, lookup: async () => ["93.184.216.34"], validRedirect: validRedirectUri });
  const req = await w.authorize({}, CID, "https://client.example/cb");
  assert.equal(req.clientName, "Example Agent");
  await w.authorize({}, CID, "https://client.example/cb");
  assert.equal(calls, 1); // cache

  const f = (lookup: string[], d: unknown, extra: Partial<Parameters<typeof createCimdFetcher>[0]> = {}) =>
    createCimdFetcher({ fetch: (async () => new Response(JSON.stringify(d), { status: 200 })) as typeof fetch, lookup: async () => lookup, validRedirect: validRedirectUri, ...extra });
  await assert.rejects(f(["10.0.0.5"], doc)(CID), /private\/local/);
  await assert.rejects(f(["93.184.216.34", "127.0.0.1"], doc)(CID), /private\/local/); // if even one is local
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), client_id: "https://other.example/x" })(CID), /client_id/);
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), redirect_uris: ["http://evil.example/cb"] })(CID), /redirect_uris/);
  await assert.rejects(f(["93.184.216.34"], { ...(doc as object), pad: "x".repeat(6000) })(CID), /too large/);
  await assert.rejects(f(["93.184.216.34"], doc)("http://client.example/m.json"), CimdError);
  await assert.rejects(f(["93.184.216.34"], doc)("https://169.254.169.254/latest"), /private\/local/);
  doc = {};
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "100.64.0.1", "::ffff:0177.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "2002:7f00:1::1", "2001::1", "2001:db8::1", "64:ff9b:1::a00:1"]) assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ["93.184.216.34", "2606:4700::1111", "::ffff:93.184.216.34", "2a00:1450:4001::1"]) assert.equal(isPublicIp(ip), true, ip);
});

test("Cursor's registration (app callback, https and loopback together) is accepted; other app schemes aren't", () => {
  const w = world();
  const uris = ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"];
  assert.deepEqual(w.oauth.register({ client_name: "Cursor", redirect_uris: uris }).redirect_uris, uris);
  for (const bad of ["cursor://evil/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback?x=1", "javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "evil://anysphere.cursor-mcp/oauth/callback"])
    assert.throws(() => w.oauth.register({ redirect_uris: [uris[1], bad] }), OAuthError, bad);
});

test("connected apps: the same tool registering again is one group; old ones can be disconnected; expired ones aren't listed", async () => {
  const w = world();
  const connect = async (clientId: string, redirect = "https://claude.ai/api/mcp/auth_callback") => {
    const req = await w.authorize({}, clientId, redirect);
    const code = new URL(w.oauth.approve(req.id, "acc-1")).searchParams.get("code")!;
    return w.oauth.token(w.form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: req.redirectUri, code_verifier: verifier }));
  };
  // claude.ai registered itself twice (connector re-added), plus a local tool (loopback, different ports)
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
  assert.deepEqual(w.oauth.connectedClients("acc-1").map((a) => a.clientId), [cli2.client_id, web2.client_id]); // the newest stayed
  assert.ok(w.oauth.verifyAccess(t2.access_token));

  // once the refresh token (30 days) expires the connection drops off the list
  w.tick(31 * 86400);
  assert.deepEqual(w.oauth.connectedClients("acc-1"), []);
});
