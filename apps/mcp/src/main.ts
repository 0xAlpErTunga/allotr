// Allotr MCP sunucusu (ilk sürüm, yerelde). Claude Code'dan bağlanmak için:
//   claude mcp add --transport http allotr http://127.0.0.1:4040/mcp
// Önce: npm run facilitator, npm run server, npm run budget (doldurma relay'i)
//
// İki mod (MCP_MODE):
//   local  (varsayılan) tek kullanıcı: .env'deki orkestratör anahtarı + tek izin dosyası. Kimlik doğrulama yok,
//          sadece 127.0.0.1'de dinler.
//   hosted çok kullanıcı: hesaplar, hesap başına şifreli orkestratör anahtarı (MCP_MASTER_KEY), bağlı cüzdanların
//          tüm izinleri. MCP istemcileri OAuth 2.1 ile bağlanır (yetkilendirme sunucusu aynı serviste; giriş:
//          e-posta kodu / Google / cüzdan; bağlantı onayı cüzdan imzasıyla). Geliştirmede isteğe bağlı
//          MCP_DEV_ACCOUNT_HEADER=1 → "X-Allotr-Account: <hesap kimliği>" başlığı da kabul edilir.
//
// Kök bütçe (kullanıcının cüzdanından orkestratöre izin), iki kaynaktan biri:
//   1. SpendController (varsayılan, kendi kontratımız): data/spend-grant.json  ← npm run grant:spend
//   2. MetaMask delegasyonu (eski yol, isteğe bağlı adaptör): data/delegations.json  ← npm run grant:orchestrator
// Orkestratör ETH tutmaz: doldurma ve iade bütçe hizmeti (relay) üzerinden. Para her durumda kullanıcıdan doğrudan
// orkestratörün harcama cüzdanına gelir; iade sadece kullanıcıya gider.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createPublicClient, erc20Abi, formatUnits, getAddress, isAddress, parseUnits, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcTransport } from "@allotr/shared";
import { BillingStore, createCredit, DEFAULT_FEE_POLICY, webhookCipher } from "@allotr/facilitator-app/billing";
import { spendFeeReader } from "@allotr/facilitator-app/billing/viem";
import type { FacilitatorPanelOptions } from "./facilitator-panel.ts";
import { facilitatorProxy } from "./facilitator-proxy.ts";
import { relayRefunder, relayTopUpper, type Chain7710 } from "@allotr/delegation";
import { SPEND_CONTROLLER, availableToTopUp, readGrant, relayFeeSource, spendControllerAbi, spendRelayRefunder, spendRelayTopUpper } from "@allotr/spend-controller";
import { viemAuthorizationChecker, viemSettlementVerifier, BASE_SEPOLIA_USDC } from "@allotr/client";
import { KvCredit, LotCredit } from "./credit.ts";
import { openMcpDatabase } from "./sqlite.ts";
import type { KvStore } from "./store.ts";
import { createMcpApp, type TenantResolver } from "./server.ts";
import { decisionDomain, decisionTypes } from "./approvals.ts";
import { settingsTypes, validateSettings } from "./settings.ts";
import { GrantFunding, GrantIndexer, bindSpendController, dailyLimitOf, grantKey, type GrantReader } from "./funding.ts";
import { createTenant, TenantRegistry, type Funding, type Tenant, type TenantEnv } from "./tenant.ts";
import { AesGcmVault } from "./keys.ts";
import { AccountService } from "./accounts.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import { OAuthServer, validRedirectUri } from "./oauth.ts";
import { createCimdFetcher } from "./cimd.ts";
import { ConsoleMailer, EmailLogin, ResendMailer, Sessions } from "./login.ts";
import { GoogleLogin } from "./google.ts";
import { SiweService } from "./siwe.ts";
import { bearerResolver, connectTypes, mountAuth, type AuthHttpOptions } from "./oauth-http.ts";
import { mountPanel, sessionOrBearer, walletTypes, type PanelOptions } from "./panel-http.ts";
import { serveStatic } from "@hono/node-server/serve-static";
import { dirname, relative } from "node:path";
import { scheduleBackups } from "./backup.ts";
import { createDiskMonitor, diskUsage } from "./disk.ts";
import { createOffsiteUploader, offsiteConfigFromEnv } from "./offsite.ts";
import { SellerDirectory, localDirectorySource, remoteDirectorySource, sellerTypes, type SellerEntry } from "./directory.ts";
import type { ReportFlag } from "./reputation.ts";
import { mountPublicDirectory } from "./directory-panel.ts";
import { createSafeFetch } from "@allotr/shared/net";

const MODE = process.env.MCP_MODE ?? "local";
if (MODE !== "local" && MODE !== "hosted") {
  console.error(`MCP_MODE "local" ya da "hosted" olmalı (verilen: ${MODE})`);
  process.exit(1);
}
const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const u = (s: string) => parseUnits(s, 6);
const now = () => Math.floor(Date.now() / 1000);

const pub = createPublicClient({ chain: chain as Chain, transport: rpcTransport() });

