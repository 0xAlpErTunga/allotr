// Panel API: account summary with a session, signed wallet add/remove/order, connected apps, approval/settings endpoints with a session.
// Security: an email session alone can't add/remove wallets; CSRF and origin; replay.

import { test } from "node:test";
import { ApiError, NETWORKS, gatewayBurnTypedData, paymentDecisionTypes } from "@allotrxyz/shared";
import { SellerGateway } from "../src/seller-gateway.ts";
import { assertMayGrant, TERMS_VERSION } from "../src/terms.ts";
import { INVITE_COOKIE, Invites } from "../src/invites.ts";
import { RegionGate } from "../src/regions.ts";
import type { KvStore } from "../src/store.ts";
import type { SanctionsCheck } from "@allotrxyz/shared";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { getAddress, parseUnits, verifyMessage, verifyTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AesGcmVault } from "../src/keys.ts";
import { AccountService } from "../src/accounts.ts";
import { GrantIndexer } from "../src/funding.ts";
import { TenantRegistry, type TenantEnv } from "../src/tenant.ts";
import { createMcpApp } from "../src/server.ts";
import { OAuthServer } from "../src/oauth.ts";
import { EmailLogin, Sessions, type Mailer } from "../src/login.ts";
import { SiweService } from "../src/siwe.ts";
import { bearerResolver, connectTypes, mountAuth, PANEL_PATH_RE, SESSION_COOKIE, DEVICE_COOKIE, CODE_COOKIE } from "../src/oauth-http.ts";
import { mountPanel, safeSignShape, sessionOrBearer, walletTypes } from "../src/panel-http.ts";
import { mountCspReports, panelHeaders } from "../src/panel-headers.ts";
import { createLogos, type Logos } from "../src/logos.ts";
import type { MarketResponse } from "../src/market.ts";
import type { ExtraOutcome, RefundOutcome } from "../src/tools.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";
import { BillingStore, createCredit, DEFAULT_FEE_POLICY, webhookCipher, type FeeGrantChain } from "@allotrxyz/facilitator-app/billing";
import { DiscoveryStore } from "@allotrxyz/facilitator-app/discovery";
import type { FacilitatorPanelOptions } from "../src/facilitator-panel.ts";
import { MemoryDirectoryStore, SellerDirectory, sellerTypes } from "../src/directory.ts";

const ISS = "http://localhost:5174";
const u = (s: string) => parseUnits(s, 6);
const domain = decisionDomain(84532);

function server(opts: { region?: (kv: (account: string) => KvStore) => RegionGate; ip?: () => string; sanctioned?: SanctionsCheck; facilitator?: FacilitatorPanelOptions; directory?: SellerDirectory; refundBuffer?: (account: string, agreedFee?: bigint) => Promise<RefundOutcome>; now?: () => number; buffer?: (account: string) => Promise<bigint>; extra?: (account: string, balance: bigint) => bigint; withdrawExtra?: (account: string, wallet: Address) => Promise<ExtraOutcome>; ownedGrantIds?: (owner: `0x${string}`) => Promise<number[]>; deleteAccount?: (account: string) => Promise<void>; invites?: Invites; admins?: () => string[]; stats?: boolean; market?: (q: string) => Promise<MarketResponse>; logos?: Logos } = {}) {
  const db = openMcpDatabase(":memory:");
  const accounts = new AccountService(db.accounts, new AesGcmVault("55".repeat(32)));
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1", policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 3600, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => 0n, availableToTopUp: async () => 0n,
  };
  const registry = new TenantRegistry({ env, db, accounts, indexer: new GrantIndexer({ reader: { count: async () => 0n, grants: async () => [] }, store: db.grants }) });
  const region = opts.region?.((account) => db.storesFor(account).kv);
  const oauth = new OAuthServer({ store: db.auth, issuer: ISS, resource: `${ISS}/mcp` });
  const sessions = new Sessions({ store: db.auth });
  const siwe = new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => verifyMessage({ address, message, signature }), publicUrl: ISS, chainId: 84532 });
  const mails: string[] = [];
  const changed: string[] = [];
  const newDevices: string[] = [];
  const logs: string[] = [];
  const walletMails: string[] = [];
  const mailer: Mailer = { send: async (m) => void mails.push(m.text) };
  const bearer = bearerResolver({ oauth, tenant: (id) => registry.get(id), accountExists: (id) => !!accounts.get(id) });
  const app = createMcpApp(sessionOrBearer({ bearer, sessions, tenant: (id) => registry.get(id), origins: [ISS] }), {
    chainId: 84532,
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: decisionTypes, primaryType: "Decision", message, signature }),
    verifyPayment: (address, message, signature) => verifyTypedData({ address, domain, types: paymentDecisionTypes, primaryType: "PaymentDecision", message, signature }),
    verifySettings: (address, message, signature) => verifyTypedData({ address, domain, types: settingsTypes, primaryType: "McpSettings", message, signature }),
  }, [ISS], [], { mcpResolver: bearer });
  mountAuth(app, {
    oauth, store: db.auth, accounts, sessions, email: new EmailLogin({ store: db.auth, mailer }), siwe,
    newDevice: (to, method) => void newDevices.push(`${to} ${method}`),
    walletChanged: (to, change, wallet) => void walletMails.push(`${to} ${change} ${wallet}`),
    log: (l) => void logs.push(l),
    ...(opts.admins ? { admins: opts.admins } : {}),
    ...(opts.invites ? { invites: opts.invites } : {}),
    ...(region ? { region, clientIp: () => opts.ip!() } : {}),
    ...(opts.sanctioned ? { sanctioned: opts.sanctioned } : {}),
    verifyConnect: (address, message, signature) => verifyTypedData({ address, domain, types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: 84532, secureCookies: false,
  });
  mountPanel(app, {
    ...(opts.now ? { now: opts.now } : {}),
    log: (l) => void logs.push(l),
    sessions, accounts, oauth, siwe, chainId: 84532, origins: [ISS], globalKv: db.storesFor("_global").kv, grants: async () => [],
    facilitator: opts.facilitator,
    ...(region ? { region: { gate: region, clientIp: () => opts.ip!() } } : {}),
    ...(opts.sanctioned ? { sanctioned: opts.sanctioned } : {}),
    ...(opts.directory ? { directory: opts.directory } : {}),
    ...(opts.refundBuffer ? { refundBuffer: opts.refundBuffer } : {}),
    ...(opts.buffer ? { buffer: opts.buffer } : {}),
    ...(opts.extra ? { extra: opts.extra } : {}),
    ...(opts.withdrawExtra ? { withdrawExtra: opts.withdrawExtra } : {}),
    ...(opts.ownedGrantIds ? { ownedGrantIds: opts.ownedGrantIds } : {}),
    ...(opts.deleteAccount ? { deleteAccount: opts.deleteAccount } : {}),
    ...(opts.invites ? { invites: opts.invites } : {}),
    ...(opts.admins ? { admins: opts.admins } : {}),
    ...(opts.stats ? { stats: (since: number, exclude: string[]) => db.signupStats(since, exclude) } : {}),
    ...(opts.market ? { market: opts.market } : {}),
    ...(opts.logos ? { logos: opts.logos } : {}),
    emailLogin: new EmailLogin({ store: db.auth, mailer, minGapSeconds: 0 }),
    emailChanged: (previous, next) => void changed.push(`${previous} → ${next}`),
    walletChanged: (to, change, wallet) => void walletMails.push(`${to} ${change} ${wallet}`),
    verifyWallet: (address, action, message, signature) => verifyTypedData({ address, domain, types: walletTypes, primaryType: action, message: message as never, signature }),
  });

  let cookie = "";
  let device = ""; // the browser's device cookie (kept across sign-outs, like a real browser)
  let invite = ""; // the invite link's cookie
  let codeId = ""; // the browser id email codes are bound to
  let csrf = "";
  const req = async (path: string, json?: unknown, headers: Record<string, string> = {}) => {
    const jar = [cookie, device, invite, codeId].filter(Boolean).join("; ");
    const r = await app.request(path, {
      method: json === undefined ? "GET" : "POST",
      headers: { origin: ISS, ...(jar ? { cookie: jar } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...headers },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    for (const set of r.headers.getSetCookie()) {
      if (set.startsWith(`${SESSION_COOKIE}=`)) cookie = set.split(";")[0];
      if (set.startsWith(`${DEVICE_COOKIE}=`)) device = set.split(";")[0];
      if (set.startsWith(`${CODE_COOKIE}=`)) codeId = set.split(";")[0];
      if (set.startsWith(`${INVITE_COOKIE}=`)) invite = /Max-Age=0/i.test(set) ? "" : set.split(";")[0];
    }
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
  return { db, accounts, sessions, app, req, me, siweSign, emailLogin, sign, logout: () => ((cookie = ""), (csrf = "")), oauth, mails, changed, walletMails, logs, newDevices, newBrowser: () => ((device = ""), (cookie = ""), (codeId = ""), (csrf = "")) };
}

test("panel: 401 without a session; email sign-in; first wallet; a second wallet with a linked wallet's approval; order and removal signed", async () => {
  const s = server();
  assert.equal((await s.me()).status, 401);
  assert.deepEqual(await (await s.app.request("/api/config")).json(), { google: false, plans: false, network: "base-sepolia" });
  await s.emailLogin("ayse@example.com");
  let me = await s.me();
  assert.equal(me.status, 200);
  assert.deepEqual(me.wallets, []);

  const w1 = privateKeyToAccount(generatePrivateKey());
  const w2 = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w1))).status, 200); // first wallet: no approval
  // A second wallet can't be added without approval or with a stranger's approval. The same proof of w2 is reused across the
  // failed attempts: a rejected approval doesn't consume the SIWE nonce (the user retries the approval, not the proof).
  const proof = await s.siweSign(w2);
  assert.equal((await s.req("/api/wallets", proof)).status, 400);
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const strangerApproval = { signer: stranger.address, deadline: dl, signature: await s.sign(stranger, "LinkWallet", { account: me.account, wallet: w2.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...proof, approval: strangerApproval })).status, 400);
  // w1's signature but a different wallet in the message (an approval given to add another wallet) → rejected.
  const wrongTarget = { signer: w1.address, deadline: dl, signature: await s.sign(w1, "LinkWallet", { account: me.account, wallet: stranger.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...proof, approval: wrongTarget })).status, 400);
  const ok = { signer: w1.address, deadline: dl, signature: await s.sign(w1, "LinkWallet", { account: me.account, wallet: w2.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...proof, approval: ok })).status, 200);
  me = await s.me();
  assert.deepEqual(me.wallets, [w1.address, w2.address]);

  // Order: signed; the same signature can't be reused (no reverting to an old order).
  const order = [w2.address, w1.address];
  const orderMsg = { account: me.account, order: order.map((a) => a.toLowerCase()).join(","), deadline: BigInt(dl) };
  const orderBody = { order, deadline: dl, signer: w2.address, signature: await s.sign(w2, "WalletOrder", orderMsg) };
  assert.equal((await s.req("/api/wallets/order", orderBody)).status, 200);
  assert.deepEqual((await s.me()).wallets, order);
  assert.equal((await s.req("/api/wallets/order", orderBody)).status, 400);

  // A modifying request without the CSRF token / from another origin is rejected.
  const rmMsg = { account: me.account, wallet: w2.address, deadline: BigInt(dl) };
  const rmBody = { wallet: w2.address, deadline: dl, signer: w1.address, signature: await s.sign(w1, "UnlinkWallet", rmMsg) };
  assert.equal((await s.req("/api/wallets/remove", rmBody, { "x-csrf-token": "wrong" })).status, 403);
  assert.equal((await s.req("/api/wallets/remove", rmBody, { origin: "https://evil.example" })).status, 403);
  // No removal without a signature (an email session alone isn't enough).
  assert.equal((await s.req("/api/wallets/remove", { wallet: w2.address, deadline: dl })).status, 400);
  assert.equal((await s.req("/api/wallets/remove", rmBody)).status, 200);
  assert.deepEqual((await s.me()).wallets, [w1.address]);
  // The same signed message is accepted once (a captured signature can't remove the wallet again after it's re-linked)
  const again = await s.req("/api/wallets/remove", rmBody);
  assert.equal(((await again.json()) as { code: string }).code, "signature_used");
});

