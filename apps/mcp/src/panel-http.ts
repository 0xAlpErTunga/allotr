// Panel API'si (barındırılan mod): tarayıcı oturumuyla (çerez) çalışır; panel MCP servisiyle AYNI kökenden sunulur.
//
//   GET  /api/me                 hesap, bağlı cüzdanlar, orkestratör adresi, izinler (zincirdeki kalanlarıyla), CSRF jetonu
//   POST /api/wallets            yeni cüzdan: yeni cüzdanın SIWE imzası + (hesapta cüzdan varsa) bağlı bir cüzdanın
//                                EIP-712 `LinkWallet` onayı
//   POST /api/wallets/remove     cüzdan çıkarma: bağlı bir cüzdanın `UnlinkWallet` imzası
//   POST /api/wallets/order      kaynak sırası: bağlı bir cüzdanın `WalletOrder` imzası (son tarih artan → tekrar oynatma yok)
//   GET  /api/apps               bağlı uygulamalar (OAuth istemcileri)
//   POST /api/apps/revoke        bağlantıyı kes (tüm jetonları iptal)
//   POST /api/apps/prune         aynı aracın eski kayıtlarını kes (her gruptan en yenisi kalır)
//   /api/facilitator/*           barındırılan facilitator bölümü (facilitator-panel.ts; ayarlıysa)
//   /api/sellers/*               doğrulanmış satıcı dizini (directory-panel.ts; ayarlıysa)
// Oturumlu POST'lar `x-csrf-token` ister ve kökeni kontrol eder.
//
// Neden cüzdan çıkarma da imza istiyor (tasarımda "serbest" denmişti): e-postayı ele geçiren biri tüm cüzdanları
// çıkarıp kendi cüzdanını "ilk cüzdan" olarak bağlayabilir, sonra büyük ödemeleri kendisi onaylayıp harcama
// cüzdanındaki tamponu harcatabilirdi. İmza zorunluluğuyla e-posta tek başına para hareketine yol açamaz.

import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { decisionDomain } from "./approvals.ts";
import { SESSION_COOKIE } from "./oauth-http.ts";
import { UnauthorizedError, type TenantView } from "./server.ts";
import type { Sessions } from "./login.ts";
import type { AccountService } from "./accounts.ts";
import type { OAuthServer } from "./oauth.ts";
import type { SiweService } from "./siwe.ts";
import type { KvStore } from "./store.ts";
import { AccountError } from "./sqlite.ts";
import { SiweError } from "./siwe.ts";
import { mountFacilitatorPanel, type FacilitatorPanelOptions } from "./facilitator-panel.ts";
import { mountDirectoryPanel, mountReputationPanel } from "./directory-panel.ts";
import type { SellerDirectory } from "./directory.ts";
import type { Reputation } from "./reputation.ts";

export const walletTypes = {
  LinkWallet: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }],
  UnlinkWallet: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }],
  WalletOrder: [{ name: "account", type: "string" }, { name: "order", type: "string" }, { name: "deadline", type: "uint256" }],
  // Facilitator bölümü (facilitator-panel.ts)
  CreateApiKey: [{ name: "account", type: "string" }, { name: "name", type: "string" }, { name: "deadline", type: "uint256" }],
  RevokeApiKey: [{ name: "account", type: "string" }, { name: "keyId", type: "string" }, { name: "deadline", type: "uint256" }],
  AddPayTo: [{ name: "account", type: "string" }, { name: "address", type: "address" }, { name: "deadline", type: "uint256" }],
  RemovePayTo: [{ name: "account", type: "string" }, { name: "address", type: "address" }, { name: "deadline", type: "uint256" }],
  // Web kancası adresi ekleme/silme: bildirimlerin gideceği yer cüzdan imzasıyla değişir (e-postayı ele geçiren biri
  // satıcının bildirimlerini kendi sunucusuna yönlendiremesin).
  AddWebhook: [{ name: "account", type: "string" }, { name: "url", type: "string" }, { name: "events", type: "string" }, { name: "deadline", type: "uint256" }],
  RemoveWebhook: [{ name: "account", type: "string" }, { name: "webhookId", type: "string" }, { name: "deadline", type: "uint256" }],
  // Yönetim (itibar, T4): bildirimi kaldırma/sürdürme kararı yöneticinin bağlı cüzdanıyla imzalanır.
  ReviewReport: [
    { name: "account", type: "string" }, { name: "kind", type: "string" }, { name: "value", type: "string" },
    { name: "decision", type: "string" }, { name: "note", type: "string" }, { name: "deadline", type: "uint256" },
  ],
} as const;
export type WalletAction = keyof typeof walletTypes;
export type WalletActionVerifier = (signer: Address, action: WalletAction, message: Record<string, unknown>, signature: Hex) => Promise<boolean>;

// available: zincirde şu an doldurulabilir (günlük/toplam kalan); dailyLimit: dönemsel limit güne çevrilmiş (iptal/süresi dolmuşsa 0).
export type GrantView = { id: string; owner: Address; expiry: number; revoked: boolean; available: string; dailyLimit: string };

