// End to end: an MCP client (like Claude) connecting to Allotr with OAuth, over HTTP.
//   401 + WWW-Authenticate → metadata → DCR → /authorize → sign-in page → email code → wallet linking (SIWE)
//   → wallet-signed consent → code → token (PKCE) → MCP tool call → refresh. Plus security rejection cases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { paymentDecisionTypes } from "@allotrxyz/shared";
import { createHash } from "node:crypto";
import { parseUnits, verifyMessage, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AesGcmVault } from "../src/keys.ts";
import { AccountService } from "../src/accounts.ts";
import { GrantIndexer } from "../src/funding.ts";
import { TenantRegistry, type TenantEnv } from "../src/tenant.ts";
import { createMcpApp } from "../src/server.ts";
import { OAuthServer, validRedirectUri } from "../src/oauth.ts";
import { createCimdFetcher } from "../src/cimd.ts";
import { EmailLogin, Sessions, type Mailer } from "../src/login.ts";
import { SiweService } from "../src/siwe.ts";
import { bearerResolver, connectTypes, mountAuth, sessionToken, SESSION_COOKIE, CODE_COOKIE } from "../src/oauth-http.ts";
import { pickLang } from "../src/auth-pages.ts";
import type { GoogleLogin } from "../src/google.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";

const ISS = "http://127.0.0.1:4041";
const u = (s: string) => parseUnits(s, 6);
const verifier = "test-verifier-".padEnd(64, "x");
const challenge = createHash("sha256").update(verifier).digest("base64url");

function server(extra: Partial<Parameters<typeof mountAuth>[1]> = {}) {
  const db = openMcpDatabase(":memory:");
  const accounts = new AccountService(db.accounts, new AesGcmVault("44".repeat(32)));
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1",
    policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 3600, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => 0n, availableToTopUp: async () => 0n,
  };
  const registry = new TenantRegistry({ env, db, accounts, indexer: new GrantIndexer({ reader: { count: async () => 0n, grants: async () => [] }, store: db.grants }) });
  const oauth = new OAuthServer({ store: db.auth, issuer: ISS, resource: `${ISS}/mcp`, fetchClientMetadata: createCimdFetcher({ validRedirect: validRedirectUri }) });
  const mails: string[] = [];
  const mailer: Mailer = { send: async (m) => void mails.push(m.text) };
  const app = createMcpApp(
    bearerResolver({ oauth, tenant: (id) => registry.get(id), accountExists: (id) => !!accounts.get(id) }),
    {
      chainId: 84532,
      verify: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: decisionTypes, primaryType: "Decision", message, signature }),
      verifyPayment: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: paymentDecisionTypes, primaryType: "PaymentDecision", message, signature }),
      verifySettings: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message, signature }),
    },
  );
  mountAuth(app, {
    oauth, store: db.auth, accounts, sessions: new Sessions({ store: db.auth }), email: new EmailLogin({ store: db.auth, mailer }),
    siwe: new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => verifyMessage({ address, message, signature }), publicUrl: ISS, chainId: 84532 }),
    verifyConnect: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: 84532, secureCookies: false, ...extra,
  });

  // Simple browser: cookie jar + same origin.
  let cookie = "";
  let codeId = ""; // the browser id email codes are bound to
  let csrf = "";
  const browser = async (path: string, init: { method?: string; json?: unknown; headers?: Record<string, string> } = {}) => {
    const r = await app.request(path, {
      method: init.method ?? (init.json === undefined ? "GET" : "POST"),
      headers: { origin: ISS, ...(cookie || codeId ? { cookie: [cookie, codeId].filter(Boolean).join("; ") } : {}), ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...init.headers },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    });
    for (const set of r.headers.getSetCookie()) {
      if (set.startsWith(`${SESSION_COOKIE}=`)) cookie = set.split(";")[0];
      if (set.startsWith(`${CODE_COOKIE}=`)) codeId = set.split(";")[0];
    }
    return r;
  };
  const page = async (path: string) => {
    const html = await (await browser(path)).text();
    const state = JSON.parse(/<script type="application\/json" id="state">(.*?)<\/script>/s.exec(html)![1]) as { csrf?: string; wallets: string[]; loggedIn: boolean; clientName: string };
    csrf = state.csrf ?? "";
    return { html, state };
  };
  const mcp = (token: string | null, body: unknown) =>
    app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const form = (path: string, f: Record<string, string>) => app.request(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f).toString() });
  return { db, accounts, app, browser, page, mcp, form, mails, clearCookies: () => ((cookie = ""), (csrf = "")) };
}