test("panel email: a code to the new address + a linked wallet's SetEmail signature; another account's address refused; the old address is told", async () => {
  const s = server();
  await s.emailLogin("other@example.com"); // another account owns this address
  s.logout();
  await s.emailLogin("ayse@example.com");
  let me = await s.me();
  const w1 = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w1))).status, 200);

  assert.equal((await s.req("/api/email/start", { email: "Other@Example.com" })).status, 409); // email_taken
  assert.equal((await s.req("/api/email/start", { email: "ayse@example.com" })).status, 400); // email_same
  assert.equal((await s.req("/api/email/start", { email: "new@example.com" }, { "x-csrf-token": "wrong" })).status, 403);
  assert.equal((await s.req("/api/email/start", { email: "new@example.com", lang: "tr" })).status, 200);
  assert.match(s.mails.at(-1)!, /E-postanı onayla/); // the confirmation text, not the sign-in one
  const code = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  // A confirmation code doesn't sign in (nor open an account) with that address
  assert.notEqual((await s.app.request("/login/email/verify", { method: "POST", headers: { origin: ISS, "content-type": "application/json" }, body: JSON.stringify({ email: "new@example.com", code }) })).status, 200);

  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const msg = { account: me.account, email: "new@example.com", deadline: BigInt(dl) };
  // No signature / a stranger's signature: refused, and the code isn't used up
  assert.equal((await s.req("/api/email", { email: "new@example.com", code })).status, 400);
  const bad = { email: "new@example.com", code, deadline: dl, signer: stranger.address, signature: await s.sign(stranger, "SetEmail", msg) };
  assert.equal((await s.req("/api/email", bad)).status, 400);
  // A wrong code with a good signature
  const good = { email: "new@example.com", deadline: dl, signer: w1.address, signature: await s.sign(w1, "SetEmail", msg) };
  assert.equal((await s.req("/api/email", { ...good, code: code === "000000" ? "111111" : "000000" })).status, 400);
  // Another browser signed in, and a Google link: both are cut when the address changes
  const otherBrowser = s.sessions.create(me.account!);
  s.accounts.setGoogleSub(me.account!, "google-sub-1");
  const ok = await s.req("/api/email", { ...good, code });
  assert.equal(ok.status, 200);
  assert.equal(s.sessions.get(otherBrowser.token), undefined);
  assert.equal(s.accounts.findByGoogleSub("google-sub-1"), undefined);
  me = await s.me();
  assert.equal(me.status, 200); // this browser stays signed in
  assert.equal((await (await s.req("/api/me")).json() as { email: string }).email, "new@example.com");
  assert.deepEqual(s.changed, ["ayse@example.com → new@example.com"]);
  // The code worked once
  assert.equal((await s.req("/api/email", { ...good, code })).status, 400);
});

test("panel email: probing which addresses are taken uses up the hourly code quota", async () => {
  const s = server();
  await s.emailLogin("other@example.com");
  s.logout();
  await s.emailLogin("ayse@example.com");
  await s.me(); // picks up the CSRF token
  for (let i = 0; i < 10; i++) assert.equal((await s.req("/api/email/start", { email: "other@example.com" })).status, 409);
  assert.equal((await s.req("/api/email/start", { email: "other@example.com" })).status, 429); // no more answers this hour
  assert.equal((await s.req("/api/email/start", { email: "new@example.com" })).status, 429);
});

test("panel email: a wallet-only account adds its first email (code + signature, nobody to notify); an account without wallets changes it with the code alone", async () => {
  const s = server();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200); // wallet sign-in: an account without email
  const me = await s.me();
  assert.equal(me.status, 200);
  assert.equal((await s.req("/api/email/start", { email: "wallet@example.com" })).status, 200);
  const code = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  // The wallet account still signs (it has a linked wallet)
  assert.equal((await s.req("/api/email", { email: "wallet@example.com", code })).status, 400);
  const sig = await s.sign(w, "SetEmail", { account: me.account, email: "wallet@example.com", deadline: BigInt(dl) });
  assert.equal((await s.req("/api/email", { email: "wallet@example.com", code, deadline: dl, signer: w.address, signature: sig })).status, 200);
  assert.deepEqual(s.changed, []); // nothing to tell: there was no previous address

  s.logout();
  await s.emailLogin("solo@example.com"); // email-only account: no wallet to sign with
  await s.me();
  assert.equal((await s.req("/api/email/start", { email: "solo2@example.com" })).status, 200);
  const code2 = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  assert.equal((await s.req("/api/email", { email: "solo2@example.com", code: code2 })).status, 200);
  assert.deepEqual(s.changed, ["solo@example.com → solo2@example.com"]);
});

test("new-device notice: a wallet sign-in from a browser the account hadn't used, once; not for new accounts, email-code sign-ins or accounts without email", async () => {
  const s = server();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200); // new account: no notice
  s.logout();
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200); // no email on the account yet: nobody to tell
  assert.deepEqual(s.newDevices, []);
  const me = await s.me();
  s.accounts.setEmail(me.account!, "w@example.com");

  s.newBrowser();
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  assert.deepEqual(s.newDevices, ["w@example.com wallet"]);
  s.logout(); // same browser again: known
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  assert.deepEqual(s.newDevices, ["w@example.com wallet"]);

  s.newBrowser(); // email code from a new browser: the code itself went to that address
  await s.emailLogin("w@example.com");
  assert.equal((await s.me()).account, me.account);
  assert.deepEqual(s.newDevices, ["w@example.com wallet"]);
  s.logout(); // ... and that browser is now known for the wallet too
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  assert.deepEqual(s.newDevices, ["w@example.com wallet"]);

  // "Sign out everywhere" forgets known browsers: the next sign-in, even from this browser, sends a notice again
  await s.me();
  assert.equal((await s.req("/api/sessions/revoke-all", {})).status, 200);
  s.logout();
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  assert.deepEqual(s.newDevices, ["w@example.com wallet", "w@example.com wallet"]);
});

test("panel buffer refund: session + CSRF; refunds the signed-in account; a raised fee, open task and nothing-to-refund come back coded", async () => {
  const outcomes: RefundOutcome[] = [
    { status: "refunded", amount: 990_000n, fee: 10_000n, tx: "0xabc" },
    { status: "fee", fee: 12_500n },
    { status: "refunded", amount: 987_500n, fee: 12_500n, tx: "0xdef" },
    { status: "fee_over", fee: 20_000n },
    { status: "task_open", tasks: "#3" },
    { status: "nothing", reason: "the spending wallet is empty" },
  ];
  const asked: string[] = [];
  const agreed: (bigint | undefined)[] = [];
  let later = 0;
  const s = server({ now: () => Math.floor(Date.now() / 1000) + later, refundBuffer: async (account, fee) => (asked.push(account), agreed.push(fee), outcomes.shift()!) });
  assert.equal((await s.req("/api/buffer/refund", {})).status, 401); // no session
  await s.emailLogin("ayse@example.com");
  const me = await s.me();
  assert.equal((await s.req("/api/buffer/refund", {}, { "x-csrf-token": "wrong" })).status, 403);
  assert.deepEqual(asked, []);
  const ok = await s.req("/api/buffer/refund", {});
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { amount: "990000", fee: "10000", tx: "0xabc" });
  assert.deepEqual(asked, [me.account]);
  // What it costs right now comes back as a coded answer; the second press sends that figure along
  const coded = async (r: Response) => { const { code, params } = (await r.json()) as { code: string; params?: unknown }; return [r.status, code, params]; };
  assert.deepEqual(await coded(await s.req("/api/buffer/refund", {})), [409, "refund_fee", { fee: "0.0125" }]);
  assert.equal((await s.req("/api/buffer/refund", { fee: "12500" })).status, 200);
  assert.deepEqual(await coded(await s.req("/api/buffer/refund", {})), [409, "refund_fee_over", { fee: "0.02" }]);
  assert.deepEqual(agreed, [undefined, undefined, 12_500n, undefined]);
  later += 61; // five tries a minute
  for (const fee of [12500, "-1", "1.5"]) assert.equal((await s.req("/api/buffer/refund", { fee })).status, 400);
  assert.equal(agreed.length, 4);
  later += 61;
  assert.equal(((await (await s.req("/api/buffer/refund", {})).json()) as { code: string }).code, "refund_task_open");
  assert.equal(((await (await s.req("/api/buffer/refund", {})).json()) as { code: string }).code, "refund_nothing");
});

