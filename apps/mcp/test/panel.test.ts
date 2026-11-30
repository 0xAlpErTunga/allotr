// Panel API'si: oturumla hesap özeti, imzalı cüzdan ekleme/çıkarma/sıralama, bağlı uygulamalar, oturumla onay/ayar uçları.
// Güvenlik: e-posta oturumu tek başına cüzdan ekleyemez/çıkaramaz; CSRF ve köken; tekrar oynatma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getAddress, parseUnits, verifyMessage, verifyTypedData, type Address } from "viem";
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
import { BillingStore, createCredit, DEFAULT_FEE_POLICY, webhookCipher, type FeeGrantChain } from "@allotr/facilitator-app/billing";
import type { FacilitatorPanelOptions } from "../src/facilitator-panel.ts";
import { MemoryDirectoryStore, SellerDirectory, sellerTypes } from "../src/directory.ts";

const ISS = "http://localhost:5174";
const u = (s: string) => parseUnits(s, 6);
const domain = decisionDomain(84532);

function server(opts: { facilitator?: FacilitatorPanelOptions; directory?: SellerDirectory } = {}) {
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
    facilitator: opts.facilitator,
    ...(opts.directory ? { directory: opts.directory } : {}),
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
  const msg = { target: u("0.30"), refillBelow: u("0.05"), shareApprovalPct: 0n, sellerMode: 0n, suspendedAction: 1n, approvalPct: 25n, deadline: BigInt(dl) };
  const sig = await w.signTypedData({ domain, types: settingsTypes, primaryType: "McpSettings", message: msg });
  const body = { target: msg.target.toString(), refillBelow: msg.refillBelow.toString(), shareApprovalPct: "0", sellerMode: "0", suspendedAction: "1", approvalPct: "25", deadline: dl, signature: sig };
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

// ── Facilitator bölümü ─────────────────────────────────────────────────

function facilitatorSetup() {
  const collector = privateKeyToAccount(generatePrivateKey()).address;
  const usdc = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
  const grants = new Map<bigint, { owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number }>();
  const reader: FeeGrantChain = {
    collector, usdc,
    grant: async (id) => grants.get(id) ?? null,
    available: async () => 1_000_000n,
    balance: async () => 5_000_000n,
    allowance: async () => 5_000_000n,
  };
  const store = new BillingStore(":memory:");
  const credit = createCredit({ store, chain: reader, fee: DEFAULT_FEE_POLICY });
  return { collector, usdc, grants, store, opts: { store, reader, credit, url: "https://facilitator.example" } satisfies FacilitatorPanelOptions };
}

test("panel/facilitator: kapalıyken 404; anahtar imzayla oluşur ve bir kez döner, payTo bağlı cüzdanlarla dolar; yabancı imza ve CSRF'siz istek reddedilir", async () => {
  assert.equal((await server({ facilitator: facilitatorSetup().opts }).req("/api/facilitator")).status, 401); // oturum yok
  const off = server();
  await off.emailLogin("x@example.com");
  await off.me();
  assert.equal((await off.req("/api/facilitator")).status, 404);

  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("satici@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  const me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 300);

  const st0 = (await (await s.req("/api/facilitator")).json()) as { url: string; collector: string; keys: unknown[]; payTo: string[]; cap: string };
  assert.equal(st0.url, "https://facilitator.example");
  assert.equal(st0.collector, f.collector);
  assert.deepEqual(st0.keys, []);
  assert.equal(st0.cap, "125000"); // yeni hesap: 1.25 × 0.10

  // Yabancı cüzdanın imzası geçmez
  const stranger = privateKeyToAccount(generatePrivateKey());
  const bad = await s.req("/api/facilitator/keys", { name: "üretim", deadline: dl, signer: stranger.address, signature: await s.sign(stranger, "CreateApiKey", { account: me.account, name: "üretim", deadline: BigInt(dl) }) });
  assert.equal(bad.status, 400);
  // Mesajdaki ad farklıysa geçmez
  const wrong = await s.req("/api/facilitator/keys", { name: "üretim", deadline: dl, signer: w.address, signature: await s.sign(w, "CreateApiKey", { account: me.account, name: "başka", deadline: BigInt(dl) }) });
  assert.equal(wrong.status, 400);

  const sig = await s.sign(w, "CreateApiKey", { account: me.account, name: "üretim", deadline: BigInt(dl) });
  assert.equal((await s.req("/api/facilitator/keys", { name: "üretim", deadline: dl, signer: w.address, signature: sig }, { "x-csrf-token": "bad" })).status, 403);
  const ok = await s.req("/api/facilitator/keys", { name: "üretim", deadline: dl, signer: w.address, signature: sig });
  assert.equal(ok.status, 200);
  const { key, secret } = (await ok.json()) as { key: { id: string }; secret: string };
  assert.equal(f.store.findActiveKey(secret)?.account, me.account);
  const st1 = (await (await s.req("/api/facilitator")).json()) as { keys: { id: string; prefix: string }[]; payTo: string[] };
  assert.equal(st1.keys.length, 1);
  assert.equal(JSON.stringify(st1).includes(secret), false); // anahtar listede görünmez
  assert.deepEqual(st1.payTo, [w.address]); // ilk anahtarla bağlı cüzdan payTo listesine eklendi

  // payTo ekle / çıkar (imzalı), anahtar iptal (imzalı)
  const extra = privateKeyToAccount(generatePrivateKey()).address;
  const add = await s.req("/api/facilitator/pay-to", { address: extra, deadline: dl, signer: w.address, signature: await s.sign(w, "AddPayTo", { account: me.account, address: extra, deadline: BigInt(dl) }) });
  assert.deepEqual(((await add.json()) as { payTo: string[] }).payTo, [w.address, extra]);
  const rm = await s.req("/api/facilitator/pay-to/remove", { address: extra, deadline: dl, signer: w.address, signature: await s.sign(w, "RemovePayTo", { account: me.account, address: extra, deadline: BigInt(dl) }) });
  assert.deepEqual(((await rm.json()) as { payTo: string[] }).payTo, [w.address]);
  const rv = await s.req("/api/facilitator/keys/revoke", { keyId: key.id, deadline: dl, signer: w.address, signature: await s.sign(w, "RevokeApiKey", { account: me.account, keyId: key.id, deadline: BigInt(dl) }) });
  assert.equal(rv.status, 200);
  assert.equal(f.store.findActiveKey(secret), undefined);
});

test("panel/facilitator: ücret izni sadece sahibi hesaba bağlı ve agent'ı toplayıcı olan geçerli bir izinse bağlanır; bir izin tek hesaba", async () => {
  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("satici@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  await s.req("/api/wallets", await s.siweSign(w));
  const me = await s.me();
  const future = Math.floor(Date.now() / 1000) + 86_400;
  f.grants.set(1n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: false, expiry: future });
  f.grants.set(2n, { owner: privateKeyToAccount(generatePrivateKey()).address, agent: f.collector, token: f.usdc, revoked: false, expiry: future }); // başkasının
  f.grants.set(3n, { owner: w.address, agent: privateKeyToAccount(generatePrivateKey()).address, token: f.usdc, revoked: false, expiry: future }); // başka agent
  f.grants.set(4n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: true, expiry: future });

  const bind = (grantId: string) => s.req("/api/facilitator/fee-grants", { grantId });
  for (const [id, re] of [["2", /bu hesaba bağlı bir cüzdan değil/], ["3", /toplayıcıya verilmemiş/], ["4", /iptal/], ["9", /zincirde yok/]] as const) {
    const r = await bind(id);
    assert.equal(r.status, 400, `${id}: ${await r.clone().text()}`);
    assert.match(((await r.json()) as { error: string }).error, re);
  }
  assert.equal((await bind("1")).status, 200);
  assert.deepEqual(f.store.listFeeGrants(me.account!).map((g) => g.grantId), [1n]);
  const st = (await (await s.req("/api/facilitator")).json()) as { feeGrants: { grantId: string; collectable: string }[] };
  assert.deepEqual(st.feeGrants, [{ grantId: "1", owner: w.address, collectable: "1000000" }]);

  // Aynı izin başka bir hesaba bağlanamaz
  f.store.addFeeGrant("baska-hesap", 5n, w.address);
  f.grants.set(5n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: false, expiry: future });
  assert.equal((await bind("5")).status, 409);
});

