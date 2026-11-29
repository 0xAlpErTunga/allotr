// Uçtan uca: bir MCP istemcisinin (Claude gibi) Allotr'a OAuth ile bağlanması, HTTP üzerinden.
//   401 + WWW-Authenticate → meta veri → DCR → /authorize → giriş sayfası → e-posta kodu → cüzdan bağlama (SIWE)
//   → cüzdan imzalı onay → kod → jeton (PKCE) → MCP araç çağrısı → yenileme. Ayrıca güvenlik reddi durumları.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseUnits, verifyMessage, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotr/client";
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
import { bearerResolver, connectTypes, mountAuth, SESSION_COOKIE } from "../src/oauth-http.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";

const ISS = "http://127.0.0.1:4041";
const u = (s: string) => parseUnits(s, 6);
const verifier = "test-verifier-".padEnd(64, "x");
const challenge = createHash("sha256").update(verifier).digest("base64url");

function server() {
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
      verifySettings: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message, signature }),
    },
  );
  mountAuth(app, {
    oauth, store: db.auth, accounts, sessions: new Sessions({ store: db.auth }), email: new EmailLogin({ store: db.auth, mailer }),
    siwe: new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => verifyMessage({ address, message, signature }), publicUrl: ISS, chainId: 84532 }),
    verifyConnect: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: 84532, secureCookies: false,
  });

  // Basit tarayıcı: çerez kavanozu + aynı köken.
  let cookie = "";
  let csrf = "";
  const browser = async (path: string, init: { method?: string; json?: unknown; headers?: Record<string, string> } = {}) => {
    const r = await app.request(path, {
      method: init.method ?? (init.json === undefined ? "GET" : "POST"),
      headers: { origin: ISS, ...(cookie ? { cookie } : {}), ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...init.headers },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    });
    const set = r.headers.get("set-cookie");
    if (set?.startsWith(`${SESSION_COOKIE}=`)) cookie = set.split(";")[0];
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

test("OAuth uçtan uca: kayıt → e-posta girişi → cüzdan bağlama → imzalı onay → jeton → MCP → yenileme", async () => {
  const s = server();
  const wallet = privateKeyToAccount(generatePrivateKey());

  // 1. Jetonsuz MCP → 401 + nereye gidileceği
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

  // 3. /authorize → /connect sayfası
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://localhost:60123/callback", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "mcp", resource: `${ISS}/mcp` });
  const a = await s.browser(`/authorize?${q}`);
  assert.equal(a.status, 302);
  const connect = a.headers.get("location")!;
  assert.match(connect, /^\/connect\//);
  const reqId = decodeURIComponent(connect.slice("/connect/".length));
  let p = await s.page(connect);
  assert.equal(p.state.loggedIn, false);
  assert.equal(p.state.clientName, "Claude Code");
  assert.match(p.html, /bu bilgisayarda çalışan bir uygulamaya/); // loopback uyarısı

  // Oturumsuz onay denemesi reddedilir.
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: {} })).status, 401);

  // 4. E-posta kodu
  assert.equal((await s.browser("/login/email/start", { json: { email: "ali@example.com" } })).status, 200);
  const code = /(\d{6})/.exec(s.mails[0])![1];
  // Başka kökenden çağrı reddedilir (CSRF).
  assert.equal((await s.browser("/login/email/verify", { json: { email: "ali@example.com", code }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await s.browser("/login/email/verify", { json: { email: "ali@example.com", code } })).status, 200);
  p = await s.page(connect);
  assert.equal(p.state.loggedIn, true);
  assert.deepEqual(p.state.wallets, []);

  // 5. Cüzdan bağla (SIWE metni sunucuda üretilir)
  const { message } = (await (await s.browser(`/login/siwe/message?address=${wallet.address}`)).json()) as { message: string };
  assert.equal((await s.browser("/account/wallets", { json: { message, signature: await wallet.signMessage({ message }) }, headers: { "x-csrf-token": "yanlis" } })).status, 403);
  const { message: m2 } = (await (await s.browser(`/login/siwe/message?address=${wallet.address}`)).json()) as { message: string };
  assert.equal((await s.browser("/account/wallets", { json: { message: m2, signature: await wallet.signMessage({ message: m2 }) } })).status, 200);
  p = await s.page(connect);
  assert.deepEqual(p.state.wallets, [wallet.address]);

  // 6. Onay: typed data sunucudan; bağlı olmayan cüzdanın imzası reddedilir; bağlı cüzdan imzalar.
  const td = ((await (await s.browser(`/connect/${reqId}/typed-data`, { json: {} })).json()) as { typedData: { message: { deadline: string; account: string } } }).typedData;
  const msg = { ...td.message, deadline: BigInt(td.message.deadline) } as never;
  const stranger = privateKeyToAccount(generatePrivateKey());
  const badSig = await stranger.signTypedData({ domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message: msg });
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: { address: stranger.address, deadline: td.message.deadline, signature: badSig } })).status, 400);
  const forged = await stranger.signTypedData({ domain: decisionDomain(84532), types: connectTypes, primaryType: "Connect", message: msg });
  assert.equal((await s.browser(`/connect/${reqId}/approve`, { json: { address: wallet.address, deadline: td.message.deadline, signature: forged } })).status, 400); // adres bağlı ama imza başkasının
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

  // 8. MCP: jetonla araç listesi ve hesaba özel araç çağrısı
  const list = await s.mcp(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /start_task/);
  const call = await s.mcp(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "start_task", arguments: { title: "oauth görevi", budget_usdc: "0.10" } } });
  assert.match(await call.text(), /görev #1 başladı/);
  const accId = s.accounts.findByEmail("ali@example.com")!.id;
  assert.equal(s.db.storesFor(accId).book.load().tasks.length, 1);
  const bad = await s.mcp("uydurma-jeton", { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get("www-authenticate")!, /error="invalid_token"/);

  // 9. Yenileme
  const ref = (await (await s.form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).json()) as { access_token: string };
  assert.equal((await s.mcp(ref.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status, 200);
  const reuse = await s.form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id });
  assert.equal(reuse.status, 400);
  assert.equal((await s.mcp(ref.access_token, { jsonrpc: "2.0", id: 6, method: "tools/list" })).status, 401); // zincir iptal
});