test("panel owned grants: ids from the server index, only for a wallet linked to the account", async () => {
  const asked: string[] = [];
  const s = server({ ownedGrantIds: async (owner) => (asked.push(owner), [3, 7]) });
  const w = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.app.request(`/api/grants/owned?owner=${w.address}`)).status, 401);
  await s.emailLogin("ayse@example.com");
  await s.me();
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  const r = await s.req(`/api/grants/owned?owner=${w.address.toLowerCase()}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ids: ["3", "7"] });
  assert.deepEqual(asked, [w.address]);
  assert.equal((await s.req(`/api/grants/owned?owner=${other.address}`)).status, 400); // not linked
  assert.equal((await s.req("/api/grants/owned?owner=nope")).status, 400);
});

test("panel extra balance: /api/me shows it from the buffer's own balance read; \"0\" when there's none or it can't be computed", async () => {
  const reads: string[] = [];
  let fail = false;
  const s = server({
    buffer: async (account) => (reads.push(account), 250_000n),
    extra: (_account, balance) => {
      if (fail) throw new Error("tenant couldn't load");
      return balance - 200_000n;
    },
  });
  await s.emailLogin("ayse@example.com");
  const me = (await (await s.req("/api/me")).json()) as { account: string; buffer: string; extra: string; types: Record<string, unknown> };
  assert.deepEqual([me.buffer, me.extra], ["250000", "50000"]);
  assert.deepEqual(reads, [me.account]); // one balance read for both figures
  assert.deepEqual(me.types.WithdrawExtra, [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }]);
  fail = true;
  const again = (await (await s.req("/api/me")).json()) as { buffer: string; extra: string };
  assert.deepEqual([again.buffer, again.extra], ["250000", "0"]);
  const plain = server();
  await plain.emailLogin("ayse@example.com");
  assert.equal(((await (await plain.req("/api/me")).json()) as { extra: string }).extra, "0");
});

test("panel extra balance withdrawal: the receiving wallet signs, must be linked, and a signature works once; outcomes come back coded", async () => {
  const outcomes: ExtraOutcome[] = [
    { status: "withdrawn", amount: 49_000n, fee: 1_000n, tx: "0xabc" },
    { status: "withdrawn", amount: 0n, fee: 50_000n, tx: "0xfee" },
    { status: "no_grant" },
    { status: "nothing" },
  ];
  const asked: string[] = [];
  const s = server({ withdrawExtra: async (account, wallet) => (asked.push(`${account} ${wallet}`), outcomes.shift()!) });
  assert.equal((await s.req("/api/buffer/withdraw-extra", {})).status, 401); // no session
  await s.emailLogin("ayse@example.com");
  let me = await s.me();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 600);
  const signed = async (signer: PrivateKeyAccount, wallet: Address, deadline = dl) => ({ wallet, deadline, signature: await s.sign(signer, "WithdrawExtra", { account: me.account, wallet, deadline: BigInt(deadline) }) });
  const code = async (r: Response) => ((await r.json()) as { code: string }).code;

  assert.equal((await s.req("/api/buffer/withdraw-extra", await signed(w, w.address), { "x-csrf-token": "wrong" })).status, 403);
  assert.deepEqual(asked, []);

  const body = await signed(w, w.address);
  const ok = await s.req("/api/buffer/withdraw-extra", body);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { amount: "49000", fee: "1000", tx: "0xabc" });
  assert.deepEqual(asked, [`${me.account} ${w.address}`]);
  const reuse = await s.req("/api/buffer/withdraw-extra", body);
  assert.equal(await code(reuse), "signature_used");
  assert.equal(asked.length, 1);

  const next = (n: number) => signed(w, w.address, String(Number(dl) + n));
  assert.deepEqual(await (await s.req("/api/buffer/withdraw-extra", await next(1))).json(), { amount: "0", fee: "50000", tx: "0xfee" }); // the fee took it all
  const none = await s.req("/api/buffer/withdraw-extra", await next(2));
  assert.equal(none.status, 409);
  assert.equal(await code(none), "extra_wallet_no_grant");
  const nothing = await s.req("/api/buffer/withdraw-extra", await next(3));
  assert.equal(nothing.status, 409);
  assert.equal(await code(nothing), "extra_nothing");
  assert.equal((await s.req("/api/buffer/withdraw-extra", await next(4))).status, 429); // 5 tries a minute, shared with the buffer refund
});

test("panel extra balance withdrawal: a running task, unsettled payments and the cooldown use the refund's codes; 404 when not configured", async () => {
  const outcomes: ExtraOutcome[] = [{ status: "task_open", tasks: "#3" }, { status: "pending", count: 2 }, { status: "cooldown", nextAt: 1_900_000_000, hours: 24 }];
  const s = server({ withdrawExtra: async () => outcomes.shift()! });
  await s.emailLogin("ayse@example.com");
  let me = await s.me();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  me = await s.me();
  const dl = Math.floor(Date.now() / 1000) + 600;
  const call = async (n: number) => {
    const deadline = String(dl + n);
    const r = await s.req("/api/buffer/withdraw-extra", { wallet: w.address, deadline, signature: await s.sign(w, "WithdrawExtra", { account: me.account, wallet: w.address, deadline: BigInt(deadline) }) });
    return { status: r.status, ...((await r.json()) as { code: string; params?: Record<string, unknown> }) };
  };
  const open = await call(0);
  assert.deepEqual([open.status, open.code], [409, "refund_task_open"]);
  assert.deepEqual([(await call(1)).code, outcomes.length], ["refund_pending", 1]);
  const cool = await call(2);
  assert.deepEqual([cool.status, cool.code, cool.params], [429, "refund_cooldown", { hours: 24, next: "2030-03-17T17:46:40Z" }]);

  // A wallet that isn't linked can't receive it, whoever signs; a linked wallet's own signature is the only one accepted
  const stranger = privateKeyToAccount(generatePrivateKey());
  const by = async (signer: PrivateKeyAccount, wallet: Address, deadline: string) => {
    const r = await s.req("/api/buffer/withdraw-extra", { wallet, deadline, signature: await s.sign(signer, "WithdrawExtra", { account: me.account, wallet, deadline: BigInt(deadline) }) });
    return ((await r.json()) as { code: string }).code;
  };
  assert.equal(await by(stranger, stranger.address, String(dl + 9)), "signer_not_linked");
  assert.equal(await by(stranger, w.address, String(dl + 9)), "signature_unverified");
  assert.equal(outcomes.length, 0);

  const plain = server({ withdrawExtra: async () => ({ status: "nothing" }) });
  await plain.emailLogin("ayse@example.com");
  const pm = await plain.me();
  const pw = privateKeyToAccount(generatePrivateKey());
  assert.equal((await plain.req("/api/wallets", await plain.siweSign(pw))).status, 200);
  await plain.me();
  const far = String(dl + 7200);
  const late = await plain.req("/api/buffer/withdraw-extra", { wallet: pw.address, deadline: far, signature: await plain.sign(pw, "WithdrawExtra", { account: pm.account, wallet: pw.address, deadline: BigInt(far) }) });
  assert.equal(((await late.json()) as { code: string }).code, "deadline_invalid"); // at most an hour ahead

  const off = server();
  await off.emailLogin("ayse@example.com");
  await off.me();
  assert.equal((await off.req("/api/buffer/withdraw-extra", {})).status, 404);
});

test("panel buffer refund: 404 when the server has no refund configured", async () => {
  const s = server();
  await s.emailLogin("ayse@example.com");
  await s.me();
  assert.equal((await s.req("/api/buffer/refund", {})).status, 404);
});

test("panel wallet removal: the account's other browsers and the AI tools that wallet connected end, the rest stays; the email is told", async () => {
  const s = server();
  const kept = privateKeyToAccount(generatePrivateKey());
  const removed = privateKeyToAccount(generatePrivateKey());
  await s.emailLogin("w@example.com");
  const { account } = await s.me();
  assert.equal((await s.req("/account/wallets", await s.siweSign(kept))).status, 200); // the first wallet, from the connect page
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const approval = { signer: kept.address, deadline: dl, signature: await s.sign(kept, "LinkWallet", { account, wallet: removed.address, deadline: BigInt(dl) }) };
  assert.equal((await s.req("/api/wallets", { ...(await s.siweSign(removed)), approval })).status, 200);
  assert.deepEqual(s.walletMails, [`w@example.com added ${kept.address}`, `w@example.com added ${removed.address}`]);

  const verifier = "v".repeat(43);
  const reg = s.oauth.register({ client_name: "Claude", redirect_uris: ["https://claude.ai/cb"] });
  const code = async (by?: string) => {
    const r = await s.oauth.startAuthorization(new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${ISS}/mcp` }));
    return new URL(s.oauth.approve(r.id, account!, by)).searchParams.get("code")!;
  };
  const exchange = (c: string) => s.oauth.token(new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code: c, redirect_uri: "https://claude.ai/cb", code_verifier: verifier }));
  const refresh = (t: { refresh_token: string }) => s.oauth.token(new URLSearchParams({ grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t.refresh_token }));
  const byKept = await exchange(await code(kept.address));
  const byRemoved = await exchange(await code(removed.address));
  const unknown = await exchange(await code()); // a connection from before the approving wallet was kept
  const pending = await code(removed.address);
  const elsewhere = s.sessions.create(account!).token;

  const sig = await s.sign(kept, "UnlinkWallet", { account, wallet: removed.address, deadline: BigInt(dl) });
  assert.equal((await s.req("/api/wallets/remove", { wallet: removed.address, deadline: dl, signer: kept.address, signature: sig })).status, 200);
  assert.equal(s.sessions.get(elsewhere), undefined);
  assert.equal((await s.me()).status, 200); // this browser stays signed in
  for (const t of [byRemoved, unknown]) {
    assert.equal(s.oauth.verifyAccess(t.access_token), undefined);
    await assert.rejects(refresh(t), /revoked/);
  }
  await assert.rejects(exchange(pending), /code/);
  assert.ok(s.oauth.verifyAccess(byKept.access_token));
  assert.ok(s.oauth.verifyAccess((await refresh(byKept)).access_token));
  assert.equal(s.walletMails[2], `w@example.com removed ${removed.address}`);
  assert.equal(s.walletMails.length, 3);
});