test("panel/facilitator web kancaları: anahtarsız sunucuda kapalı; ekleme imzalı, sır bir kez ve şifreli; adres/olay kontrolü; deneme kutuya yazılır; silme imzalı", async () => {
  const f0 = facilitatorSetup();
  const s0 = server({ facilitator: f0.opts });
  await s0.emailLogin("a@example.com");
  await s0.me();
  assert.equal(((await (await s0.req("/api/facilitator")).json()) as { webhooks: unknown }).webhooks, null);
  assert.equal((await s0.req("/api/facilitator/webhooks", { url: "https://x.example/" })).status, 404);

  const f = facilitatorSetup();
  const cipher = webhookCipher("0x" + "44".repeat(32));
  const s = server({ facilitator: { ...f.opts, webhookCipher: cipher } });
  await s.emailLogin("satici@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  const me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const add = async (url: string, events: string, signUrl = url) =>
    s.req("/api/facilitator/webhooks", { url, events, deadline: dl, signer: w.address, signature: await s.sign(w, "AddWebhook", { account: me.account, url: signUrl, events, deadline: BigInt(dl) }) });

  assert.equal((await add("http://magaza.example/hook", "fees.collected")).status, 400); // https değil
  assert.equal((await add("https://10.0.0.5/hook", "fees.collected")).status, 400); // özel adres
  assert.equal((await add("https://magaza.example/hook", "uydurma")).status, 400); // olay yok
  assert.equal((await add("https://magaza.example/hook", "fees.collected", "https://saldirgan.example/")).status, 400); // imzalanan adres farklı

  const ok = await add("https://magaza.example/hook", "settlement.succeeded,fees.collected");
  assert.equal(ok.status, 200);
  const { id, secret } = (await ok.json()) as { id: string; secret: string };
  assert.match(secret, /^whsec_/);
  const ep = f.store.getWebhook(id)!;
  assert.equal(ep.account, me.account);
  assert.ok(!ep.secretEnc.includes(secret));
  assert.equal(cipher.decrypt(ep.secretEnc, id, me.account!), secret);

  const st = (await (await s.req("/api/facilitator")).json()) as { webhooks: { endpoints: { id: string; events: string[] }[]; events: string[] } };
  assert.deepEqual(st.webhooks.endpoints.map((e) => [e.id, e.events]), [[id, ["settlement.succeeded", "fees.collected"]]]);
  assert.equal(JSON.stringify(st).includes(secret), false);
  assert.equal(st.webhooks.events.length, 5);

  // Deneme bildirimi: oturumla, olay kutusuna sadece bu adres için
  const t = await s.req("/api/facilitator/webhooks/test", { webhookId: id });
  assert.equal(t.status, 200);
  const due = f.store.dueDeliveries();
  assert.deepEqual(due.map((d) => [d.endpointId, d.type]), [[id, "ping"]]);
  assert.equal((JSON.parse(due[0]!.body) as { network: string }).network, "eip155:84532"); // gerçek olaylarla aynı biçim
  assert.equal((await s.req("/api/facilitator/webhooks/test", { webhookId: "wh_0000000000000000" })).status, 404);

  // Silme: imzalı; başka id'yi imzalayan imza geçmez
  const rmBad = await s.req("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl, signer: w.address, signature: await s.sign(w, "RemoveWebhook", { account: me.account, webhookId: "wh_1111111111111111", deadline: BigInt(dl) }) });
  assert.equal(rmBad.status, 400);
  const rm = await s.req("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl, signer: w.address, signature: await s.sign(w, "RemoveWebhook", { account: me.account, webhookId: id, deadline: BigInt(dl) }) });
  assert.equal(rm.status, 200);
  assert.equal(f.store.getWebhook(id), undefined);
  assert.equal(f.store.dueDeliveries().length, 0);
});

test("panel satıcı dizini: oturum + CSRF; dosya + payTo imzasıyla doğrulama; başka hesap aynı alan adını alamaz; yoksa 404", async () => {
  const files = new Map<string, unknown>();
  const directory = new SellerDirectory({
    store: new MemoryDirectoryStore(),
    fetch: async (url) => (files.has(new URL(url).hostname) ? Response.json(files.get(new URL(url).hostname)) : new Response("", { status: 404 })),
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: sellerTypes, primaryType: "VerifySeller", message, signature }),
  });
  assert.equal((await server().req("/api/sellers")).status, 404); // bölüm kapalı

  const s = server({ directory });
  assert.equal((await s.req("/api/sellers")).status, 401);
  await s.emailLogin("satici@example.com");
  const me = await s.me();
  const st = (await (await s.req("/api/sellers")).json()) as { domains: unknown[]; example: { account: string }; types: Record<string, unknown> };
  assert.deepEqual(st.domains, []);
  assert.equal(st.example.account, me.account);
  assert.ok(st.types.VerifySeller);

  const pay = privateKeyToAccount(generatePrivateKey());
  files.set("api.satici.example", { allotr: 1, account: me.account, payTo: [pay.address], serviceName: "Satıcı" });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await pay.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: "api.satici.example", account: me.account!, payTo: pay.address, deadline } });
  const body = { domain: "api.satici.example", proofs: [{ address: pay.address, deadline: deadline.toString(), signature }] };
  assert.equal((await s.req("/api/sellers", body, { "x-csrf-token": "yanlis" })).status, 403);
  const ok = await s.req("/api/sellers", body);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(((await ok.json()) as { entry: { status: string } }).entry.status, "verified");
  assert.equal((await s.req("/api/sellers/recheck", { domain: "api.satici.example" })).status, 200);
  assert.equal((await s.req("/api/sellers/recheck", { domain: "api.satici.example" })).status, 429); // dakikada bir

  // Başka hesap: aynı alan adı 409
  s.logout();
  await s.emailLogin("rakip@example.com");
  const me2 = await s.me();
  files.set("api.satici.example", { allotr: 1, account: me2.account, payTo: [pay.address] });
  const sig2 = await pay.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: "api.satici.example", account: me2.account!, payTo: pay.address, deadline } });
  const r2 = await s.req("/api/sellers", { domain: "api.satici.example", proofs: [{ address: pay.address, deadline: deadline.toString(), signature: sig2 }] });
  assert.equal(r2.status, 409);
  assert.equal((await s.req("/api/sellers/remove", { domain: "api.satici.example" })).status, 404); // başkasınınkini silemez
});