export type PanelOptions = {
  sessions: Sessions;
  accounts: AccountService;
  oauth: OAuthServer;
  siwe: SiweService;
  verifyWallet: WalletActionVerifier;
  chainId: number;
  globalKv: KvStore; // kaynak sırası imzalarının son tarihleri (tekrar oynatma koruması)
  grants: (account: string) => Promise<GrantView[]>;
  buffer?: (account: string) => Promise<bigint>; // agent'ın harcama cüzdanındaki USDC (panel genel bakışı)
  origins: string[]; // aynı kökten sayılan kökenler
  googleEnabled?: boolean;
  facilitator?: FacilitatorPanelOptions; // barındırılan facilitator bölümü (yoksa /api/facilitator 404)
  directory?: SellerDirectory; // satıcı dizini bölümü (yoksa /api/sellers 404)
  reputation?: Reputation; // ortak itibar: itiraz ve yönetim uçları (directory ile birlikte)
  admins?: string[]; // yönetici hesap kimlikleri (MCP_ADMIN_ACCOUNTS); yönetim uçları sadece bunlara
  notifyAdmins?: (subject: string, text: string) => void;
  now?: () => number;
  log?: (line: string) => void;
};

class PanelError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const walletOrderString = (addresses: string[]) => addresses.map((a) => a.toLowerCase()).join(",");