test("panel: approval/settings/history endpoints work with a session, CSRF required on POST; connected apps are listed and disconnected; the return path is /app only", async () => {
  const s = server();
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200); // wallet sign-in → account + linked wallet
  const me = await s.me();
  assert.deepEqual(me.wallets, [w.address]);

  const appr = (await (await s.req("/approvals")).json()) as { signers: Address[] };
  assert.deepEqual(appr.signers, [w.address]);
  assert.equal((await s.req("/history")).status, 200);

  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const msg = { target: u("0.50"), refillBelow: u("0.05"), shareApprovalPct: 0n, sellerMode: 0n, suspendedAction: 1n, approvalPct: 25n, gateway: 0n, askNewSeller: 1n, capNewSellers: 1n, deadline: BigInt(dl) };
  const sig = await w.signTypedData({ domain, types: settingsTypes, primaryType: "McpSettings", message: msg });
  const body = { target: msg.target.toString(), refillBelow: msg.refillBelow.toString(), shareApprovalPct: "0", sellerMode: "0", suspendedAction: "1", approvalPct: "25", gateway: "0", askNewSeller: "1", capNewSellers: "1", deadline: dl, signature: sig };
  assert.equal((await s.req("/settings", body, { "x-csrf-token": "wrong" })).status, 401);
  assert.equal((await s.req("/settings", body)).status, 200);

  // Another account's session doesn't see this account's settings.
  s.logout();
  assert.equal((await s.req("/settings")).status, 401); // neither a session nor a token
  await s.emailLogin("other@example.com");
  await s.me();
  const other = (await (await s.req("/settings")).json()) as { settings: { target: string } };
  assert.equal(other.settings.target, u("0.20").toString());

  // Connected apps: create an OAuth connection, see it in the list, disconnect it.
  const account = s.accounts.findByEmail("other@example.com")!.id;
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

// ── Facilitator section ─────────────────────────────────────────────────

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

test("panel/facilitator: 404 when off; a key is created with a signature and returned once, payTo fills with linked wallets; a stranger's signature and requests without CSRF are rejected", async () => {
  assert.equal((await server({ facilitator: facilitatorSetup().opts }).req("/api/facilitator")).status, 401); // no session
  const off = server();
  await off.emailLogin("x@example.com");
  await off.me();
  assert.equal((await off.req("/api/facilitator")).status, 404);
  assert.equal(((await off.me()) as { feeCollector?: string }).feeCollector, undefined); // fee grants then stay in the agent page's list

  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("seller@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  const me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 300);

  const st0 = (await (await s.req("/api/facilitator")).json()) as { url: string; collector: string; keys: unknown[]; payTo: string[]; cap: string };
  assert.equal(st0.url, "https://facilitator.example");
  assert.equal(st0.collector, f.collector);
  assert.equal((me as { feeCollector?: string }).feeCollector, f.collector); // the agent page leaves grants to it out
  assert.deepEqual(st0.keys, []);
  assert.equal(st0.cap, "60000"); // new account: grows with what is collected from it

  // A stranger wallet's signature fails
  const stranger = privateKeyToAccount(generatePrivateKey());
  const bad = await s.req("/api/facilitator/keys", { name: "production", deadline: dl, signer: stranger.address, signature: await s.sign(stranger, "CreateApiKey", { account: me.account, name: "production", deadline: BigInt(dl) }) });
  assert.equal(bad.status, 400);
  // Fails if the name in the message differs
  const wrong = await s.req("/api/facilitator/keys", { name: "production", deadline: dl, signer: w.address, signature: await s.sign(w, "CreateApiKey", { account: me.account, name: "other", deadline: BigInt(dl) }) });
  assert.equal(wrong.status, 400);

  const sig = await s.sign(w, "CreateApiKey", { account: me.account, name: "production", deadline: BigInt(dl) });
  assert.equal((await s.req("/api/facilitator/keys", { name: "production", deadline: dl, signer: w.address, signature: sig }, { "x-csrf-token": "bad" })).status, 403);
  const ok = await s.req("/api/facilitator/keys", { name: "production", deadline: dl, signer: w.address, signature: sig });
  assert.equal(ok.status, 200);
  const { key, secret } = (await ok.json()) as { key: { id: string }; secret: string };
  assert.equal(f.store.findActiveKey(secret)?.account, me.account);
  const st1 = (await (await s.req("/api/facilitator")).json()) as { keys: { id: string; prefix: string }[]; payTo: string[] };
  assert.equal(st1.keys.length, 1);
  assert.equal(JSON.stringify(st1).includes(secret), false); // the key doesn't show in the list
  assert.deepEqual(st1.payTo, [w.address]); // with the first key the linked wallet was added to the payTo list

  // add / remove payTo (signed), revoke the key (signed)
  const extra = privateKeyToAccount(generatePrivateKey()).address;
  const add = await s.req("/api/facilitator/pay-to", { address: extra, deadline: dl, signer: w.address, signature: await s.sign(w, "AddPayTo", { account: me.account, address: extra, deadline: BigInt(dl) }) });
  assert.deepEqual(((await add.json()) as { payTo: string[] }).payTo, [w.address, extra]);
  const rm = await s.req("/api/facilitator/pay-to/remove", { address: extra, deadline: dl, signer: w.address, signature: await s.sign(w, "RemovePayTo", { account: me.account, address: extra, deadline: BigInt(dl) }) });
  assert.deepEqual(((await rm.json()) as { payTo: string[] }).payTo, [w.address]);
  const rv = await s.req("/api/facilitator/keys/revoke", { keyId: key.id, deadline: dl, signer: w.address, signature: await s.sign(w, "RevokeApiKey", { account: me.account, keyId: key.id, deadline: BigInt(dl) }) });
  assert.equal(rv.status, 200);
  assert.equal(f.store.findActiveKey(secret), undefined);
});

test("panel/facilitator: a fee grant is linked only if it's valid, its owner is linked to the account and its agent is the collector; a grant belongs to one account", async () => {
  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("seller@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  await s.req("/api/wallets", await s.siweSign(w));
  const me = await s.me();
  const future = Math.floor(Date.now() / 1000) + 2 * 86_400; // a grant with less than a day left counts as 0 collectable
  f.grants.set(1n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: false, expiry: future });
  f.grants.set(2n, { owner: privateKeyToAccount(generatePrivateKey()).address, agent: f.collector, token: f.usdc, revoked: false, expiry: future }); // someone else's
  f.grants.set(3n, { owner: w.address, agent: privateKeyToAccount(generatePrivateKey()).address, token: f.usdc, revoked: false, expiry: future }); // another agent
  f.grants.set(4n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: true, expiry: future });

  const bind = (grantId: string) => s.req("/api/facilitator/fee-grants", { grantId });
  for (const [id, re] of [["2", /isn't a wallet linked to this account/], ["3", /wasn't given to the fee collector/], ["4", /revoked/], ["9", /isn't on-chain/]] as const) {
    const r = await bind(id);
    assert.equal(r.status, 400, `${id}: ${await r.clone().text()}`);
    assert.match(((await r.json()) as { error: string }).error, re);
  }
  assert.equal((await bind("1")).status, 200);
  assert.deepEqual(f.store.listFeeGrants(me.account!).map((g) => g.grantId), [1n]);
  const st = (await (await s.req("/api/facilitator")).json()) as { feeGrants: { grantId: string; collectable: string }[] };
  assert.deepEqual(st.feeGrants, [{ grantId: "1", owner: w.address, collectable: "1000000" }]);

  // The same grant can't be linked to another account
  f.store.addFeeGrant("other-account", 5n, w.address);
  f.grants.set(5n, { owner: w.address, agent: f.collector, token: f.usdc, revoked: false, expiry: future });
  assert.equal((await bind("5")).status, 409);
});

test("panel/facilitator webhooks: off on a server without a key; adding is signed, the secret shown once and encrypted; URL/event checks; a test is written to the outbox; removal signed", async () => {
  const f0 = facilitatorSetup();
  const s0 = server({ facilitator: f0.opts });
  await s0.emailLogin("a@example.com");
  await s0.me();
  assert.equal(((await (await s0.req("/api/facilitator")).json()) as { webhooks: unknown }).webhooks, null);
  assert.equal((await s0.req("/api/facilitator/webhooks", { url: "https://x.example/" })).status, 404);

  const f = facilitatorSetup();
  const cipher = webhookCipher("0x" + "44".repeat(32));
  const s = server({ facilitator: { ...f.opts, webhookCipher: cipher } });
  await s.emailLogin("seller@example.com");
  const w = privateKeyToAccount(generatePrivateKey());
  await s.me();
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  const me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const add = async (url: string, events: string, signUrl = url) =>
    s.req("/api/facilitator/webhooks", { url, events, deadline: dl, signer: w.address, signature: await s.sign(w, "AddWebhook", { account: me.account, url: signUrl, events, deadline: BigInt(dl) }) });

  assert.equal((await add("http://shop.example/hook", "fees.collected")).status, 400); // not https
  assert.equal((await add("https://10.0.0.5/hook", "fees.collected")).status, 400); // private address
  assert.equal((await add("https://shop.example/hook", "made-up")).status, 400); // no such event
  assert.equal((await add("https://shop.example/hook", "fees.collected", "https://attacker.example/")).status, 400); // the signed URL differs

  const ok = await add("https://shop.example/hook", "settlement.succeeded,fees.collected");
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

  // Test notification: with a session, into the outbox only for this URL
  const t = await s.req("/api/facilitator/webhooks/test", { webhookId: id });
  assert.equal(t.status, 200);
  const due = f.store.dueDeliveries();
  assert.deepEqual(due.map((d) => [d.endpointId, d.type]), [[id, "ping"]]);
  assert.equal((JSON.parse(due[0]!.body) as { network: string }).network, "eip155:84532"); // same format as real events
  assert.equal((await s.req("/api/facilitator/webhooks/test", { webhookId: "wh_0000000000000000" })).status, 404);

  // Removal: signed; a signature over another id fails
  const rmBad = await s.req("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl, signer: w.address, signature: await s.sign(w, "RemoveWebhook", { account: me.account, webhookId: "wh_1111111111111111", deadline: BigInt(dl) }) });
  assert.equal(rmBad.status, 400);
  const rm = await s.req("/api/facilitator/webhooks/remove", { webhookId: id, deadline: dl, signer: w.address, signature: await s.sign(w, "RemoveWebhook", { account: me.account, webhookId: id, deadline: BigInt(dl) }) });
  assert.equal(rm.status, 200);
  assert.equal(f.store.getWebhook(id), undefined);
  assert.equal(f.store.dueDeliveries().length, 0);
});

test("panel seller directory: session + CSRF; verification with the file + payTo signature; another account can't take the same domain; 404 when absent", async () => {
  const files = new Map<string, unknown>();
  const directory = new SellerDirectory({
    store: new MemoryDirectoryStore(),
    fetch: async (url) => (files.has(new URL(url).hostname) ? Response.json(files.get(new URL(url).hostname)) : new Response("", { status: 404 })),
    verify: (address, message, signature) => verifyTypedData({ address, domain, types: sellerTypes, primaryType: "VerifySeller", message, signature }),
  });
  assert.equal((await server().req("/api/sellers")).status, 404); // section off

  const s = server({ directory });
  assert.equal((await s.req("/api/sellers")).status, 401);
  await s.emailLogin("seller@example.com");
  const me = await s.me();
  const st = (await (await s.req("/api/sellers")).json()) as { domains: unknown[]; example: { account: string }; types: Record<string, unknown> };
  assert.deepEqual(st.domains, []);
  assert.equal(st.example.account, me.account);
  assert.ok(st.types.VerifySeller);

  const pay = privateKeyToAccount(generatePrivateKey());
  files.set("api.seller.example", { allotr: 1, account: me.account, payTo: [pay.address], serviceName: "Seller" });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await pay.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: "api.seller.example", account: me.account!, payTo: pay.address, deadline } });
  const body = { domain: "api.seller.example", proofs: [{ address: pay.address, deadline: deadline.toString(), signature }] };
  assert.equal((await s.req("/api/sellers", body, { "x-csrf-token": "wrong" })).status, 403);
  const ok = await s.req("/api/sellers", body);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(((await ok.json()) as { entry: { status: string } }).entry.status, "verified");
  assert.equal((await s.req("/api/sellers/recheck", { domain: "api.seller.example" })).status, 200);
  assert.equal((await s.req("/api/sellers/recheck", { domain: "api.seller.example" })).status, 429); // once a minute

  // Another account: same domain 409
  s.logout();
  await s.emailLogin("rakip@example.com");
  const me2 = await s.me();
  files.set("api.seller.example", { allotr: 1, account: me2.account, payTo: [pay.address] });
  const sig2 = await pay.signTypedData({ domain, types: sellerTypes, primaryType: "VerifySeller", message: { domain: "api.seller.example", account: me2.account!, payTo: pay.address, deadline } });
  const r2 = await s.req("/api/sellers", { domain: "api.seller.example", proofs: [{ address: pay.address, deadline: deadline.toString(), signature: sig2 }] });
  assert.equal(r2.status, 409);
  assert.equal((await s.req("/api/sellers/remove", { domain: "api.seller.example" })).status, 404); // can't remove someone else's
});

test("panel/facilitator: settlements list is filtered and paged, totals cover all matches, CSV has the same rows; others' rows never show", async () => {
  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("seller@example.com");
  const me = await s.me();
  const account = me.account!;
  const payTo = privateKeyToAccount(generatePrivateKey()).address;
  for (let i = 1; i <= 7; i++)
    f.store.insertCharge({ txHash: `0x${i.toString(16).padStart(64, "0")}`, account, keyId: "k", payer: payTo, payTo, amount: "250000" });
  f.store.insertCharge({ txHash: `0x${"ff".repeat(32)}`, account: "someone-else", keyId: "k", payer: payTo, payTo, amount: "1" });

  type Page = { charges: { txHash: string }[]; next?: string; summary?: { count: number; amount: string }; facets?: { payTo: string[] } };
  const p1 = (await (await s.req("/api/facilitator/charges?limit=5&facets=1")).json()) as Page;
  assert.equal(p1.charges.length, 5);
  assert.deepEqual(p1.summary && { count: p1.summary.count, amount: p1.summary.amount }, { count: 7, amount: "1750000" });
  assert.deepEqual(p1.facets?.payTo, [payTo]);
  const p2 = (await (await s.req(`/api/facilitator/charges?limit=5&before=${p1.next}`)).json()) as Page;
  assert.equal(p2.charges.length, 2);
  assert.equal(p2.next, undefined);
  assert.equal(p2.summary, undefined); // totals only with the first page
  assert.equal(new Set([...p1.charges, ...p2.charges].map((c) => c.txHash)).size, 7);

  assert.equal((await s.req("/api/facilitator/charges?status=bogus")).status, 400);
  assert.equal((await s.req("/api/facilitator/charges?payTo=nope")).status, 400);
  const week = ((await (await s.req("/api/facilitator")).json()) as { week: { count: number; amount: string } }).week;
  assert.deepEqual(week, { count: 7, amount: "1750000" });

  // Per slice of time and per API key, for the day, week and month views; the other account's row never counts
  const now = Math.floor(Date.now() / 900_000) * 900;
  const cut = await s.req(`/api/facilitator/charges/slices?at=${now - 86_400},${now - 3600},${now + 900}`);
  type Cut = { slices: { amount: string; count: number }[]; by: { key: string; name: string | null; amount: string; count: number }[] };
  assert.deepEqual((await cut.json()) as Cut, { slices: [{ amount: "0", count: 0 }, { amount: "1750000", count: 7 }], by: [{ key: "k", name: null, amount: "1750000", count: 7 }] });
  assert.equal((await s.req("/api/facilitator/charges/slices")).status, 400);
  assert.equal((await s.req("/api/facilitator/charges/slices?at=1,2")).status, 400);
  // The list covers the slices or a part of them, never more
  const at = `at=${now - 86_400},${now + 900}`;
  assert.equal((await s.req(`/api/facilitator/charges/slices?${at}&from=${now - 3600}&until=${now}`)).status, 200);
  for (const more of ["from=0", `until=${now + 901}`]) assert.equal((await s.req(`/api/facilitator/charges/slices?${at}&${more}`)).status, 400, more);
  assert.equal((await s.req(`/history/spending?${at}&from=${now - 3600}`)).status, 200);
  for (const more of ["from=0", "until=999999999999"]) assert.equal((await s.req(`/history/spending?${at}&${more}`)).status, 400, more);

  const csv = await s.req("/api/facilitator/charges.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
  const lines = (await csv.text()).trim().split("\n");
  assert.equal(lines.length, 8); // header + 7
  assert.match(lines[1]!, /,0\.25,,no$/); // amount in USDC, fee not computed yet, not collected
});

test("panel: sign out everywhere ends every session of the account (this one included), not other accounts'; CSRF required", async () => {
  const s = server();
  await s.emailLogin("a@example.com");
  const me = await s.me();
  const sessions = new Sessions({ store: s.db.auth });
  const other = sessions.create(me.account!); // the same account in another browser
  s.db.accounts.create({ id: "someone-else" });
  const stranger = sessions.create("someone-else");
  assert.equal((await s.req("/api/sessions/revoke-all", {}, { "x-csrf-token": "wrong" })).status, 403);
  const r = await s.req("/api/sessions/revoke-all", {});
  assert.deepEqual(await r.json(), { ok: true, count: 2 });
  assert.equal(sessions.get(other.token), undefined);
  assert.ok(sessions.get(stranger.token));
  assert.equal((await s.me()).status, 401);
});

test("panel: a browser session never reaches POST /mcp (Bearer only), even with the CSRF token; panel endpoints still take it", async () => {
  const s = server();
  await s.emailLogin("mcp@example.com");
  assert.equal((await s.me()).status, 200);
  const call = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const r = await s.req("/mcp", call, { accept: "application/json, text/event-stream" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer/);
  assert.equal((await s.req("/history")).status, 200);
});

test("a request body over 64 KB is refused with 413 on every route", async () => {
  const s = server();
  const big = JSON.stringify({ pad: "x".repeat(70 * 1024) });
  for (const path of ["/mcp", "/login/email/start", "/api/wallets"]) {
    const r = await s.app.request(path, { method: "POST", headers: { origin: ISS, "content-type": "application/json", "content-length": String(big.length) }, body: big });
    assert.equal(r.status, 413, path);
  }
});

test("purge: a client unused for 30 days without a live token is deleted; one with a live token or recent use stays", () => {
  const db = openMcpDatabase(":memory:");
  const now = 2_000_000_000, day = 86_400;
  db.accounts.create({ id: "acc" });
  const client = (id: string, kind: "dcr" | "cimd", createdAt: number, lastUsedAt: number | null = null) =>
    db.auth.saveClient({ id, kind, name: id, redirectUris: ["https://x.example/cb"], authMethod: "none", createdAt, refreshedAt: createdAt, lastUsedAt } as never);
  client("old", "dcr", now - 40 * day);
  client("used", "dcr", now - 40 * day, now - 5 * day);
  client("tokened", "dcr", now - 40 * day);
  client("cimd", "cimd", now - 40 * day);
  client("cimd-fresh", "cimd", now - 5 * day);
  db.auth.putToken({ hash: "h1", kind: "refresh", account: "acc", clientId: "tokened", scope: "mcp", resource: "r", family: "f", createdAt: now - 40 * day, expiresAt: now + day, revoked: false } as never);
  db.auth.purge(now);
  assert.equal(db.auth.client("old"), undefined);
  assert.ok(db.auth.client("used"));
  assert.ok(db.auth.client("tokened"));
  assert.equal(db.auth.client("cimd"), undefined); // a cached metadata document nobody asked about for 30 days goes too
  assert.ok(db.auth.client("cimd-fresh"));
});

test("panel delete account: a wallet account confirms with a linked wallet's signature; an email-only account with a code; refusals come back coded; the session ends", async () => {
  const deleted: string[] = [];
  let refuse: ApiError | undefined;
  const s = server({ deleteAccount: async (account) => {
    if (refuse) throw refuse;
    deleted.push(account);
    s.db.deleteAccount(account);
  } });
  const w = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  const me = await s.me();
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  // A wallet account: no code path, signature required
  assert.equal(((await (await s.req("/api/account/delete/start", {})).json()) as { code: string }).code, "delete_use_signature");
  assert.equal((await s.req("/api/account/delete", { deadline: dl })).status, 400);
  const stranger = privateKeyToAccount(generatePrivateKey());
  const bad = await s.sign(stranger, "DeleteAccount", { account: me.account, deadline: BigInt(dl) });
  assert.notEqual((await s.req("/api/account/delete", { deadline: dl, signer: stranger.address, signature: bad })).status, 200);
  const sig = await s.sign(w, "DeleteAccount", { account: me.account, deadline: BigInt(dl) });
  refuse = new ApiError("delete_has_buffer", { amount: "0.5" }, 409);
  const r1 = await s.req("/api/account/delete", { deadline: dl, signer: w.address, signature: sig });
  assert.equal(r1.status, 409);
  assert.equal(((await r1.json()) as { code: string }).code, "delete_has_buffer");
  refuse = undefined;
  assert.equal((await s.req("/api/account/delete", { deadline: dl, signer: w.address, signature: sig })).status, 200);
  assert.deepEqual(deleted, [me.account]);
  assert.equal((await s.me()).status, 401); // the session is gone with the account
  assert.equal(s.accounts.get(me.account!), undefined);

  // Email-only account: a code sent for deletion (a sign-in code doesn't work)
  await s.emailLogin("solo@example.com");
  const me2 = await s.me();
  const signInCode = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  assert.equal((await s.req("/api/account/delete/start", { lang: "tr" })).status, 200);
  assert.match(s.mails.at(-1)!, /hesabını/i);
  const code = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  if (signInCode !== code) assert.notEqual((await s.req("/api/account/delete", { code: signInCode })).status, 200);
  assert.equal((await s.req("/api/account/delete", { code })).status, 200);
  assert.deepEqual(deleted, [me.account, me2.account]);
});

test("terms: a new account records the version it accepted (a wallet's signed SIWE text says so); an older account accepts once in the panel", async () => {
  const s = server();
  const w = privateKeyToAccount(generatePrivateKey());
  const proof = await s.siweSign(w);
  assert.match(proof.message, /By signing you accept the Allotr Terms of Service/);
  assert.equal((await s.req("/login/siwe", proof)).status, 200);
  const me = (await (await s.req("/api/me")).json()) as { account: string; terms: { current: string; accepted: string | null } };
  assert.equal(me.terms.accepted, TERMS_VERSION);
  assert.equal(s.accounts.get(me.account)!.terms!.method, "wallet");

  // An account from before (no record): the panel asks; only the current version can be accepted
  s.logout();
  s.accounts.create({ email: "old@example.com" });
  await s.emailLogin("old@example.com");
  const old = await s.me();
  assert.equal(s.accounts.get(old.account!)!.terms, undefined);
  assert.equal(((await (await s.req("/api/me")).json()) as { terms: { accepted: null } }).terms.accepted, null);
  const stale = await s.req("/api/terms/accept", { version: "2000-01-01" });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { code: string }).code, "terms_outdated");
  assert.equal((await s.req("/api/terms/accept", { version: TERMS_VERSION }, { "x-csrf-token": "wrong" })).status, 403);
  assert.equal((await s.req("/api/terms/accept", { version: TERMS_VERSION })).status, 200);
  assert.deepEqual({ ...s.accounts.get(old.account!)!.terms, at: 0 }, { version: TERMS_VERSION, at: 0, method: "panel" });
});

test("terms: whoever accepted an earlier version is asked once more, and nothing waits for the answer", async () => {
  let refunds = 0;
  const s = server({ refundBuffer: async () => (refunds++, { status: "refunded", amount: 1_000_000n, fee: 0n, tx: "0x1" }) });
  await s.emailLogin("earlier@example.com");
  const { account } = await s.me();
  s.accounts.acceptTerms(account!, { version: "2026-12-26", at: 1, method: "email" });
  const terms = async () => ((await (await s.req("/api/me")).json()) as { terms: { current: string; accepted: string } }).terms;
  assert.deepEqual(await terms(), { current: TERMS_VERSION, accepted: "2026-12-26" });
  assert.equal((await s.req("/api/buffer/refund", {})).status, 200);
  assert.equal(refunds, 1);
  assert.equal((await s.req("/api/terms/accept", { version: "2026-12-26" })).status, 409);
  assert.equal((await s.req("/api/terms/accept", { version: TERMS_VERSION })).status, 200);
  assert.deepEqual(await terms(), { current: TERMS_VERSION, accepted: TERMS_VERSION });
});

test("terms: no new grant before the current version is accepted, none without an account", async () => {
  const s = server();
  const { id } = s.accounts.create({ email: "grants@example.com" });
  const code = () => { try { assertMayGrant(s.accounts.get(id)); return "ok"; } catch (e) { return `${(e as ApiError).status} ${(e as ApiError).code}`; } };
  assert.equal(code(), "403 terms_needed");
  s.accounts.acceptTerms(id, { version: "2026-12-26", at: 1, method: "email" });
  assert.equal(code(), "403 terms_needed");
  s.accounts.acceptTerms(id, { version: TERMS_VERSION, at: 2, method: "panel" });
  assert.equal(code(), "ok");
  assert.throws(() => assertMayGrant(undefined), (e: ApiError) => e.code === "sign_in_required" && e.status === 401);
});

test("admin sign-up numbers: admins only (404 to others), admins left out of the counts, no emails in the answer", async () => {
  let admin = "";
  const s = server({ stats: true, admins: () => [admin] });
  await s.emailLogin("user@example.com");
  assert.equal((await s.req("/api/admin/stats")).status, 404); // not an admin
  assert.equal(((await (await s.req("/api/me")).json()) as { admin: boolean }).admin, false);
  s.logout();
  await s.emailLogin("boss@example.com");
  admin = (await s.me()).account!;
  assert.equal(((await (await s.req("/api/me")).json()) as { admin: boolean }).admin, true);
  const r = await s.req("/api/admin/stats?days=7");
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.doesNotMatch(text, /@example\.com/);
  const st = JSON.parse(text) as { window: { accounts: number }; total: { accounts: number }; days: unknown[] };
  assert.equal(st.window.accounts, 1); // user@, not the admin
  assert.equal(st.total.accounts, 1);
  assert.equal(st.days.length, 1);
});

test("closed beta: a new account needs the invite link's cookie (nothing used up without it); admins open theirs without one", async () => {
  let admin = "";
  const holder: { inv?: Invites } = {};
  const s = server({ invites: new Proxy({} as Invites, { get: (_t, k) => Reflect.get(holder.inv!, k).bind?.(holder.inv) ?? Reflect.get(holder.inv!, k) }), admins: () => [admin] });
  holder.inv = new Invites({ kv: s.db.storesFor("_global").kv, required: true, adminEmails: () => ["boss@example.com"] });

  // The admin email opens its account without an invite; it creates an invite in the panel
  await s.emailLogin("boss@example.com");
  admin = (await s.me()).account!;
  const created = await s.req("/api/admin/invites", { note: "Ayşe" });
  assert.equal(created.status, 200);
  const { invite } = (await created.json()) as { invite: { code: string; link: string } };
  assert.equal(invite.link, `${ISS}/invite/${invite.code}`);

  // Someone without an invite: refused before the email code is used up
  s.logout();
  await s.req("/login/email/start", { email: "ayse@example.com" });
  const code = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  const refused = await s.req("/login/email/verify", { email: "ayse@example.com", code });
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { code: string }).code, "invite_required");
  assert.equal(s.accounts.findByEmail("ayse@example.com"), undefined);
  // A non-admin can't see the invite endpoints
  assert.equal((await s.req("/invite/WRONGCODE234")).status, 404);
  const link = await s.req(`/invite/${invite.code}`);
  assert.equal(link.status, 302);
  assert.equal((await s.req("/login/email/verify", { email: "ayse@example.com", code })).status, 200); // same code still works
  const ayse = await s.me();
  assert.equal((await s.req("/api/admin/invites")).status, 404);
  assert.equal(holder.inv.list().find((i) => i.code === invite.code)!.usedBy, ayse.account);

  // The used link doesn't open a second account (a wallet this time); an existing account signs in without one
  s.logout();
  assert.equal((await s.req(`/invite/${invite.code}`)).status, 404);
  const w = privateKeyToAccount(generatePrivateKey());
  const r = await s.req("/login/siwe", await s.siweSign(w));
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as { code: string }).code, "invite_required");
  // Existing accounts skip the check: it runs only when no account matches the email / wallet / Google id
  assert.equal(s.accounts.findByEmail("ayse@example.com")!.id, ayse.account);
});