test("OAuth end to end: registration → email sign-in → wallet linking → signed consent → token → MCP → refresh", async () => {
  const s = server();
  const wallet = privateKeyToAccount(generatePrivateKey());

  // 1. MCP without a token → 401 + where to go
  const r401 = await s.mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(r401.status, 401);
  const challengeHdr = r401.headers.get("www-authenticate")!;
  assert.match(challengeHdr, /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:4041\/\.well-known\/oauth-protected-resource\/mcp", scope="mcp offline_access"$/);
  const prm = (await (await s.app.request("/.well-known/oauth-protected-resource/mcp")).json()) as { authorization_servers: string[] };
  const asm = (await (await s.app.request("/.well-known/oauth-authorization-server")).json()) as { registration_endpoint: string; code_challenge_methods_supported: string[] };
  assert.deepEqual(prm.authorization_servers, [ISS]);
  assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);

  // 2. DCR
  const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] }) })).json()) as { client_id: string };

  // 3. /authorize → /connect page
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://localhost:60123/callback", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "mcp", resource: `${ISS}/mcp` });
  const a = await s.browser(`/authorize?${q}`);
  assert.equal(a.status, 302);
  const connect = a.headers.get("location")!;
  assert.match(connect, /^\/connect\//);
  const reqId = decodeURIComponent(connect.slice("/connect/".length));
  let p = await s.page(connect);
  assert.equal(p.state.loggedIn, false);
  assert.equal(p.state.clientName, "Claude Code");
  assert.match(p.html, /an app running on this computer/); // loopback warning

  // A consent attempt without a session is rejected.
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: {} })).status, 401);

  // 4. Email code
  assert.equal((await s.browser("/login/email/start", { json: { email: "ali@example.com" } })).status, 200);
  const code = /(\d{6})/.exec(s.mails[0])![1];
  // A call from another origin is rejected (CSRF).
  assert.equal((await s.browser("/login/email/verify", { json: { email: "ali@example.com", code }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await s.browser("/login/email/verify", { json: { email: "ali@example.com", code } })).status, 200);
  p = await s.page(connect);
  assert.equal(p.state.loggedIn, true);
  assert.deepEqual(p.state.wallets, []);

  // 5. Link a wallet (the SIWE text is generated on the server)
  const { message } = (await (await s.browser(`/login/siwe/message?address=${wallet.address}`)).json()) as { message: string };
  assert.equal((await s.browser("/account/wallets", { json: { message, signature: await wallet.signMessage({ message }) }, headers: { "x-csrf-token": "wrong" } })).status, 403);
  const { message: m2 } = (await (await s.browser(`/login/siwe/message?address=${wallet.address}`)).json()) as { message: string };
  assert.equal((await s.browser("/account/wallets", { json: { message: m2, signature: await wallet.signMessage({ message: m2 }) } })).status, 200);
  p = await s.page(connect);
  assert.deepEqual(p.state.wallets, [wallet.address]);

  // 6. Consent: typed data from the server; an unlinked wallet's signature is rejected; the linked wallet signs.
  const td = ((await (await s.browser(`/connect/${reqId}/typed-data`, { json: {} })).json()) as { typedData: { message: { deadline: string; account: string } } }).typedData;
  const msg = { ...td.message, deadline: BigInt(td.message.deadline) } as never;
  const stranger = privateKeyToAccount(generatePrivateKey());
  const badSig = await stranger.signTypedData({ domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message: msg });
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: { address: stranger.address, deadline: td.message.deadline, signature: badSig } })).status, 400);
  const forged = await stranger.signTypedData({ domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message: msg });
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: { address: wallet.address, deadline: td.message.deadline, signature: forged } })).status, 400); // the address is linked but the signature is someone else's
  const sig = await wallet.signTypedData({ domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message: msg });
  const ok = (await (await s.browser(`/connect/${reqId}/approve`, { json: { address: wallet.address, deadline: td.message.deadline, signature: sig } })).json()) as { redirect: string };
  const back = new URL(ok.redirect);
  assert.equal(back.origin, "http://localhost:60123");
  assert.equal(back.searchParams.get("state"), "xyz");
  assert.equal(back.searchParams.get("iss"), ISS);

  // 7. Jeton
  const tokRes = await s.form("/token", { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: reg.client_id, redirect_uri: "http://localhost:60123/callback", code_verifier: verifier, resource: `${ISS}/mcp` });
  assert.equal(tokRes.status, 200);
  assert.equal(tokRes.headers.get("cache-control"), "no-store");
  const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };

  // 8. MCP: tool list with the token and an account-specific tool call
  const list = await s.mcp(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /start_task/);
  const call = await s.mcp(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "start_task", arguments: { title: "oauth task", budget_usdc: "0.10" } } });
  assert.match(await call.text(), /task #1 started/);
  const accId = s.accounts.findByEmail("ali@example.com")!.id;
  assert.equal(s.db.storesFor(accId).book.load().tasks.length, 1);
  const bad = await s.mcp("made-up-token", { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get("www-authenticate")!, /error="invalid_token"/);

  // 9. Refresh
  const ref = (await (await s.form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).json()) as { access_token: string };
  assert.equal((await s.mcp(ref.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status, 200);
  const reuse = await s.form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id });
  assert.equal(reuse.status, 200); // within the 30 s grace window (a lost response): a new pair, the chain stays
  assert.equal((await s.mcp(ref.access_token, { jsonrpc: "2.0", id: 6, method: "tools/list" })).status, 200); // reuse after the window revokes the chain: oauth.test.ts
});