// Tampon: bakiye "refillBelow" altına düşecekse "target"a tamamlanır (hedefin yarısının altına düşünce arka planda).
// Varsayılanlar ortamdan, kullanıcı panelden imzayla değiştirir (veritabanında). Tampon üst sınırı izinlere bağlı:
// izinlerin toplam günlük limitinin MCP_BUFFER_CAP_PCT'si (25), en az MCP_BUFFER_CAP_MIN (1), en fazla MCP_MAX_BUFFER (10).
// Tek doldurma sınırı MCP_MAX_TOPUP (varsayılan MCP_MAX_BUFFER): tampondan büyük tek ödemeyi de karşılar; relay'in
// sınırını (BUDGET_MAX_TOPUP) aşmamalı.
const bufferRule = {
  ratioPct: Number(process.env.MCP_BUFFER_CAP_PCT ?? 25),
  min: u(process.env.MCP_BUFFER_CAP_MIN ?? "1"), // varsayılan tampon (1) her zaman sığsın
  max: u(process.env.MCP_MAX_BUFFER ?? "10"),
};
const maxTopUp = u(process.env.MCP_MAX_TOPUP ?? process.env.MCP_MAX_BUFFER ?? "10");
const bufferDefaults = {
  target: u(process.env.MCP_BUFFER_TARGET ?? "1"), // 2026-11-30: 0.20 → 1 (daha az doldurma, daha az ücret ve bekleme)
  refillBelow: u(process.env.MCP_REFILL_BELOW ?? "0.05"), // 2026-11-30: 0.02 → 0.05
  shareApprovalPct: Number(process.env.MCP_SHARE_APPROVAL_PCT ?? 0), // 0 = kapalı (kullanıcı panelden açar)
};
validateSettings(bufferDefaults, bufferRule.min);

const env: TenantEnv = {
  apiBase: API,
  budgetUrl: BUDGET,
  policy: {
    assets: [BASE_SEPOLIA_USDC],
    // Açık mod (2026-11-29): her https x402 satıcısına ödenir; sınırlar + kara liste + onay eşiği uygulanır. Doğrulanmış mod
    // (sadece dizindeki satıcılar) kullanıcı ayarı olarak gelecek: docs/design/trusted-sellers.md.
    ...(process.env.MCP_MAX_PER_REQUEST ? { maxPerRequest: u(process.env.MCP_MAX_PER_REQUEST) } : {}), // isteğe bağlı
  },
  bufferCap: bufferRule,
  maxTopUp,
  bufferDefaults,
  maxTaskBudget: u(process.env.MCP_MAX_TASK_BUDGET ?? "0.50"),
  maxActiveTasks: Number(process.env.MCP_MAX_ACTIVE_TASKS ?? 10),
  idleRefundSeconds: Number(process.env.MCP_IDLE_REFUND_HOURS ?? 24) * 3600, // boşta kalınca iade
  approvalThresholdPct: Number(process.env.MCP_APPROVAL_THRESHOLD_PCT ?? 25),
  // Onay mesajlarındaki panel adresi: barındırılan modda panel aynı kökenden /app altında sunulur.
  panelUrl:
    process.env.MCP_PANEL_URL ??
    (MODE === "hosted" && process.env.MCP_PUBLIC_URL ? `${process.env.MCP_PUBLIC_URL.replace(/\/+$/, "")}/app/agents/approvals` : "http://localhost:5173"),
  balanceOf: (a) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] }),
  availableToTopUp: (id) => availableToTopUp(pub, id), // zincirdeki günlük/toplam kalan (iptal/süre dolmuşsa 0)
  grantDailyLimit: async (id) => {
    const g = await readGrant(pub, id);
    return g.revoked || g.expiry <= now() ? 0n : dailyLimitOf(g);
  },
  isAuthorizationUsed: viemAuthorizationChecker(pub),
  verifySettlement: viemSettlementVerifier(pub),
  log: (line) => console.log(`  [Allotr] ${line}`),
};

// Kalıcı durum: tek SQLite dosyası (görevler, paylar, onaylar, uzlaşmamış çekler, kredi, ayarlar, istemci defteri,
// kara liste, harcama geçmişi; barındırılan modda hesaplar, cüzdanlar, şifreli anahtarlar, izin dizini).
const dataDir = new URL("../../../data/", import.meta.url);
const dbPath = process.env.MCP_DB_PATH ?? fileURLToPath(new URL(MODE === "hosted" ? "mcp-hosted.db" : "mcp.db", dataDir));
const db = openMcpDatabase(dbPath);

// Doğrulanmış satıcı dizini (docs/design/trusted-sellers.md). Barındırılan modda bu veritabanında; yerel modda barındırılan
// servisin herkese açık /directory'sinden okunur (MCP_DIRECTORY_URL; "off" = kapalı).
const sellerDirectory =
  MODE === "hosted"
    ? new SellerDirectory({
        store: db.directory,
        fetch: createSafeFetch({ timeoutMs: 10_000, maxResponseBytes: 16_000 }),
        verify: (address, message, signature) =>
          pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: sellerTypes, primaryType: "VerifySeller", message, signature }),
        notify: (e, event) => sellerNotify?.(e, event),
      })
    : undefined;
let sellerNotify: ((e: SellerEntry, event: "suspended" | "restored") => void) | undefined; // e-posta: barındırılan kurulumda atanır
// Ortak itibar (T4): hesapların kara listelerinden; 30 günde 5 farklı hesap → bildirim (kendiliğinden kalkmaz).
let flagNotify: ((f: ReportFlag) => void) | undefined;
const reputation = MODE === "hosted" ? db.reputation({ notify: (f) => flagNotify?.(f) }) : undefined;
const directoryUrl = process.env.MCP_DIRECTORY_URL ?? "https://app.allotr.xyz/directory";
env.directory = sellerDirectory ? localDirectorySource(sellerDirectory.store, reputation) : directoryUrl === "off" ? undefined : remoteDirectorySource({ url: directoryUrl });

