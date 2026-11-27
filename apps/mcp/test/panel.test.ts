// Panel API'si: oturumla hesap özeti, imzalı cüzdan ekleme/çıkarma/sıralama, bağlı uygulamalar, oturumla onay/ayar uçları.
// Güvenlik: e-posta oturumu tek başına cüzdan ekleyemez/çıkaramaz; CSRF ve köken; tekrar oynatma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseUnits, verifyMessage, verifyTypedData, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotr/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AesGcmVault } from "../src/keys.ts";
import { AccountService } from "../src/accounts.ts";
import { GrantIndexer } from "../src/funding.ts";
import { TenantRegistry, type TenantEnv } from "../src/tenant.ts";
import { createMcpApp } from "../src/server.ts";
import { OAuthServer } from "../src/oauth.ts";
import { EmailLogin, Sessions, type Mailer } from "../src/login.ts";
import { SiweService } from "../src/siwe.ts";
import { bearerResolver, connectTypes, mountAuth, PANEL_PATH_RE, SESSION_COOKIE } from "../src/oauth-http.ts";
import { mountPanel, sessionOrBearer, walletTypes } from "../src/panel-http.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";

const ISS = "http://localhost:5174";
const u = (s: string) => parseUnits(s, 6);
const domain = decisionDomain(84532);

function server() {
  const db = openMcpDatabase(":memory:");
  const accounts = new AccountService(db.accounts, new AesGcmVault("55".repeat(32)));
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1", policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 3600, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => 0n, availableToTopUp: async () => 0n,
  };
  const registry = new TenantRegistry({ env, db, accounts, indexer: new GrantIndexer({ reader: { count: async () => 0n, grants: async () => [] }, store: db.grants }) });
  const oauth = new OAuthServer({ store: db.auth, issuer: ISS, resource: `${ISS}/mcp` });
  const sessions = new Sessions({ store: db.auth });
  const siwe = new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => verifyMessage({ address, message, signature }), publicUrl: ISS, chainId: 84532 });
  const mails: string[] = [];
  const mailer: Mailer = { send: async (m) => void mails.push(m.text) };
  const bearer = bearerResolver({ oauth, tenant: (id) => registry.get(id), accountExists: (id) => !!accounts.get(id) });
  const app = createMcpApp(sessionOrBearer({ bearer, sessions, tenant: (id) => registry.get(id), origins: [ISS] }), {
    chainId: 84532,
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: decisionTypes, primaryType: "Decision", message, signature }),
    verifySettings: (address, message, signature) => verifyTypedData({ address, domain, types: settingsTypes, primaryType: "McpSettings", message, signature }),
  });
  mountAuth(app, {
    oauth, store: db.auth, accounts, sessions, email: new EmailLogin({ store: db.auth, mailer }), siwe,
    verifyConnect: (address, message, signature) => verifyTypedData({ address, domain, types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: 84532, secureCookies: false,
  });
  mountPanel(app, {
    sessions, accounts, oauth, siwe, chainId: 84532, origins: [ISS], globalKv: db.storesFor("_global").kv, grants: async () => [],
    verifyWallet: (address, action, message, signature) => verifyTypedData({ address, domain, types: walletTypes, primaryType: action, message: message as never, signature }),
  });

  let cookie = "";
  let csrf = "";
  const req = async (path: string, json?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.request(path, {
      method: json === undefined ? "GET" : "POST",
      headers: { origin: ISS, ...(cookie ? { cookie } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...headers },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const set = r.headers.get("set-cookie");
    if (set?.startsWith(`${SESSION_COOKIE}=`)) cookie = set.split(";")[0];
    return r;
  };
  const me = async () => {
    const r = await req("/api/me");
    if (r.status !== 200) return { status: r.status } as { status: number; wallets?: Address[]; account?: string };
    const j = (await r.json()) as { csrf: string; wallets: Address[]; account: string; orchestrator: Address };
    csrf = j.csrf;
    return { status: 200, ...j };
  };
  const siweSign = async (w: PrivateKeyAccount) => {
    const { message } = (await (await req(`/login/siwe/message?address=${w.address}`)).json()) as { message: string };
    return { message, signature: await w.signMessage({ message }) };
  };
  const emailLogin = async (email: string) => {
    await req("/login/email/start", { email });
    await req("/login/email/verify", { email, code: /(\d{6})/.exec(mails[mails.length - 1])![1] });
  };
  const sign = (w: PrivateKeyAccount, primaryType: keyof typeof walletTypes, message: Record<string, unknown>) =>
    w.signTypedData({ domain, types: walletTypes, primaryType, message: message as never });
  return { db, accounts, app, req, me, siweSign, emailLogin, sign, logout: () => ((cookie = ""), (csrf = "")), oauth };
}

test("panel: oturum yoksa 401; e-postayla giriş; ilk cüzdan; ikinci cüzdan bağlı cüzdanın onayıyla; sıra ve çıkarma imzalı", async () => {
  const s = server();
  assert.equal((await s.me()).status, 401);
  assert.deepEqual(await (await s.app.request("/api/config")).json(), { google: false });
  await s.emailLogin("ayse@example.com");
  let me = await s.me();
  assert.equal(me.status, 200);
  assert.deepEqual(me.wallets, []);

  const w1 = privateKeyToAccount(generatePrivateKey());
  const w2 = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w1))).status, 200); // ilk cüzdan: onaysız
  // İkinci cüzdan onaysız ya da yabancı onayıyla eklenemez.
  assert.equal((await s.req("/api/wallets", await s.siweSign(w2))).status, 400);
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const strangerApproval = { signer: stranger.address, deadline: dl, signature: await s.sign(stranger, "LinkWallet", { account: me.account, wallet: w2.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...(await s.siweSign(w2)), approval: strangerApproval })).status, 400);
  // w1 imzası ama mesajdaki cüzdan farklı (başka bir cüzdanı eklemek için verilmiş onay) → ret.
  const wrongTarget = { signer: w1.address, deadline: dl, signature: await s.sign(w1, "LinkWallet", { account: me.account, wallet: stranger.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...(await s.siweSign(w2)), approval: wrongTarget })).status, 400);
  const ok = { signer: w1.address, deadline: dl, signature: await s.sign(w1, "LinkWallet", { account: me.account, wallet: w2.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...(await s.siweSign(w2)), approval: ok })).status, 200);
  me = await s.me();
  assert.deepEqual(me.wallets, [w1.address, w2.address]);

  // Sıra: imzalı; aynı imza tekrar kullanılamaz (eski sıraya döndürme yok).
  const order = [w2.address, w1.address];
  const orderMsg = { account: me.account, order: order.map((a) => a.toLowerCase()).join(","), deadline: BigInt(dl) };
  const orderBody = { order, deadline: dl, signer: w2.address, signature: await s.sign(w2, "WalletOrder", orderMsg) };
  assert.equal((await s.req("/api/wallets/order", orderBody)).status, 200);
  assert.deepEqual((await s.me()).wallets, order);
  assert.equal((await s.req("/api/wallets/order", orderBody)).status, 400);

  // CSRF jetonu olmadan / başka kökenden değiştirici istek reddedilir.
  const rmMsg = { account: me.account, wallet: w2.address, deadline: BigInt(dl) };
  const rmBody = { wallet: w2.address, deadline: dl, signer: w1.address, signature: await s.sign(w1, "UnlinkWallet", rmMsg) };
  assert.equal((await s.req("/api/wallets/remove", rmBody, { "x-csrf-token": "yanlis" })).status, 403);
  assert.equal((await s.req("/api/wallets/remove", rmBody, { origin: "https://evil.example" })).status, 403);
  // İmzasız çıkarma yok (e-posta oturumu tek başına yetmez).
  assert.equal((await s.req("/api/wallets/remove", { wallet: w2.address, deadline: dl })).status, 400);
  assert.equal((await s.req("/api/wallets/remove", rmBody)).status, 200);
  assert.deepEqual((await s.me()).wallets, [w1.address]);
});