test("security: no redirect to an unverified redirect URI; page headers; a second wallet can't be added with a session; wallet sign-in finds the same account", async () => {
  const s = server();
  const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json()) as { client_id: string };
  const q = (redirect: string) => new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" });
  const evil = await s.browser(`/authorize?${q("https://evil.example/cb")}`);
  assert.equal(evil.status, 400); // an error page, not a redirect
  assert.equal(evil.headers.get("location"), null);

  const a = await s.browser(`/authorize?${q("https://claude.ai/api/mcp/auth_callback")}`);
  const connect = a.headers.get("location")!;
  const pageRes = await s.browser(connect);
  assert.match(pageRes.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(pageRes.headers.get("x-frame-options"), "DENY");

  // Wallet sign-in: an account without email; signing in again with the same wallet → the same account.
  const w1 = privateKeyToAccount(generatePrivateKey());
  const login = async (w: typeof w1) => {
    const { message } = (await (await s.browser(`/login/siwe/message?address=${w.address}`)).json()) as { message: string };
    return s.browser("/login/siwe", { json: { message, signature: await w.signMessage({ message }) } });
  };
  assert.equal((await login(w1)).status, 200);
  const first = await s.page(connect);
  assert.deepEqual(first.state.wallets, [w1.address]);
  const accCount = s.accounts.all().length;
  s.clearCookies();
  assert.equal((await login(w1)).status, 200);
  assert.equal(s.accounts.all().length, accCount);
  await s.page(connect);

  // While the account has a wallet a second wallet can't be added with a session (needs a linked wallet's approval; panel, stage 4).
  const w2 = privateKeyToAccount(generatePrivateKey());
  const { message } = (await (await s.browser(`/login/siwe/message?address=${w2.address}`)).json()) as { message: string };
  const r = await s.browser("/account/wallets", { json: { message, signature: await w2.signMessage({ message }) } });
  assert.equal(r.status, 400);

  // Deny → access_denied to the client.
  const reqId = decodeURIComponent(connect.slice("/connect/".length));
  const deny = (await (await s.browser(`/connect/${reqId}/deny`, { json: {} })).json()) as { redirect: string };
  assert.equal(new URL(deny.redirect).searchParams.get("error"), "access_denied");
});