function cookieFromHeader(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/**
 * Onay/ayar/geçmiş uçları için: önce Bearer (MCP istemcisi), yoksa panel oturumu (çerez). Çerezle gelen
 * değiştirici isteklerde (POST) CSRF jetonu ve köken zorunlu.
 */
export function sessionOrBearer(o: { bearer: (req: Request) => TenantView; sessions: Sessions; tenant: (account: string) => TenantView; origins: string[] }) {
  const origins = new Set(o.origins);
  return (req: Request): TenantView => {
    if (req.headers.get("authorization")) return o.bearer(req);
    const s = o.sessions.get(cookieFromHeader(req.headers.get("cookie"), SESSION_COOKIE));
    if (!s) return o.bearer(req); // ikisi de yok → Bearer'ın 401'i (WWW-Authenticate ile)
    if (req.method !== "GET" && req.method !== "HEAD") {
      const ori = req.headers.get("origin");
      if (ori && !origins.has(ori)) throw new UnauthorizedError("izin verilmeyen köken");
      if (req.headers.get("x-csrf-token") !== s.csrf) throw new UnauthorizedError("CSRF jetonu geçersiz");
    }
    return o.tenant(s.account);
  };
}

export function mountPanel(app: Hono<any>, o: PanelOptions) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? (() => {});
  const origins = new Set(o.origins);

  const session = (c: Context, mutating: boolean) => {
    const s = o.sessions.get(getCookie(c, SESSION_COOKIE));
    if (!s) throw new PanelError("giriş yapmalısın", 401);
    if (mutating) {
      const ori = c.req.header("origin");
      if (ori && !origins.has(ori)) throw new PanelError("izin verilmeyen köken", 403);
      if (!(c.req.header("content-type") ?? "").startsWith("application/json")) throw new PanelError("gövde JSON olmalı", 415);
      if (c.req.header("x-csrf-token") !== s.csrf) throw new PanelError("CSRF jetonu geçersiz", 403);
    }
    return s;
  };
  const body = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const fail = (c: Context, e: unknown) => {
    if (e instanceof PanelError) return c.json({ error: e.message }, e.status as 400);
    if (e instanceof AccountError || e instanceof SiweError) return c.json({ error: e.message }, 400);
    log(`panel hatası: ${(e as Error).message}`);
    return c.json({ error: "beklenmeyen hata" }, 500);
  };
  const deadlineOf = (v: unknown) => {
    if (typeof v !== "string" || !/^\d{1,12}$/.test(v)) throw new PanelError("deadline (dizgi) gerekli");
    const d = BigInt(v);
    if (d < BigInt(now()) || d > BigInt(now() + 3600)) throw new PanelError("imzanın süresi geçersiz (en fazla 1 saat)");
    return d;
  };
  /** İmzayı atanın hesaba bağlı bir cüzdan olduğunu doğrular; imzalayan adresi döner. */
  const linkedSigner = async (account: string, action: WalletAction, message: Record<string, unknown>, signer: unknown, signature: unknown) => {
    if (typeof signer !== "string" || !isAddress(signer, { strict: false }) || !isHex(signature)) throw new PanelError("signer ve signature gerekli");
    const a = getAddress(signer);
    if (!o.accounts.wallets(account).includes(a)) throw new PanelError("imzalayan cüzdan bu hesaba bağlı değil");
    if (!(await o.verifyWallet(a, action, message, signature as Hex).catch(() => false))) throw new PanelError("imza doğrulanamadı");
    return a;
  };

  // Oturumsuz: panelin giriş ekranında hangi yolların açık olduğu.
  app.get("/api/config", (c) => c.json({ google: !!o.googleEnabled }));

  app.get("/api/me", async (c) => {
    try {
      const s = session(c, false);
      const acc = o.accounts.get(s.account);
      if (!acc) throw new PanelError("hesap bulunamadı", 401);
      c.header("Cache-Control", "no-store");
      return c.json({
        account: acc.id,
        email: acc.email ?? null,
        google: !!acc.googleSub,
        wallets: o.accounts.wallets(acc.id),
        orchestrator: o.accounts.ensureOrchestrator(acc.id),
        grants: await o.grants(acc.id),
        buffer: o.buffer ? (await o.buffer(acc.id).catch(() => null))?.toString() ?? null : null,
        csrf: s.csrf,
        chainId: o.chainId,
        domain: decisionDomain(o.chainId),
        types: walletTypes,
        admin: !!o.reputation && (o.admins ?? []).includes(acc.id),
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.message !== "string" || !isHex(b.signature)) throw new PanelError("yeni cüzdanın SIWE imzası gerekli (message, signature)");
      const wallet = await o.siwe.verify(b.message, b.signature as Hex); // yeni cüzdanın sahipliği
      let approver: Address | undefined;
      if (o.accounts.wallets(s.account).length) {
        const a = (b.approval ?? {}) as Record<string, unknown>;
        const deadline = deadlineOf(a.deadline);
        approver = await linkedSigner(s.account, "LinkWallet", { account: s.account, wallet, deadline }, a.signer, a.signature);
      }
      o.accounts.linkWallet(s.account, wallet, approver);
      log(`cüzdan bağlandı: ${wallet} → hesap ${s.account}${approver ? ` (onaylayan ${approver})` : ""}`);
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets/remove", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.wallet !== "string" || !isAddress(b.wallet, { strict: false })) throw new PanelError("wallet gerekli");
      const wallet = getAddress(b.wallet);
      const deadline = deadlineOf(b.deadline);
      const signer = await linkedSigner(s.account, "UnlinkWallet", { account: s.account, wallet, deadline }, b.signer, b.signature);
      if (!o.accounts.unlinkWallet(s.account, wallet)) throw new PanelError("bu cüzdan hesaba bağlı değil");
      log(`cüzdan çıkarıldı: ${wallet} ← hesap ${s.account} (imzalayan ${signer})`);
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets/order", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (!Array.isArray(b.order) || !b.order.every((x) => typeof x === "string" && isAddress(x, { strict: false }))) throw new PanelError("order: adres dizisi");
      const order = (b.order as string[]).map((x) => getAddress(x));
      const deadline = deadlineOf(b.deadline);
      const key = `order-deadline:${s.account}`;
      if (deadline <= BigInt(o.globalKv.get("panel", key) ?? "0")) throw new PanelError("bu imza eski (daha yeni bir sıra kaydedilmiş)");
      await linkedSigner(s.account, "WalletOrder", { account: s.account, order: walletOrderString(order), deadline }, b.signer, b.signature);
      o.accounts.setWalletOrder(s.account, order);
      o.globalKv.set("panel", key, deadline.toString());
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get("/api/apps", (c) => {
    try {
      const s = session(c, false);
      return c.json({ apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Aynı aracın eski kayıtlarını kes (her gruptan en son kullanılan kalır). Bağlantı kesmek para hareketi değil: imza istemez.
  app.post("/api/apps/prune", async (c) => {
    try {
      const s = session(c, true);
      const n = o.oauth.pruneDuplicates(s.account);
      if (n) log(`yinelenen bağlantılar kesildi: ${n} ← hesap ${s.account}`);
      return c.json({ removed: n, apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/apps/revoke", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.clientId !== "string" || !b.clientId) throw new PanelError("clientId gerekli");
      o.oauth.disconnect(s.account, b.clientId);
      log(`bağlantı kesildi: ${b.clientId} ← hesap ${s.account}`);
      return c.json({ apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  if (o.facilitator)
    mountFacilitatorPanel(app, {
      session, body, fail, deadlineOf, linkedSigner, now, log,
      wallets: (account) => o.accounts.wallets(account),
      error: (message, status) => new PanelError(message, status),
    }, o.facilitator);

  if (o.directory) {
    const helpers = {
      session, body, fail, now, log, deadlineOf, linkedSigner,
      wallets: (account: string) => o.accounts.wallets(account),
      error: (message: string, status?: number) => new PanelError(message, status),
      chainDomain: decisionDomain(o.chainId),
      isAdmin: (account: string) => (o.admins ?? []).includes(account),
      ...(o.notifyAdmins ? { notifyAdmins: o.notifyAdmins } : {}),
    };
    mountDirectoryPanel(app, helpers, o.directory, o.reputation);
    if (o.reputation) mountReputationPanel(app, helpers, o.directory, o.reputation);
  }
}