test("email code over HTTP: the cookie set when asking binds the code; without it even the right code is refused and guesses don't count", async () => {
  const s = server();
  const start = await s.req("/login/email/start", { email: "vic@example.com" });
  const set = start.headers.getSetCookie().find((c) => c.startsWith(`${CODE_COOKIE}=`))!;
  assert.match(set, /HttpOnly/i);
  assert.match(set, /SameSite=Lax/i);
  const code = /(\d{6})/.exec(s.mails.at(-1)!)![1];
  // Someone else (no cookie, or their own): the plain invalid-code answer whatever they send, as often as they like
  const outside = (body: unknown, cookie?: string) =>
    s.app.request("/login/email/verify", { method: "POST", headers: { origin: ISS, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  for (let i = 0; i < 20; i++) {
    const r = await outside({ email: "vic@example.com", code: i ? "000000" : code }, i % 2 ? `${CODE_COOKIE}=${"x".repeat(43)}` : undefined);
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as { code: string }).code, "code_invalid");
  }
  assert.equal((await s.req("/login/email/verify", { email: "vic@example.com", code })).status, 200);
});

test("closed beta: without the right code nobody learns whether an address has an account; one invite opens one account even for wallet sign-ins racing", async () => {
  const holder: { inv?: Invites } = {};
  const b = server({ invites: new Proxy({} as Invites, { get: (_t, k) => Reflect.get(holder.inv!, k).bind?.(holder.inv) ?? Reflect.get(holder.inv!, k) }) });
  holder.inv = new Invites({ kv: b.db.storesFor("_global").kv, required: true, adminEmails: () => ["boss@example.com"] });
  await b.emailLogin("boss@example.com"); // an existing account
  const boss = (await b.me()).account!;
  b.logout();
  // A wrong code answers the same for a known and an unknown address (no invite in this browser)
  const answers: string[] = [];
  for (const email of ["boss@example.com", "nobody@example.com"]) {
    const r = await b.req("/login/email/verify", { email, code: "000000" });
    answers.push(`${r.status} ${((await r.json()) as { code: string }).code}`);
  }
  assert.deepEqual(answers, ["400 code_invalid", "400 code_invalid"]);

  // Three new wallets sign in at once with the same invite cookie: verifying a signature takes time, yet only one gets in
  const invite = holder.inv.create(boss, "one seat");
  assert.equal((await b.req(`/invite/${invite.code}`)).status, 302);
  const proofs = await Promise.all([0, 1, 2].map(() => b.siweSign(privateKeyToAccount(generatePrivateKey()))));
  const results = await Promise.all(proofs.map((p) => b.app.request("/login/siwe", {
    method: "POST", headers: { origin: ISS, "content-type": "application/json", cookie: `${INVITE_COOKIE}=${invite.code}` }, body: JSON.stringify(p),
  })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403, 403]);
  assert.ok(holder.inv.list().find((i) => i.code === invite.code)!.usedBy);
});

test("/authorize: a bad request shows our error page even when the redirect address is registered (never a redirect to it)", async () => {
  const s = server();
  const reg = (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://elsewhere.example/x"] }) })).json()) as { client_id: string };
  for (const over of [{ response_type: "bogus" }, { code_challenge_method: "plain" }, { scope: "admin" }, { resource: "https://other.example/mcp" }] as Record<string, string>[]) {
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://elsewhere.example/x", code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "st", ...over });
    const r = await s.app.request(`/authorize?${q}`);
    assert.equal(r.status, 400);
    assert.equal(r.headers.get("location"), null);
    assert.match(r.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  }
});

test("panel wallets: a new wallet's proof that fails doesn't use up the linked wallet's approval", async () => {
  const s = server();
  await s.emailLogin("ayse@example.com");
  const me = await s.me();
  const w1 = privateKeyToAccount(generatePrivateKey()), w2 = privateKeyToAccount(generatePrivateKey());
  assert.equal((await s.req("/api/wallets", await s.siweSign(w1))).status, 200);
  const dl = String(Math.floor(Date.now() / 1000) + 300);
  const approval = { signer: w1.address, deadline: dl, signature: await s.sign(w1, "LinkWallet", { account: me.account, wallet: w2.address, deadline: BigInt(dl) }) };
  const bad = await s.siweSign(w2);
  const failed = await s.req("/api/wallets", { message: bad.message, signature: await w1.signMessage({ message: bad.message }), approval }); // not w2's signature
  assert.equal(((await failed.json()) as { code: string }).code, "siwe_signature");
  assert.equal((await s.req("/api/wallets", { ...(await s.siweSign(w2)), approval })).status, 200); // the same approval, a fresh proof
  // …and once it linked a wallet it is used
  const again = await s.req("/api/wallets", { ...(await s.siweSign(w2)), approval });
  assert.equal(((await again.json()) as { code: string }).code, "signature_used");
});

test("the bare address opens the panel", async () => {
  const s = server();
  const r = await s.app.request("/");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/app/");
  assert.equal((await s.app.request("/nothing-here")).status, 404); // only the root is redirected
});

test("which panels an account uses: none at first; a seller key (also a revoked one) counts as sellers", async () => {
  const f = facilitatorSetup();
  const s = server({ facilitator: f.opts });
  await s.emailLogin("neutral@example.com");
  const uses = async () => ((await (await s.req("/api/me")).json()) as { uses: unknown }).uses;
  const { account } = await s.me();
  assert.deepEqual(await uses(), { agents: false, sellers: false });
  const key = f.opts.store.createKey(account!, "shop");
  assert.deepEqual(await uses(), { agents: false, sellers: true });
  assert.equal(f.opts.store.revokeKey(account!, key.key.id), true);
  assert.deepEqual(await uses(), { agents: false, sellers: true });
});

test("Safe signing page: only its exact files may be framed; anything deeper under the prefix is the panel", () => {
  assert.equal(safeSignShape("/app/safe-sign/tok"), "page");
  assert.equal(safeSignShape("/app/safe-sign/tok/"), "page");
  assert.equal(safeSignShape("/app/safe-sign/tok.en-1/manifest.json"), "manifest");
  assert.equal(safeSignShape("/app/safe-sign/tok/icon.svg"), "icon");
  for (const p of ["/app/safe-sign/", "/app/safe-sign", "/app/safe-sign/x/y", "/app/safe-sign/x/y/", "/app/safe-sign/x/y/manifest.json", "/app/safe-sign/x/manifest.json/", "/app/safe-sign/x/other.json", "/app/", "/app/safe-signx/tok", "/x/app/safe-sign/tok"])
    assert.equal(safeSignShape(p), undefined, p);
});

test("panel market: session required, the query is passed through, 404 when not configured, rate limited per account", async () => {
  const asked: string[] = [];
  const s = server({ market: async (q) => (asked.push(q), { query: q, verified: [], catalog: { status: "ok", groups: [] } }) });
  assert.equal((await s.req("/api/market")).status, 401);
  await s.emailLogin("market@example.com");
  const r = await s.req("/api/market?q=weather");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), { query: "weather", verified: [], catalog: { status: "ok", groups: [] } });
  assert.equal((await s.req(`/api/market?q=${"x".repeat(201)}`)).status, 400);
  for (let i = 0; i < 28; i++) await s.req("/api/market");
  const limited = await s.req("/api/market");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(asked.length, 29);

  const off = server();
  await off.emailLogin("market2@example.com");
  assert.equal((await off.req("/api/market")).status, 404);
});

test("panel/facilitator routes: the seller sees their own endpoints in the catalog, hides and re-checks them; others can't touch them", async () => {
  const off = server({ facilitator: facilitatorSetup().opts });
  await off.emailLogin("seller@example.com");
  assert.equal((await off.req("/api/facilitator/routes")).status, 404); // no index on this server

  const f = facilitatorSetup();
  const discovery = new DiscoveryStore(":memory:");
  const s = server({ facilitator: { ...f.opts, discovery } });
  assert.equal((await s.req("/api/facilitator/routes")).status, 401);
  await s.emailLogin("seller@example.com");
  const me = await s.me();
  const add = (account: string, path: string) => {
    const r = discovery.seen({ account, resource: `https://api.example${path}`, origin: "https://api.example", probeUrl: `https://api.example${path}`, method: "GET" });
    if (r === "taken") throw new Error("taken");
    return r.id;
  };
  const mine = add(me.account!, "/a");
  const broken = add(me.account!, "/b");
  const theirs = add("someone-else", "/c");
  discovery.setListed(mine, { payTo: f.collector, amount: "1000", serviceName: "Demo", info: {}, schema: {} }, "demo", 9_999_999_999);
  discovery.addCall(mine, "0x9999999999999999999999999999999999999999");
  discovery.setProbeFailed(broken, "the route answered 404 instead of 402", 9_999_999_999, true);

  type View = { hiddenAll: boolean; routes: { id: number; state: string; hidden: boolean; price: string | null; calls: number; payers: number; problem: string | null }[] };
  const view = async (r: Response | Promise<Response>) => (await (await r).json()) as View;
  const v = await view(s.req("/api/facilitator/routes"));
  const by = (x: View, id: number) => x.routes.find((r) => r.id === id)!;
  assert.deepEqual(v.routes.map((r) => r.id).sort(), [mine, broken].sort());
  assert.deepEqual([by(v, mine).state, by(v, mine).price, by(v, mine).calls, by(v, mine).payers], ["listed", "1000", 1, 1]);
  assert.deepEqual([by(v, broken).state, by(v, broken).problem], ["failed", "the route answered 404 instead of 402"]);

  assert.equal(by(await view(s.req("/api/facilitator/routes/hide", { id: mine, hidden: true })), mine).hidden, true);
  assert.equal(discovery.list({ limit: 10, offset: 0 }).total, 0);
  assert.equal((await s.req("/api/facilitator/routes/hide", { id: mine, hidden: false })).status, 200);
  assert.equal((await view(s.req("/api/facilitator/routes/hide", { hidden: true }))).hiddenAll, true);
  assert.equal(discovery.list({ limit: 10, offset: 0 }).total, 0);
  assert.equal((await view(s.req("/api/facilitator/routes/hide", { hidden: false }))).hiddenAll, false);
  assert.equal(discovery.list({ limit: 10, offset: 0 }).total, 1);

  assert.equal(by(await view(s.req("/api/facilitator/routes/check", { id: broken })), broken).state, "pending");
  assert.equal((await s.req("/api/facilitator/routes/hide", { id: theirs, hidden: true })).status, 404);
  assert.equal((await s.req("/api/facilitator/routes/check", { id: theirs })).status, 404);
  assert.equal((await s.req("/api/facilitator/routes/hide", { id: mine })).status, 400);
  assert.equal((await s.req("/api/facilitator/routes/hide", { id: "1", hidden: true })).status, 400);
  assert.equal((await s.req("/api/facilitator/routes/hide", { id: mine, hidden: true }, { "x-csrf-token": "bad" })).status, 403);
});

// ── Countries Allotr isn't available in, sanctioned wallets ──
const COUNTRY: Record<string, string | null | undefined> = { "1.1.1.1": "DE", "2.2.2.2": "TR", "3.3.3.3": undefined };
const gateOf = (exempt?: (account: string) => boolean) => (kv: (account: string) => KvStore) =>
  new RegionGate({ ip: { country: (ip) => (ip in COUNTRY ? COUNTRY[ip] : null) }, kv, ...(exempt ? { exempt } : {}) });
const codeOf = async (r: Response) => `${r.status} ${((await r.json()) as { code?: string }).code ?? ""}`;

test("countries: no new account, connection, wallet or key from a blocked country; signing in and what gives money back stay open", async () => {
  let ip = "2.2.2.2", exempt = "";
  const w = privateKeyToAccount(generatePrivateKey());
  const s = server({ region: gateOf((a) => a === exempt), ip: () => ip, refundBuffer: async () => ({ status: "refunded", amount: 5n, fee: 0n, tx: "0x1" }) });
  const config = async () => { const { region, regionReason } = (await (await s.app.request("/api/config")).json()) as { region: string; regionReason?: string }; return { region, regionReason }; };
  assert.deepEqual(await config(), { region: "blocked", regionReason: "payments" });

  // A new account: refused for a wallet and for an email, and neither proof is used up
  const proof = await s.siweSign(w);
  assert.equal(await codeOf(await s.req("/login/siwe", proof)), "403 region_blocked");
  assert.equal(s.accounts.findByWallet(w.address), undefined);
  ip = "3.3.3.3"; // no country file yet: not opened blindly
  assert.equal(await codeOf(await s.req("/login/siwe", proof)), "503 region_unavailable");
  ip = "1.1.1.1";
  assert.equal((await s.req("/login/siwe", proof)).status, 200);
  assert.equal(((await s.me()) as unknown as { region: string }).region, "ok");
  assert.deepEqual(await config(), { region: "ok", regionReason: undefined });

  // The same person in a blocked country
  ip = "2.2.2.2";
  s.logout();
  assert.equal((await s.req("/login/siwe", await s.siweSign(w))).status, 200);
  const me = (await s.me()) as unknown as { region: string; regionReason?: string; account: string };
  assert.deepEqual([me.region, me.regionReason], ["blocked", "payments"]);
  for (const path of ["/api/wallets", "/api/facilitator/keys", "/api/facilitator/pay-to", "/api/facilitator/fee-grants", "/api/facilitator/webhooks", "/api/sellers", "/api/plan/subscribe"])
    assert.equal(await codeOf(await s.req(path, {})), "403 region_blocked", path);
  assert.equal((await s.req("/api/buffer/refund", {})).status, 200);
  // The connect page says so before anything is signed
  const url = `${ISS}/authorize?` + new URLSearchParams({ response_type: "code", client_id: (await (await s.app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost:1/cb"], client_name: "T", token_endpoint_auth_method: "none" }) })).json() as { client_id: string }).client_id, redirect_uri: "http://localhost:1/cb", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", resource: `${ISS}/mcp`, scope: "mcp" });
  const connect = (await s.req(url)).headers.get("location")!;
  const page = await s.req(connect);
  assert.equal(page.status, 403);
  const refusal = await page.text();
  assert.match(refusal, /isn(&#39;|')t available in the country/);
  assert.match(refusal, /delete the account\. The reason: this country(&#39;|')s rules don(&#39;|')t allow paying with crypto assets/);
  assert.match(await (await s.req(`${connect}?lang=tr`)).text(), /Sebebi: Bu ülkenin kuralları kripto varlıklarla ödeme yapılmasına izin vermiyor/);
  assert.equal(await codeOf(await s.req(`${connect}/approve`, {})), "403 region_blocked");
  // An exempt account (admin) goes on from the same place; without its session the page still says no
  exempt = me.account;
  const admin = (await s.me()) as unknown as { region: string; regionReason?: string };
  assert.deepEqual([admin.region, admin.regionReason], ["ok", undefined]);
  assert.equal((await s.req(connect)).status, 200);
  assert.notEqual(await codeOf(await s.req(`${connect}/approve`, {})), "403 region_blocked");
  assert.notEqual(await codeOf(await s.req("/api/wallets", {})), "403 region_blocked");
  s.logout();
  assert.equal((await s.req(connect)).status, 403);
  exempt = "";
  ip = "1.1.1.1";
  assert.equal((await s.req(connect)).status, 200);
});

test("sanctioned wallets: no account and no link; an unreadable list refuses too", async () => {
  const bad = privateKeyToAccount(generatePrivateKey());
  const good = privateKeyToAccount(generatePrivateKey());
  let down = false;
  const s = server({ sanctioned: async (a) => { if (down) throw new Error("rpc"); return a.toLowerCase() === bad.address.toLowerCase(); } });
  assert.equal(await codeOf(await s.req("/login/siwe", await s.siweSign(bad))), "403 wallet_sanctioned");
  assert.equal(s.accounts.findByWallet(bad.address), undefined);
  assert.equal((await s.req("/login/siwe", await s.siweSign(good))).status, 200);
  const me = await s.me();
  const link = async (w: PrivateKeyAccount) => {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const signature = await s.sign(good, "LinkWallet", { account: me.account, wallet: w.address, deadline });
    return s.req("/api/wallets", { ...(await s.siweSign(w)), approval: { signer: good.address, deadline: String(deadline), signature } });
  };
  assert.equal(await codeOf(await link(bad)), "403 wallet_sanctioned");
  down = true;
  assert.equal(await codeOf(await link(privateKeyToAccount(generatePrivateKey()))), "503 sanctions_unavailable");
  s.logout();
  assert.equal((await s.req("/login/siwe", await s.siweSign(good))).status, 200); // an existing account always gets in
});

test("panel/facilitator: a balance at Circle is shown for the account's payment addresses and moved with that address's signature", async () => {
  const f = facilitatorSetup();
  const off = server({ facilitator: f.opts });
  await off.emailLogin("g0@example.com");
  await off.me();
  assert.equal((await off.req("/api/facilitator/gateway")).status, 404);

  const w = privateKeyToAccount(generatePrivateKey());
  const net = NETWORKS["base-sepolia"];
  const minted: string[] = [];
  const gateway = new SellerGateway({
    network: net, isSmartWallet: async () => false, landed: async () => false,
    circle: {
      balance: null as never,
      holdings: async (a) => (a === w.address ? { balance: 2_000_000n, pending: 5_000n } : { balance: 0n, pending: 0n }),
      quote: async (spec) => ({ maxBlockHeight: 9n, maxFee: 11_000n, spec }),
      withdraw: async () => ({ attestation: "0xaa", signature: "0xbb", fee: 10_000n }),
    },
    mint: async (a) => (minted.push(a.owner), { txHash: `0x${"cc".repeat(32)}` }),
  });
  const s = server({ facilitator: { ...f.opts, gateway } });
  await s.emailLogin("g1@example.com");
  await s.me();
  assert.deepEqual(((await (await s.req("/api/facilitator/gateway")).json()) as { balances: unknown[] }).balances, []);
  assert.equal((await s.req("/api/facilitator/gateway/prepare", { address: w.address })).status, 400); // not this account's address
  await s.req("/api/wallets", await s.siweSign(w));
  await s.me();
  // A payment to an address of another kind of network in the ledger isn't one of Circle's: left out, not an error
  f.store.chargePayTos = () => ["7GgKfVeJNvKbvFSqEq4o3E6WDmXQsZ6E5rcjV5e4ybf4" as never];
  assert.deepEqual(await (await s.req("/api/facilitator/gateway")).json(), { min: "100000", balances: [{ address: w.address, amount: "2000000", pending: "5000" }], unread: false });
  const p = (await (await s.req("/api/facilitator/gateway/prepare", { address: w.address })).json()) as { value: string; maxFee: string; maxBlockHeight: string; salt: Hex };
  const signature = await w.signTypedData(gatewayBurnTypedData(net, w.address, { value: BigInt(p.value), maxFee: BigInt(p.maxFee), maxBlockHeight: BigInt(p.maxBlockHeight), salt: p.salt }));
  assert.equal((await s.req("/api/facilitator/gateway/withdraw", { address: w.address, ...p, signature }, { "x-csrf-token": "bad" })).status, 403);
  const r = await s.req("/api/facilitator/gateway/withdraw", { address: w.address, ...p, signature });
  assert.deepEqual(await r.json(), { status: "done", amount: "1989000", fee: "10000", txHash: `0x${"cc".repeat(32)}` });
  assert.deepEqual(minted, [w.address]);
});

test("sign-in limits count an IPv6 network as one address; the country rule still sees the full one", async () => {
  let ip = "", n = 0;
  const asked = new Set<string>();
  const s = server({ region: (kv) => new RegionGate({ ip: { country: (a) => (asked.add(a), "DE") }, kv }), ip: () => ip });
  const nonce = () => s.req(`/login/siwe/message?address=${privateKeyToAccount(generatePrivateKey()).address}`);
  for (let i = 0; i < 60; i++) {
    ip = `2001:db8:1:1::${(++n).toString(16)}`;
    assert.equal((await nonce()).status, 200);
  }
  ip = "2001:db8:1:1:ffff::1";
  assert.equal((await nonce()).status, 429);
  ip = "2001:db8:1:2::1";
  assert.equal((await nonce()).status, 200);
  await s.app.request("/api/config");
  assert.deepEqual([...asked], ["2001:db8:1:2::1"]);
});

test("panel pages: headers against framing in every mode, the full policy watched or binding, the Safe page its own; reports are logged once and cleaned", async () => {
  const pages = (enforce: boolean) => {
    const app = new Hono();
    const lines: string[] = [];
    app.use("/app/*", panelHeaders({ https: true, rpc: "https://sepolia.base.org", enforce }));
    mountCspReports(app, { clientIp: () => "203.0.113.1", log: (l) => lines.push(l) });
    app.get("/app/*", (c) => c.text("page"));
    return { app, lines };
  };
  const watched = pages(false);
  const h = (await watched.app.request("/app/spend")).headers;
  assert.equal(h.get("content-security-policy"), "object-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  const full = h.get("content-security-policy-report-only")!;
  assert.match(full, /^default-src 'none'; script-src 'self'; /);
  assert.match(full, /connect-src 'self' https:\/\/sepolia\.base\.org https:\/\/rpc\.wallet\.coinbase\.com /);
  assert.match(full, /img-src 'self' data:; /);
  assert.match(full, /frame-ancestors 'none'; report-uri \/csp-report$/);
  assert.equal(h.get("x-frame-options"), "DENY");
  assert.equal(h.get("cross-origin-opener-policy"), "same-origin-allow-popups");
  assert.equal(h.get("strict-transport-security"), "max-age=31536000");
  const safe = (await watched.app.request("/app/safe-sign/tok")).headers;
  assert.match(safe.get("content-security-policy")!, /frame-ancestors https:\/\/app\.safe\.global$/);
  assert.equal(safe.get("x-frame-options"), null);
  assert.match(safe.get("content-security-policy-report-only")!, /connect-src 'self'; /);

  const bound = (await pages(true).app.request("/app/")).headers;
  assert.equal(bound.get("content-security-policy"), full);
  assert.equal(bound.get("content-security-policy-report-only"), null);

  const report = (r: unknown) => watched.app.request("/csp-report", { method: "POST", headers: { "content-type": "application/csp-report" }, body: typeof r === "string" ? r : JSON.stringify({ "csp-report": r }) });
  const inline = { "effective-directive": "script-src-elem", "blocked-uri": "inline" };
  for (const r of [inline, inline, { "violated-directive": "connect-src 'self'", "blocked-uri": "https://x.example/a?email=ali@example.com" }, { "effective-directive": "img-src\n!!! x", "blocked-uri": "x\ny" }, "not json"])
    assert.equal((await report(r)).status, 204);
  assert.deepEqual(watched.lines, ["panel page, content policy: script-src-elem inline", "panel page, content policy: connect-src https://x.example"]);
  for (let i = 0; i < 40; i++) await report({ ...inline, "blocked-uri": `https://h${i}.example/` });
  assert.ok(watched.lines.length <= 32); // one address can't fill the log
});

test("sellers' logos come from this server: only ones the market showed, images only, asked for once, for signed-in people", async () => {
  const asked: string[] = [];
  let clock = 1_800_000_000;
  const image = (type: string, size = 8) => new Response(new Uint8Array(size), { headers: { "content-type": type } });
  const logos = createLogos({
    now: () => clock,
    fetch: async (url) => {
      asked.push(url);
      if (url.endsWith("down.png")) throw new Error("timed out");
      return url.endsWith(".svg") ? image("image/svg+xml; charset=utf-8") : url.endsWith(".html") ? image("text/html") : url.endsWith("big.png") ? image("image/png", 150_001) : url.endsWith("moved.png") ? new Response(null, { status: 302 }) : image("image/png");
    },
  });
  const s = server({ logos });
  const png = logos.link("https://shop.example/a.png");
  assert.match(png, /^\/api\/market\/logo\/[\w-]{22}$/);
  assert.equal((await s.req(png)).status, 401);
  assert.deepEqual(asked, []);
  await s.emailLogin("ali@example.com");
  const r = await s.req(png);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(r.headers.get("cache-control")!, /^private/);
  assert.equal((await r.arrayBuffer()).byteLength, 8);
  await Promise.all([s.req(png), s.req(png)]);
  assert.deepEqual(asked, ["https://shop.example/a.png"]);
  assert.match((await s.req(logos.link("https://shop.example/a.svg"))).headers.get("content-security-policy")!, /^default-src 'none'; .*sandbox$/);
  for (const bad of ["x.html", "big.png", "moved.png", "down.png"]) assert.equal((await s.req(logos.link(`https://shop.example/${bad}`))).status, 404, bad);
  assert.equal((await s.req(`/api/market/logo/${"a".repeat(22)}`)).status, 404); // nothing the market showed
  const before = asked.length;
  assert.equal((await s.req(logos.link("https://shop.example/down.png"))).status, 404);
  assert.equal(asked.length, before);
  clock += 601; // tried again after a while
  assert.equal((await s.req(logos.link("https://shop.example/down.png"))).status, 404);
  assert.equal(asked.length, before + 1);
});

test("admin account: its first wallet takes a recent sign-in and is reported; a second one goes by the first one's approval as usual", async () => {
  const admins: string[] = [];
  const s = server({ admins: () => admins });
  const w = privateKeyToAccount(generatePrivateKey());
  await s.emailLogin("admin@example.com");
  const { account } = await s.me();
  admins.push(account!);
  const get = s.sessions.get.bind(s.sessions);
  s.sessions.get = (t) => { const x = get(t); return x && { ...x, since: x.since - 901 }; }; // a session from a while ago
  for (const path of ["/api/wallets", "/account/wallets"]) {
    const r = await s.req(path, await s.siweSign(w));
    assert.deepEqual([r.status, ((await r.json()) as { code: string }).code], [403, "admin_wallet_sign_in"], path);
  }
  assert.deepEqual(s.accounts.wallets(account!), []);
  s.sessions.get = get;
  assert.equal((await s.req("/api/wallets", await s.siweSign(w))).status, 200);
  assert.equal(s.logs.filter((l) => l.startsWith(`!!! first wallet linked to the admin account ${account}: ${w.address}`)).length, 1);
  // Everyone else links the first one whenever they like
  const u2 = server({ admins: () => ["someone-else"] });
  await u2.emailLogin("user@example.com");
  await u2.me();
  const get2 = u2.sessions.get.bind(u2.sessions);
  u2.sessions.get = (t) => { const x = get2(t); return x && { ...x, since: x.since - 86400 }; };
  assert.equal((await u2.req("/api/wallets", await u2.siweSign(w))).status, 200);
  assert.ok(!u2.logs.some((l) => l.startsWith("!!!")));
});