test("sign-in pages: English by default, another language from Accept-Language or ?lang=, the choice is remembered in a cookie", async () => {
  assert.equal(pickLang(undefined, undefined, undefined), "en");
  assert.equal(pickLang(undefined, undefined, "tr-TR,tr;q=0.9,en;q=0.8"), "tr");
  assert.equal(pickLang(undefined, undefined, "it-IT,it;q=0.9,tr;q=0.8,en;q=0.7"), "tr"); // first language we have, by preference
  assert.equal(pickLang(undefined, undefined, "de-DE,de;q=0.9,en;q=0.8"), "de");
  assert.equal(pickLang(undefined, undefined, "zh-CN,zh;q=0.9"), "zh"); // matched by the primary tag
  assert.equal(pickLang(undefined, undefined, "en;q=0.5,tr;q=0.9"), "tr"); // by q, not position
  assert.equal(pickLang("xx", "yy", "it"), "en"); // unknown everywhere → English
  assert.equal(pickLang(undefined, "en", "tr-TR"), "en"); // a saved choice beats the browser
  assert.equal(pickLang("tr", "en", "en-US"), "tr"); // an explicit choice beats everything
  assert.equal(pickLang("it", undefined, "it-IT"), "en"); // unknown languages fall back to English
  assert.equal(pickLang("ja", undefined, "en-US"), "ja");

  const s = server();
  const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json()) as { client_id: string };
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256" });
  const connect = (await s.browser(`/authorize?${q}`)).headers.get("location")!;

  const en = await (await s.browser(connect)).text();
  assert.match(en, /<html lang="en">/);
  assert.match(en, /Email me a code/);
  assert.match(en, /href="\?lang=tr"/);

  const tr = await (await s.browser(connect, { headers: { "accept-language": "tr-TR,tr;q=0.9" } })).text();
  assert.match(tr, /<html lang="tr">/);
  assert.match(tr, /E-postama kod gönder/);

  const chosen = await s.browser(`${connect}?lang=en`, { headers: { "accept-language": "tr-TR" } });
  assert.match(await chosen.text(), /<html lang="en">/);
  assert.match(chosen.headers.get("set-cookie") ?? "", /allotr_lang=en/);

  const zh = await (await s.browser(`${connect}?lang=zh`)).text();
  assert.match(zh, /<html lang="zh-Hans">/);
  assert.match(zh, /href="\?lang=ja" lang="ja">日本語</);

  const err = await (await s.browser("/connect/nope", { headers: { cookie: "allotr_lang=tr" } })).text();
  assert.match(err, /Bağlanılamadı/);
});

test("Google sign-in is bound to the browser that started it: a callback link opened elsewhere doesn't sign in (login CSRF)", async () => {
  let n = 0;
  const google = {
    begin: () => ({ url: "https://accounts.google.com/o/oauth2/v2/auth?x", flow: { state: `state-${++n}`, nonce: "n", verifier: "v" } }),
    finish: async () => ({ sub: "google-attacker", email: "attacker@example.com", emailVerified: true }),
  } as unknown as GoogleLogin;
  const s = server({ google });
  // The attacker starts the flow in their own browser and gets the callback link…
  const start = await s.app.request("/login/google?return=/app/");
  assert.equal(start.status, 302);
  const bind = start.headers.get("set-cookie") ?? "";
  assert.match(bind, /^allotr_google=state-1;/);
  assert.match(bind, /HttpOnly/i);
  // …and sends it to a victim, whose browser doesn't have the cookie: no session
  const victim = await s.app.request("/login/google/callback?state=state-1&code=c");
  assert.equal(victim.status, 400);
  assert.equal(victim.headers.get("set-cookie")?.includes("allotr_session="), false);
  assert.match(await victim.text(), /didn&#39;t start in this browser|didn't start in this browser/);
  // The same browser that started it signs in
  const again = await s.app.request("/login/google?return=/app/");
  const cookie = (again.headers.get("set-cookie") ?? "").split(";")[0]!;
  const ok = await s.app.request("/login/google/callback?state=state-2&code=c", { headers: { cookie } });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "/app/");
  assert.match(ok.headers.get("set-cookie") ?? "", /allotr_session=/);
});