test("panel: onay/ayar/geçmiş uçları oturumla çalışır, POST'ta CSRF şart; bağlı uygulamalar listelenir ve kesilir; dönüş yolu sadece /app", async () => {
  const s = server();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200); // cüzdanla giriş → hesap + bağlı cüzdan
  const me = await s.me();
  assert.deepEqual(me.wallets, [w.address]);

  const appr = (await (await s.req("/approvals")).json()) as { signers: Address[] };
  assert.deepEqual(appr.signers, [w.address]);
  assert.equal((await s.req("/history")).status, 200);

  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const msg = { target: u("0.30"), refillBelow: u("0.05"), shareApprovalPct: 0n, deadline: BigInt(dl) };
  const sig = await w.signTypedData({ domain, types: settingsTypes, primaryType: "McpSettings", message: msg });
  const body = { target: msg.target.toString(), refillBelow: msg.refillBelow.toString(), shareApprovalPct: "0", deadline: dl, signature: sig };
  assert.equal((await s.req("/settings", body, { "x-csrf-token": "yanlis" })).status, 401);
  assert.equal((await s.req("/settings", body)).status, 200);

  // Başka hesabın oturumu bu hesabın ayarını görmez.
  s.logout();
  assert.equal((await s.req("/settings")).status, 401); // ne oturum ne jeton
  await s.emailLogin("baska@example.com");
  await s.me();
  const other = (await (await s.req("/settings")).json()) as { settings: { target: string } };
  assert.equal(other.settings.target, u("0.20").toString());

  // Bağlı uygulamalar: bir OAuth bağlantısı oluştur, listede gör, kes.
  const account = s.accounts.findByEmail("baska@example.com")!.id;
  const reg = s.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const verifier = "b".repeat(43);
  const r2 = await s.oauth.startAuthorization(new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  }));
  const code2 = new URL(s.oauth.approve(r2.id, account)).searchParams.get("code")!;
  const tok = await s.oauth.token(new URLSearchParams({ grant_type: "authorization_code", code: code2, client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: verifier }));
  const apps = (await (await s.req("/api/apps")).json()) as { apps: { clientId: string; name: string }[] };
  assert.deepEqual(apps.apps.map((a) => a.name), ["Claude"]);
  assert.ok(s.oauth.verifyAccess(tok.access_token));
  assert.equal((await s.req("/api/apps/revoke", { clientId: reg.client_id })).status, 200);
  assert.equal(s.oauth.verifyAccess(tok.access_token), undefined);

  for (const ok of ["/app", "/app/", "/app/gecmis"]) assert.ok(PANEL_PATH_RE.test(ok), ok);
  for (const bad of ["https://evil.example", "//evil.example", "/app/../x", "/appx", "/app?x=//evil"]) assert.ok(!PANEL_PATH_RE.test(bad), bad);
});