// Barındırılan facilitator'ın panel bölümü: defter aynı veritabanı dosyasında (fac_ tabloları; facilitator süreci de
// aynı dosyayı açar). FACILITATOR_FEE_COLLECTOR_ADDRESS verilince açılır (MCP toplayıcının anahtarını bilmez, sadece
// adresini). FACILITATOR_PUBLIC_URL: satıcıya gösterilen facilitator adresi.
function facilitatorPanel(): FacilitatorPanelOptions | undefined {
  const collector = process.env.FACILITATOR_FEE_COLLECTOR_ADDRESS;
  if (!collector) return undefined;
  if (!isAddress(collector)) throw new Error("FACILITATOR_FEE_COLLECTOR_ADDRESS geçersiz");
  const store = new BillingStore(dbPath);
  const reader = spendFeeReader({ publicClient: pub as PublicClient<Transport, Chain>, collector, usdc: USDC.address });
  return {
    store, reader,
    credit: createCredit({ store, chain: reader, fee: DEFAULT_FEE_POLICY }),
    url: process.env.FACILITATOR_PUBLIC_URL ?? "http://localhost:4020",
    // Web kancası sırları facilitator süreciyle aynı anahtarla şifrelenir (panel yazar, facilitator imzalar).
    ...(process.env.FACILITATOR_WEBHOOK_KEY && { webhookCipher: webhookCipher(process.env.FACILITATOR_WEBHOOK_KEY) }),
  };
}
try {
  bindSpendController(db.storesFor("_global").kv, SPEND_CONTROLLER);
} catch (e) {
  // Kontrat yeniden dağıtıldıysa açıkça istenince (MCP_REBIND_SPEND_CONTROLLER=1) güvenli taşıma: kredi/çek yoksa izin
  // dizini temizlenir. Kullanıcılar yeni kontratta panelden yeniden izin verir. Taşımadan sonra değişken kaldırılmalı.
  if (process.env.MCP_REBIND_SPEND_CONTROLLER !== "1") {
    console.error(`  [Allotr] ${(e as Error).message} (yeni kontrata taşımak için: MCP_REBIND_SPEND_CONTROLLER=1)`);
    process.exit(1);
  }
  try {
    const { from } = db.rebindSpendController(SPEND_CONTROLLER);
    console.log(`  [Allotr] veritabanı yeni SpendController'a taşındı: ${from} → ${SPEND_CONTROLLER.toLowerCase()} (izin dizini sıfırlandı)`);
  } catch (e2) {
    console.error(`  [Allotr] ${(e2 as Error).message}`);
    process.exit(1);
  }
}

// Onay / devam / ayar imzaları: ECDSA ya da akıllı cüzdan (ERC-1271), kiracının imzalayabilen adreslerinden biri.
const approvalOpts = {
  log: (line: string) => console.error(`  [Allotr] ${line}`),
  chainId: chain.id,
  verify: (owner: Address, message: Parameters<typeof pub.verifyTypedData>[0]["message"] & object, signature: Hex) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: decisionTypes, primaryType: "Decision", message: message as never, signature }),
  verifySettings: (owner: Address, message: object, signature: Hex) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: settingsTypes, primaryType: "McpSettings", message: message as never, signature }),
};
const corsOrigins = (process.env.MCP_CORS_ORIGINS ?? "http://localhost:5173").split(",");
const port = Number(process.env.MCP_PORT ?? 4040);
const HOST = process.env.MCP_HOST ?? "127.0.0.1"; // kapsayıcıda 0.0.0.0 (vekil sunucu dışarıdan bağlanır)
const PRODUCTION = process.env.NODE_ENV === "production";
const TRUST_PROXY = process.env.MCP_TRUST_PROXY; // "fly" | "xff" | (boş: doğrudan bağlantı)

let resolver: TenantResolver;
let tick: () => Promise<void>;
let banner: string[];
let authSetup: AuthHttpOptions | undefined; // sadece barındırılan modda
let panelSetup: PanelOptions | undefined;