test("email sign-in: a new account gets one welcome email in the page's language; signing in again doesn't", async () => {
  const welcomed: { to: string; lang: string }[] = [];
  const s = server({ welcome: (to, lang) => void welcomed.push({ to, lang }) });
  const signIn = async (lang?: string) => {
    assert.equal((await s.browser("/login/email/start", { json: { email: "new@example.com", lang } })).status, 200);
    const code = /(\d{6})/.exec(s.mails[s.mails.length - 1])![1];
    return (await (await s.browser("/login/email/verify", { json: { email: "new@example.com", code, lang } })).json()) as { ok: boolean; created: boolean };
  };
  assert.deepEqual(await signIn("tr"), { ok: true, created: true });
  assert.match(s.mails[0], /Giriş kodun/); // the code email followed the panel's language
  assert.deepEqual(welcomed, [{ to: "new@example.com", lang: "tr" }]);
  // An existing account isn't "created" again (a second email round trip would hit the 30 s gap on the real clock).
  assert.equal(s.accounts.signInWithEmail("new@example.com").created, false);
  assert.equal(welcomed.length, 1);
});

test("connect page: Base Account is offered only with its module, and the CSP allows only that folder besides the page's script", async () => {
  const open = async (extra: Parameters<typeof server>[0]) => {
    const s = server(extra);
    const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", resource: `${ISS}/mcp`, state: "x" });
    const r = await s.browser((await s.browser(`/authorize?${q}`)).headers.get("location")!);
    const html = await r.text();
    const script = /<script nonce="[^"]+">(.*?)<\/script>/s.exec(html)![1];
    assert.doesNotThrow(() => new Function(script)); // the inline script is a template string: a bad escape would only show in a browser
    return { state: JSON.parse(/id="state">(.*?)<\/script>/s.exec(html)![1]) as { baseWallet?: string }, scripts: /script-src ([^;]*)/.exec(r.headers.get("content-security-policy")!)![1] };
  };
  const module = `${ISS}/app/assets/base-wallet-abc.js`;
  const on = await open({ baseWallet: module });
  assert.equal(on.state.baseWallet, module);
  assert.match(on.scripts, /^'nonce-[^']+' http:\/\/127\.0\.0\.1:4041\/app\/assets\/$/);
  const off = await open({});
  assert.equal(off.state.baseWallet, undefined);
  assert.match(off.scripts, /^'nonce-[^']+'$/);
});

test("registration: a whole IPv6 /48 has one limit besides the one per network", async () => {
  let ip = "";
  const s = server({ clientIp: () => ip });
  const register = () => s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost/callback"] }) });
  let ok = 0;
  for (let n = 0; n < 12; n++) {
    ip = `2001:db8:1:${n}::1`;
    for (let i = 0; i < 20; i++) if ((await register()).status === 201) ok++;
  }
  assert.equal(ok, 200);
  ip = "2001:db8:2::1";
  assert.equal((await register()).status, 201);
});

test("email sign-in: a browser that signed in before gets its code while others use up the address's limit", async () => {
  let ip = "203.0.113.1";
  const s = server({ clientIp: () => ip });
  assert.equal((await s.browser("/login/email/start", { json: { email: "ali@example.com" } })).status, 200);
  const signedIn = await s.browser("/login/email/verify", { json: { email: "ali@example.com", code: /(\d{6})/.exec(s.mails[0])![1] } });
  const device = signedIn.headers.getSetCookie().find((c) => c.startsWith("allotr_device="))!.split(";")[0];
  const start = (cookie: string) => s.app.request("/login/email/start", { method: "POST", headers: { origin: ISS, "content-type": "application/json", cookie }, body: JSON.stringify({ email: "ali@example.com" }) });
  for (let i = 2; i < 11; i++) {
    ip = `203.0.113.${i}`;
    assert.equal((await start("")).status, 200);
  }
  ip = "203.0.113.50";
  assert.equal((await start("")).status, 429);
  assert.equal((await start("allotr_device=" + "x".repeat(43))).status, 429); // not a browser of this account
  assert.equal((await start(device)).status, 200);
});