test("güvenlik: doğrulanmamış dönüş adresine yönlendirme yok; sayfa başlıkları; ikinci cüzdan oturumla eklenemez; cüzdanla giriş aynı hesabı bulur", async () => {
  const s = server();
  const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json()) as { client_id: string };
  const q = (redirect: string) => new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" });
  const evil = await s.browser(`/authorize?${q("https://evil.example/cb")}`);
  assert.equal(evil.status, 400); // yönlendirme değil, hata sayfası
  assert.equal(evil.headers.get("location"), null);

  const a = await s.browser(`/authorize?${q("https://claude.ai/api/mcp/auth_callback")}`);
  const connect = a.headers.get("location")!;
  const pageRes = await s.browser(connect);
  assert.match(pageRes.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(pageRes.headers.get("x-frame-options"), "DENY");

  // Cüzdanla giriş: e-postasız hesap; aynı cüzdanla tekrar → aynı hesap.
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

  // Hesapta cüzdan varken oturumla ikinci cüzdan eklenemez (bağlı cüzdan onayı gerekir; panel, aşama 4).
  const w2 = privateKeyToAccount(generatePrivateKey());
  const { message } = (await (await s.browser(`/login/siwe/message?address=${w2.address}`)).json()) as { message: string };
  const r = await s.browser("/account/wallets", { json: { message, signature: await w2.signMessage({ message }) } });
  assert.equal(r.status, 400);

  // Reddet → istemciye access_denied.
  const reqId = decodeURIComponent(connect.slice("/connect/".length));
  const deny = (await (await s.browser(`/connect/${reqId}/deny`, { json: {} })).json()) as { redirect: string };
  assert.equal(new URL(deny.redirect).searchParams.get("error"), "access_denied");
});