if (MODE === "local") {
  const orchestratorKey = process.env.ORCHESTRATOR_PRIVATE_KEY as Hex | undefined;
  if (!orchestratorKey) {
    console.error("ORCHESTRATOR_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
    process.exit(1);
  }
  const orchestrator = privateKeyToAccount(orchestratorKey);
  const stores = db.storesFor("local");
  migrateJsonFiles(stores.kv);

  // Kök bütçe (tek kaynak): SpendController izni dosyası ya da eski delegasyon dosyası.
  async function localFunding(): Promise<{ funding: Funding; owner: Address }> {
    const spendFile = new URL("spend-grant.json", dataDir);
    if (process.env.MCP_BUDGET_SOURCE !== "delegation" && existsSync(spendFile)) {
      const { grantId } = JSON.parse(readFileSync(spendFile, "utf8")) as { grantId: string };
      const id = BigInt(grantId);
      const g = await readGrant(pub, id); // sahip ve agent zincirden okunur (dosyaya güvenilmez)
      if (g.agent.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error(`izin #${grantId} bu orkestratöre verilmemiş`);
      if (g.revoked) throw new Error(`izin #${grantId} iptal edilmiş: npm run grant:spend`);
      // Tek izin de aynı fonlama modülüyle (partiler): sonradan izin değişirse eski izinden kalan para eski sahibine döner.
      const credit = new LotCredit(stores.kv, "lots", { key: grantKey(id), owner: g.owner });
      const relay = { url: BUDGET, grantId: id, agent: orchestrator };
      const fees = relayFeeSource({ url: BUDGET, agent: orchestrator.address });
      const gf = new GrantFunding({
        credit,
        grants: async () => [{ id, owner: g.owner }],
        ops: {
          available: env.availableToTopUp,
          dailyLimit: env.grantDailyLimit!,
          net: (gross) => fees.net(gross),
          topUp: (_g, amount) => spendRelayTopUpper({ ...relay, fees })(amount),
          refund: (lot, amount, fee) => spendRelayRefunder({ ...relay, grantId: lot.id, owner: lot.owner })(amount, fee),
          refundFee: () => fees.refundFee(),
        },
        log: env.log!,
      });
      return {
        owner: g.owner,
        funding: {
          key: grantKey(id), name: `SpendController izni #${grantId} (sahip ${g.owner})`,
          available: () => gf.available(), dailyLimit: () => gf.dailyLimit(), topUp: (a) => gf.topUp(a), refund: (a) => gf.refund(a), credit, creditsItself: true,
        },
      };
    }
    const delegFile = new URL("delegations.json", dataDir);
    if (!existsSync(delegFile)) throw new Error("kök bütçe yok: npm run grant:spend (ya da eski yol: npm run grant:orchestrator)");
    const { userGrant } = JSON.parse(readFileSync(delegFile, "utf8")) as { userGrant: Chain7710 };
    if (userGrant[0].delegate.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error("data/delegations.json'daki izin bu orkestratöre verilmemiş");
    const owner = userGrant[userGrant.length - 1].delegator as Address;
    const key = `delegation:${owner.toLowerCase()}`;
    return {
      owner,
      funding: {
        key, name: "MetaMask delegasyonu (data/delegations.json)",
        topUp: relayTopUpper({ url: BUDGET, chain: userGrant, agentPrivateKey: orchestratorKey!, agentAddress: orchestrator.address }),
        refund: relayRefunder({ url: BUDGET, chain: userGrant, agent: orchestrator }),
        credit: new KvCredit(stores.kv, key), creditsItself: false,
      },
    };
  }

  let local: { funding: Funding; owner: Address };
  try {
    local = await localFunding();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const tenant: Tenant = createTenant(env, {
    account: "local", stores, signer: orchestrator, funding: local.funding,
    signers: () => [local.owner], settingsKey: local.funding.key, // ayarlar eski sürümdeki gibi izin anahtarıyla
  });
  resolver = () => tenant;
  tick = async () => {
    const r = await tenant.tools.reconcile();
    if (r.released || r.settled) env.log!(`uzlaştırma: +${formatUnits(r.released, 6)} paya döndü, ${formatUnits(r.settled, 6)} harcandı`);
    const idle = await tenant.tools.idleTick();
    if (idle) env.log!(`boşta: ${idle}`);
  };
  const b = tenant.tools.settings.get() ?? bufferDefaults;
  banner = [
    `  orkestratör: ${orchestrator.address} (ETH tutmaz; doldurma: ${BUDGET})`,
    `  kök bütçe: ${local.funding.name}`,
    `  tampon: ${formatUnits(b.refillBelow, 6)} altına düşünce ${formatUnits(b.target, 6)} USDC'ye tamamlanır (arka planda; tampon sınırı: izinlerin günlük limitinin %${bufferRule.ratioPct}'i, ${formatUnits(bufferRule.min, 6)}–${formatUnits(bufferRule.max, 6)})` +
      (b.shareApprovalPct ? ` · pay %${b.shareApprovalPct}'i aşınca onay` : ""),
    `  onaylar: http://127.0.0.1:${port}/approvals (imzalayan: ${local.owner})`,
  ];
} else {
  const master = process.env.MCP_MASTER_KEY;
  if (!master) {
    console.error("MCP_MASTER_KEY yok (32 bayt hex). Barındırılan mod orkestratör anahtarlarını bununla şifreler.");
    process.exit(1);
  }
  const accounts = new AccountService(db.accounts, new AesGcmVault(master));
  const reader: GrantReader = {
    count: () => pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" }),
    grants: async (ids) => {
      const res = await pub.multicall({
        allowFailure: false,
        contracts: ids.map((id) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant" as const, args: [id] as const })),
      });
      return res.map((g) => ({ owner: g.owner, agent: g.agent, parent: g.parent, expiry: g.expiry, revoked: g.revoked }));
    },
  };
  const indexer = new GrantIndexer({ reader, store: db.grants });
  const registry = new TenantRegistry({ env, db, accounts, indexer });
  // OAuth 2.1 yetkilendirme sunucusu (aynı serviste) + giriş yolları. Genel adres MCP_PUBLIC_URL (yayında https).
  const publicUrl = (process.env.MCP_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  if (PRODUCTION) {
    // Yayında yanlış ayarla açılmaktansa hiç açılmamak: OAuth https ister, e-posta gerçekten gitmeli.
    const problems = [
      !publicUrl.startsWith("https://") && "MCP_PUBLIC_URL https olmalı",
      !process.env.RESEND_API_KEY && "RESEND_API_KEY yok (giriş kodları gönderilemez)",
      process.env.MCP_DEV_ACCOUNT_HEADER === "1" && "MCP_DEV_ACCOUNT_HEADER yayında açık olamaz",
      !TRUST_PROXY && "MCP_TRUST_PROXY ayarlı değil (hız sınırları vekilin IP'sine göre çalışır)",
    ].filter(Boolean);
    if (problems.length) {
      console.error(`yayın ayarı hatalı:\n  - ${problems.join("\n  - ")}`);
      process.exit(1);
    }
  }
  // CIMD (istemci belgesini adresinden indirme) kapatılabilir: bazı istemcilerin belgesi veri merkezi IP'lerine
  // bot korumasıyla kapalı (ör. claude.ai, Cloudflare challenge → 403). Kapalıyken meta veride
  // `client_id_metadata_document_supported: false` yazar ve istemciler DCR'ye (/register) geçer.
  const cimdEnabled = (process.env.MCP_CIMD ?? "on") !== "off";
  const cimdFetch = createCimdFetcher({ validRedirect: validRedirectUri });
  const oauth = new OAuthServer({
    store: db.auth, issuer: publicUrl, resource: `${publicUrl}/mcp`,
    ...(cimdEnabled
      ? {
          fetchClientMetadata: (id: string) =>
            cimdFetch(id).catch((e: Error) => {
              console.error(`  [Allotr] CIMD belgesi alınamadı: ${id.slice(0, 200)} → ${e.message}`);
              throw e;
            }),
        }
      : {}),
  });
  const mailer = process.env.RESEND_API_KEY
    ? new ResendMailer({ apiKey: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM ?? "Allotr <giris@allotr.xyz>", log: (line) => console.error(`  [Allotr] ${line}`) })
    : new ConsoleMailer((line) => console.log(`  [Allotr] (geliştirme, e-posta gönderilmedi) ${line}`));
  const google = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? new GoogleLogin({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: `${publicUrl}/login/google/callback` })
    : undefined;
  authSetup = {
    oauth, store: db.auth, accounts, google,
    sessions: new Sessions({ store: db.auth }),
    email: new EmailLogin({ store: db.auth, mailer }),
    siwe: new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => pub.verifyMessage({ address, message, signature }), publicUrl, chainId: chain.id }),
    verifyConnect: (address, message, signature) =>
      pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: chain.id,
    secureCookies: publicUrl.startsWith("https://"),
    clientIp: (c) => {
      // Vekil sunucu arkasında (Fly) bağlantı adresi vekilindir; gerçek istemci adresi vekilin eklediği başlıkta.
      // Başlığa SADECE vekil arkasındaysak güvenilir (MCP_TRUST_PROXY), yoksa herkes uydurabilir.
      if (TRUST_PROXY === "fly") return c.req.header("fly-client-ip") ?? "unknown";
      if (TRUST_PROXY === "xff") return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      try {
        return getConnInfo(c).remote.address ?? "unknown";
      } catch {
        return "unknown";
      }
    },
    log: env.log!,
  };
  const devHeader = process.env.MCP_DEV_ACCOUNT_HEADER === "1";
  const bearer = bearerResolver({ oauth, tenant: (id) => registry.get(id), accountExists: (id) => !!accounts.get(id), devAccountHeader: devHeader });
  // Panel aynı kökenden sunulur; geliştirmede Vite (MCP_EXTRA_ORIGINS, ör. http://localhost:5173) de aynı köken sayılır.
  const origins = [new URL(publicUrl).origin, ...(process.env.MCP_EXTRA_ORIGINS ?? "").split(",").filter(Boolean)];
  authSetup.extraOrigins = origins.slice(1);
  resolver = sessionOrBearer({ bearer, sessions: authSetup.sessions, tenant: (id) => registry.get(id), origins });
  // Yöneticiler (itibar incelemesi): hesap kimlikleri, virgülle. Panelde Yönetim bölümünü sadece bunlar görür.
  const admins = (process.env.MCP_ADMIN_ACCOUNTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  let lastReputation = 0;
  panelSetup = {
    sessions: authSetup.sessions, accounts, oauth, siwe: authSetup.siwe, chainId: chain.id, origins, googleEnabled: !!google,
    globalKv: db.storesFor("_global").kv,
    verifyWallet: (address, action, message, signature) =>
      pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: walletTypes, primaryType: action, message: message as never, signature }),
    // Hesabın izinleri: bağlı cüzdanlardan bu hesabın orkestratörüne verilenler (iptal/süresi dolmuş dahil), zincirdeki kalanla.
    grants: async (id) => {
      await indexer.sync().catch(() => 0);
      const orch = accounts.ensureOrchestrator(id);
      await indexer.refresh(orch, now()).catch(() => 0); // sonradan iptal edilenler "aktif" görünmesin
      const mine = new Set(accounts.wallets(id).map((w) => w.toLowerCase()));
      const rows = db.grants.byAgent(orch).filter((g) => mine.has(g.owner));
      const live = (g: { revoked: boolean; expiry: number }) => !g.revoked && g.expiry >= now();
      const [avail, daily] = await Promise.all([
        Promise.all(rows.map((g) => (live(g) ? env.availableToTopUp(BigInt(g.id)).catch(() => 0n) : Promise.resolve(0n)))),
        Promise.all(rows.map((g) => (live(g) ? env.grantDailyLimit!(BigInt(g.id)).catch(() => 0n) : Promise.resolve(0n)))),
      ]);
      return rows.map((g, i) => ({ id: String(g.id), owner: getAddress(g.owner), expiry: g.expiry, revoked: g.revoked, available: avail[i].toString(), dailyLimit: daily[i].toString() }));
    },
    buffer: (id) => env.balanceOf(accounts.ensureOrchestrator(id)),
    log: env.log!,
    facilitator: facilitatorPanel(),
    ...(sellerDirectory ? { directory: sellerDirectory } : {}),
    ...(reputation ? { reputation } : {}),
    admins,
    notifyAdmins: (subject: string, text: string) => notifyAdmins(subject, text),
  };
  // Yönetici bildirimi: yönetici hesaplarının e-postasına (yoksa sadece günlük).
  const notifyAdmins = (subject: string, text: string) => {
    env.log!(`yönetici bildirimi: ${subject}`);
    for (const id of admins) {
      const to = accounts.get(id)?.email;
      if (to) mailer.send({ to, subject, text: `${text}\n\n${publicUrl}/app/admin` }).catch((err) => env.log!(`yönetici e-postası gönderilemedi: ${(err as Error).message}`));
    }
  };
  flagNotify = (f) => {
    env.log!(`itibar: ${f.kind} ${f.value} bildirildi (${f.accounts} farklı hesaptan kanıtlı makbuzsuz tahsilat, 30 gün)`);
    notifyAdmins(`Allotr: ${f.value} bildirildi`, `${f.kind} ${f.value}: son 30 günde ${f.accounts} farklı hesaptan kanıtlı makbuzsuz tahsilat. Panelde Yönetim bölümünden incele.`);
    // Dizine kayıtlı satıcıysa sahibine de haber ver (itiraz panelden).
    const owner = f.kind === "host" ? sellerDirectory?.store.get(f.value)?.account : undefined;
    const to = owner ? accounts.get(owner)?.email : undefined;
    if (to)
      mailer.send({
        to, subject: `Allotr: ${f.value} hakkında şikâyet bildirimi`,
        text: `${f.value} hakkında son 30 günde ${f.accounts} farklı Allotr hesabından kanıtlı "ödeme alındı ama cevap/makbuz verilmedi" kaydı var. Agent'lar sana ödeme yaparken uyarı görür ya da kullanıcı ayarına göre onay ister / ödemez.\n\nPanelin Satıcı dizini bölümünden kanıtları görebilir ve itiraz edebilirsin: ${publicUrl}/app/sellers/directory`,
      }).catch((err) => env.log!(`satıcı bildirimi gönderilemedi: ${(err as Error).message}`));
  };
  sellerNotify = (e, event) => {
    const to = accounts.get(e.account)?.email;
    env.log!(`satıcı dizini: ${e.domain} ${event === "suspended" ? `askıya alındı (${e.suspendedReason})` : "yeniden doğrulandı"}${to ? "" : " (hesapta e-posta yok, bildirim gönderilmedi)"}`);
    if (!to) return;
    const text = event === "suspended"
      ? `${e.domain} Allotr satıcı dizininde askıya alındı.\n\nSebep: ${e.suspendedReason}\n\nhttps://${e.domain}/.well-known/allotr.json dosyasını düzeltince bir sonraki günlük kontrolde (ya da panelden "yeniden kontrol" ile) askı kalkar.\n${publicUrl}/app/sellers/directory`
      : `${e.domain} Allotr satıcı dizininde yeniden doğrulandı; askı kalktı.`;
    mailer.send({ to, subject: event === "suspended" ? `Allotr: ${e.domain} askıya alındı` : `Allotr: ${e.domain} yeniden doğrulandı`, text }).catch((err) => env.log!(`satıcı dizini e-postası gönderilemedi: ${(err as Error).message}`));
  };
  tick = async () => {
    await indexer.sync().catch((e) => env.log!(`izin dizini hatası: ${(e as Error).message}`));
    for (const r of await registry.tick()) env.log!(`[${r.account}] ${r.line}`);
    db.auth.purge(now()); // süresi dolmuş yetki istekleri, kodlar, oturumlar, jetonlar
    await sellerDirectory?.recheckDue().catch((e) => env.log!(`satıcı dizini kontrol hatası: ${(e as Error).message}`));
    if (reputation && now() - lastReputation >= 600) {
      lastReputation = now();
      try {
        reputation.recompute();
      } catch (e) {
        env.log!(`itibar hesaplama hatası: ${(e as Error).message}`);
      }
    }
  };
  const synced = await indexer.sync();
  const warmed = registry.warm();
  banner = [
    `  mod: barındırılan (çok kullanıcı) · ${accounts.all().length} hesap · ${warmed.length} hesap işi kaldığı için yüklendi`,
    `  izin dizini: ${db.grants.cursor()} izin (${synced} yeni)`,
    `  OAuth: ${publicUrl}/.well-known/oauth-authorization-server · giriş: e-posta (${process.env.RESEND_API_KEY ? "Resend" : "konsola yazılır"}), cüzdan` + (google ? ", Google" : "") + ` · istemci kaydı: DCR${cimdEnabled ? " + CIMD" : " (CIMD kapalı)"}`,
    ...(devHeader ? ["  ⚠️ geliştirme: X-Allotr-Account başlığı da kabul ediliyor"] : []),
  ];
}

// Açılışta ve dakikada bir: uzlaşmamış çekler zincirden uzlaştırılır (süresi dolanlar paya döner ya da harcanmış
// sayılır), boşta kalan görevler kapanır, uzun süre kullanılmayan tampon kullanıcıya iade edilir.
tick().catch((e) => console.error(`  [Allotr] açılış işi hatası: ${(e as Error).message}`));
setInterval(() => tick().catch((e) => console.error(`  [Allotr] periyodik iş hatası: ${(e as Error).message}`)), 60_000).unref();

const app = createMcpApp(resolver, approvalOpts, corsOrigins, MODE === "hosted" ? ["authorization", "x-allotr-account"] : []);
if (authSetup) mountAuth(app, authSetup);
if (panelSetup) {
  mountPanel(app, panelSetup);
  if (sellerDirectory && authSetup) mountPublicDirectory(app, sellerDirectory, { clientIp: authSetup.clientIp ?? (() => "unknown"), ...(reputation ? { reputation } : {}) });
  // Derlenmiş panel (npm run panel:build → apps/web/dist-panel) varsa /app altında sunulur (yayındaki aynı köken).
  const dist = fileURLToPath(new URL("../../web/dist-panel/", import.meta.url));
  if (existsSync(dist)) {
    app.use("/app/*", serveStatic({ root: relative(process.cwd(), dist), rewriteRequestPath: (p) => p.replace(/^\/app/, "") }));
    app.get("/app/*", serveStatic({ path: relative(process.cwd(), `${dist}index.html`) })); // tek sayfa uygulaması: bilinmeyen yollar index.html
    app.get("/app", (c) => c.redirect("/app/", 302));
  }
}
if (MODE === "hosted") {
  // Panel, bütçe hizmetine (relay) aynı kökenden ulaşır: /relay/* → BUDGET_URL. Relay ayrıca dışarı açılmaz.
  // Sadece panelin kullandığı uçlar; gövde ve içerik türü aynen iletilir (imzaları relay doğrular).
  const RELAY_PATHS = new Set(["/spend/grant", "/spend/revoke", "/info"]);
  app.all("/relay/*", async (c) => {
    const path = c.req.path.slice("/relay".length);
    if (!RELAY_PATHS.has(path)) return c.json({ error: "bilinmeyen relay yolu" }, 404);
    const r = await fetch(`${BUDGET}${path}`, {
      method: c.req.method,
      headers: { "content-type": c.req.header("content-type") ?? "application/json" },
      ...(c.req.method === "GET" ? {} : { body: await c.req.text() }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => null);
    if (!r) return c.json({ error: "bütçe hizmetine ulaşılamadı" }, 502);
    return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
  });
}

// Disk izleme: veritabanının durduğu birim (yayında /data). Eşik MCP_DISK_WARN_PCT (varsayılan 70).
const dbDir = dirname(dbPath);
const disk = dbPath === ":memory:" ? undefined : createDiskMonitor({ path: dbDir, warnPct: Number(process.env.MCP_DISK_WARN_PCT ?? 70), log: env.log! });
disk?.start();

// Makine dışı yedek: R2_* + MCP_OFFSITE_PUBLIC_KEY verilince (offsite.ts). Yerel yedek (MCP_BACKUP_DIR) şart.
// Ayar hatası (eksik/yanlış değer) servisi DURDURMAZ: makine dışı yedek kapatılır, günlüğe uyarı yazılır ve sebep
// /health'te görünür. Yoksa tek bir yanlış secret MCP'yi açılışta çökertip sürekli yeniden başlatırdı (ödeme ve
// panel de kapanırdı); yedek kaybı ise birkaç saatlik, yerel yedekler sürer.
let offsiteDisabled: string | undefined;
const offsite = (() => {
  try {
    const cfg = offsiteConfigFromEnv(process.env);
    if (!cfg) return undefined;
    if (!process.env.MCP_BACKUP_DIR) throw new Error("MCP_BACKUP_DIR gerekli");
    const last = Number(db.storesFor("_global").kv.get("offsite", "last-at") ?? 0);
    return createOffsiteUploader(cfg, last ? { lastAt: new Date(last) } : {});
  } catch (e) {
    offsiteDisabled = (e as Error).message.slice(0, 200);
    env.log!(`⚠ makine dışı yedek KAPALI (ayar hatası): ${offsiteDisabled}`);
    return undefined;
  }
})();

// Yedek: MCP_BACKUP_DIR verilirse her MCP_BACKUP_HOURS saatte bir (varsayılan 6), gzip'li; en yeni MCP_BACKUP_KEEP kopya
// (varsayılan 28) ve toplamı diskin MCP_BACKUP_MAX_PCT'si (varsayılan 40) kadar; en yeni 4 kopya her durumda kalır.
if (process.env.MCP_BACKUP_DIR) {
  const backupDir = process.env.MCP_BACKUP_DIR;
  const maxPct = Number(process.env.MCP_BACKUP_MAX_PCT ?? 40);
  scheduleBackups({
    backup: db.backup, dir: backupDir, keep: Number(process.env.MCP_BACKUP_KEEP ?? 28),
    maxBytes: () => {
      try {
        return Math.floor((diskUsage(dbDir).total * maxPct) / 100);
      } catch {
        return undefined; // ölçülemezse sadece sayı sınırı
      }
    },
    everySeconds: Number(process.env.MCP_BACKUP_HOURS ?? 6) * 3600, log: env.log!,
    // Makine dışı kopya (R2): yerel yedekten sonra, son gönderimden MCP_OFFSITE_HOURS (varsayılan 24) geçtiyse.
    // Başarısızsa bir sonraki yerel yedekte (6 sa) yeniden denenir. Son gönderim zamanı kalıcı (yeniden başlatmada
    // tekrar tekrar göndermesin).
    ...(offsite && {
      after: async (path: string) => {
        const kv = db.storesFor("_global").kv;
        const last = Number(kv.get("offsite", "last-at") ?? 0);
        if (Date.now() - last < Number(process.env.MCP_OFFSITE_HOURS ?? 24) * 3600_000) return;
        try {
          const object = await offsite.upload(path);
          kv.set("offsite", "last-at", String(Date.now()));
          env.log!(`makine dışı yedek gönderildi: ${object}`);
        } catch (e) {
          env.log!(`⚠ makine dışı yedek gönderilemedi (sonraki yedekte yeniden denenecek): ${(e as Error).message}`);
        }
      },
    }),
  });
}

// Teşhis için erişim günlüğü (varsayılan kapalı): MCP_ACCESS_LOG=1 ise her istek (sağlık ve panel dosyaları hariç) yol,
// durum ve istemci adıyla yazılır. Sorgu dizgisi yazılmaz (kod/state içerebilir). claude.ai bağlantı sorununu bununla bulduk.
const accessLog = process.env.MCP_ACCESS_LOG === "1";
// facilitator.allotr.xyz (FACILITATOR_PUBLIC_HOST) → içerideki facilitator (FACILITATOR_INTERNAL_URL): bkz. facilitator-proxy.ts
const facProxy = process.env.FACILITATOR_PUBLIC_HOST
  ? facilitatorProxy({
      host: process.env.FACILITATOR_PUBLIC_HOST,
      target: process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020",
      clientIp: (req) => {
        if (TRUST_PROXY === "fly") return req.headers.get("fly-client-ip") ?? "unknown";
        if (TRUST_PROXY === "xff") return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
        return "direct"; // vekilsiz (yerel): tüm istemciler tek IP sayılır
      },
    })
  : null;
const fetchWithLog: typeof app.fetch = async (req, ...rest) => {
  const proxied = facProxy?.(req);
  if (proxied) return proxied;
  // /health'e disk durumu eklenir; `ok` değişmez (dolu disk yeniden başlatmayla düzelmez, Fly makineyi döndürmesin).
  if (disk && req.method === "GET" && new URL(req.url).pathname === "/health")
    return Response.json({ ok: true, disk: disk.status(), ...(offsite ? { offsiteBackup: offsite.status() } : offsiteDisabled ? { offsiteBackup: { disabled: offsiteDisabled } } : {}) });
  const res = await app.fetch(req, ...rest);
  if (accessLog) {
    const u = new URL(req.url);
    if (u.pathname !== "/health" && !u.pathname.startsWith("/app/assets"))
      console.log(`  [erişim] ${req.method} ${u.pathname} → ${res.status} · ua=${(req.headers.get("user-agent") ?? "-").slice(0, 80)} · bearer=${req.headers.get("authorization") ? "var" : "yok"}`);
  }
  return res;
};
const server = serve({ fetch: fetchWithLog, port, hostname: HOST }, () => {
  console.log(`\nAllotr MCP sunucusu → http://${HOST}:${port}/mcp`);
  for (const line of banner) console.log(line);
  console.log(`  veritabanı: ${dbPath}`);
  console.log(`  ücretli API: ${API}`);
  // Barındırılan modda istemcilerin bağlanacağı adres dışarıya açık adrestir (MCP_PUBLIC_URL), iç adres değil.
  const connectUrl = MODE === "hosted" && process.env.MCP_PUBLIC_URL ? process.env.MCP_PUBLIC_URL.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;
  console.log(`  Claude Code: claude mcp add --transport http allotr ${connectUrl}/mcp\n`);
});

// Düzgün kapanma (Fly yeniden dağıtımda SIGTERM gönderir): yeni bağlantı alma, süren istekleri bitir, veritabanını kapat.
// Uzlaşmamış çekler zaten kalıcı; açılışta zincirden uzlaştırılır.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`  [Allotr] ${sig}: kapanıyor…`);
    const force = setTimeout(() => process.exit(0), 10_000);
    force.unref();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });

// Önceki sürümün JSON dosyalarını (ayarlar, izin kredisi) bir kereliğine veritabanına taşır; dosya ".migrated" olur.
function migrateJsonFiles(kv: KvStore) {
  const move = (name: string, ns: string, toValue: (v: unknown) => string) => {
    const file = new URL(name, dataDir);
    if (!existsSync(file)) return;
    const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [key, v] of Object.entries(all)) if (kv.get(ns, key) === undefined) kv.set(ns, key, toValue(v));
    renameSync(file, new URL(`${name}.migrated`, dataDir));
    console.log(`  [Allotr] ${name} veritabanına taşındı`);
  };
  move("mcp-credit.json", "credit", (v) => String(v));
  move("mcp-settings.json", "settings", (v) => JSON.stringify(v));
}