test("session cookie on https: bound to this host; a session from before keeps working and moves over; the plain name is no way in for a new one", async () => {
  const s = server({ secureCookies: true });
  const sessions = new Sessions({ store: s.db.auth });
  const account = s.accounts.signInWithEmail("ali@example.com").account.id;
  const get = (cookie: string) => s.app.request("/connect/x", { headers: { cookie } });
  const signedIn = (cookie: string) => !!sessions.get(sessionToken(cookie));
  // Signing in: the "__Host-" name with what browsers require of it
  assert.equal((await s.browser("/login/email/start", { json: { email: "ali@example.com" } })).status, 200);
  const ok = await s.browser("/login/email/verify", { json: { email: "ali@example.com", code: /(\d{6})/.exec(s.mails[0])![1] } });
  const set = ok.headers.getSetCookie().filter((c) => c.includes("allotr_session="));
  assert.equal(set.length, 1);
  assert.match(set[0], /^__Host-allotr_session=h\.[\w-]+; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  const token = /=([^;]+)/.exec(set[0])![1];
  assert.equal(signedIn(`__Host-allotr_session=${token}`), true);
  // The same token under the plain name (which another host of the domain could set) isn't read, and never goes first
  assert.equal(signedIn(`allotr_session=${token}`), false);
  const old = sessions.create(account).token;
  assert.equal(sessionToken(`allotr_session=${old}; __Host-allotr_session=${token}`), token);
  // A session from before the update
  assert.equal(signedIn(`allotr_session=${old}`), true);
  assert.deepEqual((await get(`allotr_session=${old}`)).headers.getSetCookie(), []); // not due yet
  const aged = "from-before-the-update";
  const t = Math.floor(Date.now() / 1000);
  s.db.auth.putSession(createHash("sha256").update(aged).digest("hex"), account, "csrf", t - 5 * 86400, t + 25 * 86400);
  const moved = (await get(`allotr_session=${aged}`)).headers.getSetCookie();
  assert.equal(moved.length, 1);
  assert.match(moved[0], /^__Host-allotr_session=from-before-the-update; /);
  // Signing out clears both names and ends the session
  const out = await s.app.request("/logout", { method: "POST", headers: { origin: ISS, "content-type": "application/json", cookie: `allotr_session=${aged}; __Host-allotr_session=${aged}` }, body: "{}" });
  assert.deepEqual(out.headers.getSetCookie().map((c) => c.split("=")[0]).sort(), ["__Host-allotr_session", "allotr_session"]);
  assert.equal(sessions.get(aged), undefined);
});

test("while the security engine has stopped new accounts, none is opened, and those there are sign in as always", async () => {
  let closed = false;
  const s = server({ closed: () => closed });
  const signIn = async (email: string) => {
    assert.equal((await s.browser("/login/email/start", { json: { email } })).status, 200);
    const code = s.mails.at(-1)!.match(/\b(\d{6})\b/)![1];
    return s.browser("/login/email/verify", { json: { email, code } });
  };
  s.accounts.create({ email: "ali@example.com" });
  closed = true;
  const fresh = await signIn("new@example.com");
  assert.deepEqual([fresh.status, ((await fresh.json()) as { code?: string }).code], [503, "paused"]);
  assert.equal(s.accounts.findByEmail("new@example.com"), undefined);
  assert.equal((await signIn("ali@example.com")).status, 200);
  closed = false;
  assert.equal((await signIn("other@example.com")).status, 200);
});
