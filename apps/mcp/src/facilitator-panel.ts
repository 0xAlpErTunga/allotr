// Panelin "Facilitator" bölümü (barındırılan facilitator: docs/design/hosted-facilitator.md, aşama F3).
//
//   GET  /api/facilitator                 adres, tarife, API anahtarları, izinli payTo, ücret izinleri (zincirdeki
//                                         çekilebilir tutarla), borç / eşik / tavan, son ücretler ve çekimler
//   POST /api/facilitator/keys            yeni API anahtarı: bağlı bir cüzdanın `CreateApiKey` imzası. Anahtar BİR KEZ
//                                         döner. İzinli payTo listesi boşsa hesabın bağlı cüzdanları eklenir.
//   POST /api/facilitator/keys/revoke     `RevokeApiKey` imzası
//   POST /api/facilitator/pay-to          izinli payTo ekle: `AddPayTo` imzası
//   POST /api/facilitator/pay-to/remove   `RemovePayTo` imzası
//   POST /api/facilitator/webhooks        web kancası adresi ekle: `AddWebhook` imzası (adres + olaylar). İmza sırrı
//                                         (whsec_…) BİR KEZ döner, şifreli saklanır. Hesap başına en fazla 5 adres.
//   POST /api/facilitator/webhooks/remove `RemoveWebhook` imzası
//   POST /api/facilitator/webhooks/test   deneme bildirimi (ping) — oturum yeter (adres değişmez)
//   POST /api/facilitator/webhooks/enable kendiliğinden kapanmış adresi yeniden aç — oturum yeter (adres değişmez)
//   POST /api/facilitator/fee-grants      ücret iznini hesaba bağla. İmza istemez: iznin kendisi sahibinin imzasıyla
//                                         verildi; sunucu zincirden okur ve sahibin bu hesaba bağlı bir cüzdan, agent'ın
//                                         ücret toplayıcı, token'ın USDC olduğunu doğrular (başkasının iznini kendi borcuna
//                                         yazdıramaz; bir izin tek hesaba bağlanır).
// Defter (BillingStore) barındırılan hesap veritabanıyla aynı dosyada; facilitator süreci aynı tabloları okur.

import type { Context, Hono } from "hono";
import { getAddress, isAddress, type Address } from "viem";
import {
  DEFAULT_FEE_POLICY, MAX_WEBHOOKS_PER_ACCOUNT, WEBHOOK_EVENTS, newWebhookId, newWebhookSecret, webhookUrlProblem,
  type BillingStore, type Credit, type FeeGrantChain, type WebhookCipher,
} from "@allotr/facilitator-app/billing";
import { randomBytes } from "node:crypto";
import { NETWORK } from "@allotr/shared";
import type { WalletAction } from "./panel-http.ts";

export type FacilitatorPanelOptions = {
  store: BillingStore;
  reader: FeeGrantChain;
  credit: Credit;
  url: string; // satıcının sunucusuna yazacağı facilitator adresi
  webhookCipher?: WebhookCipher; // FACILITATOR_WEBHOOK_KEY; yoksa web kancaları kapalı
};

/** Panel çekirdeğinin yardımcıları (panel-http.ts → mountPanel). */
export type PanelHelpers = {
  session: (c: Context, mutating: boolean) => { account: string };
  body: (c: Context) => Promise<Record<string, unknown>>;
  fail: (c: Context, e: unknown) => Response;
  deadlineOf: (v: unknown) => bigint;
  linkedSigner: (account: string, action: WalletAction, message: Record<string, unknown>, signer: unknown, signature: unknown) => Promise<Address>;
  wallets: (account: string) => Address[];
  error: (message: string, status?: number) => Error;
  now: () => number;
  log: (line: string) => void;
};

export function mountFacilitatorPanel(app: Hono<any>, h: PanelHelpers, f: FacilitatorPanelOptions) {
  const addressOf = (v: unknown) => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) throw h.error("geçerli bir adres gerekli");
    return getAddress(v);
  };

  app.get("/api/facilitator", async (c) => {
    try {
      const { account } = h.session(c, false);
      const caps = await f.credit.capacities(account).catch(() => null); // zincir okunamazsa bölüm yine açılır
      const debt = f.store.debt(account);
      const collections = f.store.listCollections(account, 200);
      const status = new Map(collections.map((x) => [x.id, x.status]));
      c.header("Cache-Control", "no-store");
      return c.json({
        url: f.url,
        collector: f.reader.collector,
        pricing: { multiplier: DEFAULT_FEE_POLICY.multiplierBps / 10_000, minFee: DEFAULT_FEE_POLICY.min.toString() },
        keys: f.store.listKeys(account),
        payTo: f.store.listPayTo(account),
        feeGrants: f.store.listFeeGrants(account).map((g) => ({
          grantId: g.grantId.toString(), owner: g.owner,
          collectable: caps?.find((x) => x.grant.grantId === g.grantId)?.cap.toString() ?? null,
        })),
        debt: { computed: debt.computed.toString(), uncomputed: debt.uncomputed },
        threshold: f.credit.threshold().toString(),
        cap: f.credit.debtCap(account).toString(),
        trusted: f.credit.trusted(account),
        charges: f.store.listCharges(account, 50).map((x) => ({
          txHash: x.txHash, payer: x.payer, payTo: x.payTo, amount: x.amount, fee: x.fee ?? null, createdAt: x.createdAt,
          paid: x.collectionId ? status.get(x.collectionId) === "success" : false,
        })),
        collections: collections.slice(0, 20).map((x) => ({
          id: x.id, grantId: x.grantId.toString(), amount: x.amount.toString(), status: x.status, txHash: x.txHash ?? null, createdAt: x.createdAt,
        })),
        webhooks: f.webhookCipher
          ? {
              events: WEBHOOK_EVENTS,
              endpoints: f.store.listWebhooks(account).map((w) => ({
                id: w.id, url: w.url, events: w.events, createdAt: w.createdAt, disabledAt: w.disabledAt ?? null, failingSince: w.failingSince ?? null,
              })),
              deliveries: f.store.listDeliveries(account, 30),
            }
          : null,
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/keys", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 64) throw h.error("anahtar adı gerekli (en fazla 64 karakter)");
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "CreateApiKey", { account, name: b.name, deadline }, b.signer, b.signature);
      const { key, secret } = f.store.createKey(account, b.name.trim());
      // İlk kurulum kolaylığı: izinli payTo boşsa hesabın bağlı (imzayla doğrulanmış) cüzdanları eklenir.
      if (!f.store.listPayTo(account).length) for (const w of h.wallets(account)) f.store.addPayTo(account, w);
      h.log(`facilitator anahtarı ${key.id} oluşturuldu ← hesap ${account} (imzalayan ${signer})`);
      return c.json({ key, secret });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/keys/revoke", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.keyId !== "string" || !/^key_[0-9a-f]{16}$/.test(b.keyId)) throw h.error("keyId gerekli");
      const deadline = h.deadlineOf(b.deadline);
      await h.linkedSigner(account, "RevokeApiKey", { account, keyId: b.keyId, deadline }, b.signer, b.signature);
      if (!f.store.revokeKey(account, b.keyId)) throw h.error("anahtar bulunamadı ya da zaten iptal");
      h.log(`facilitator anahtarı ${b.keyId} iptal edildi ← hesap ${account}`);
      return c.json({ keys: f.store.listKeys(account) });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  for (const [path, action] of [["/api/facilitator/pay-to", "AddPayTo"], ["/api/facilitator/pay-to/remove", "RemovePayTo"]] as const) {
    app.post(path, async (c) => {
      try {
        const { account } = h.session(c, true);
        const b = await h.body(c);
        const address = addressOf(b.address);
        const deadline = h.deadlineOf(b.deadline);
        await h.linkedSigner(account, action, { account, address, deadline }, b.signer, b.signature);
        if (action === "AddPayTo") f.store.addPayTo(account, address);
        else if (!f.store.removePayTo(account, address)) throw h.error("bu adres listede değil");
        h.log(`facilitator payTo ${action === "AddPayTo" ? "+" : "−"} ${address} ← hesap ${account}`);
        return c.json({ payTo: f.store.listPayTo(account) });
      } catch (e) {
        return h.fail(c, e);
      }
    });
  }

  // ── Web kancaları ──────────────────────────────────────────────────────
  const webhookOf = (account: string, v: unknown) => {
    if (typeof v !== "string" || !/^wh_[0-9a-f]{16}$/.test(v)) throw h.error("webhookId gerekli");
    const w = f.store.getWebhook(v);
    if (!w || w.account !== account) throw h.error("web kancası bulunamadı", 404);
    return w;
  };
  const cipherOf = () => {
    if (!f.webhookCipher) throw h.error("web kancaları bu sunucuda kapalı", 404);
    return f.webhookCipher;
  };

  app.post("/api/facilitator/webhooks", async (c) => {
    try {
      const cipher = cipherOf();
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.url !== "string") throw h.error("url gerekli");
      const problem = webhookUrlProblem(b.url);
      if (problem) throw h.error(`web kancası adresi: ${problem}`);
      if (typeof b.events !== "string") throw h.error("events gerekli (virgülle ayrılmış)");
      const events = b.events.split(",").filter(Boolean);
      if (!events.length || new Set(events).size !== events.length || !events.every((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e)))
        throw h.error(`events şunlardan biri ya da birkaçı olmalı: ${WEBHOOK_EVENTS.join(", ")}`);
      if (f.store.listWebhooks(account).length >= MAX_WEBHOOKS_PER_ACCOUNT) throw h.error(`en fazla ${MAX_WEBHOOKS_PER_ACCOUNT} web kancası adresi`);
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "AddWebhook", { account, url: b.url, events: b.events, deadline }, b.signer, b.signature);
      const id = newWebhookId();
      const secret = newWebhookSecret();
      f.store.addWebhook({ id, account, url: b.url, events, secretEnc: cipher.encrypt(secret, id, account), createdAt: h.now() });
      h.log(`facilitator web kancası ${id} → ${new URL(b.url).host} ← hesap ${account} (imzalayan ${signer})`);
      return c.json({ id, secret });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/remove", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const w = webhookOf(account, b.webhookId);
      const deadline = h.deadlineOf(b.deadline);
      await h.linkedSigner(account, "RemoveWebhook", { account, webhookId: w.id, deadline }, b.signer, b.signature);
      f.store.removeWebhook(account, w.id);
      h.log(`facilitator web kancası ${w.id} silindi ← hesap ${account}`);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/test", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      const w = webhookOf(account, (await h.body(c)).webhookId);
      if (w.disabledAt) throw h.error("adres kapalı; önce yeniden aç");
      // Olay kutusuna yazılır; facilitator'ın teslim işi birkaç saniye içinde gönderir.
      const id = `evt_${randomBytes(12).toString("hex")}`;
      const body = JSON.stringify({ id, type: "ping", created: h.now(), network: NETWORK, data: { message: "Allotr web kancası denemesi" } }); // facilitator olaylarıyla aynı biçim
      f.store.enqueueEvent({ id, account, type: "ping", body }, w.id);
      return c.json({ eventId: id });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/enable", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      const w = webhookOf(account, (await h.body(c)).webhookId);
      f.store.enableWebhook(account, w.id);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/fee-grants", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.grantId !== "string" || !/^[1-9][0-9]{0,30}$/.test(b.grantId)) throw h.error("grantId gerekli");
      const id = BigInt(b.grantId);
      const g = await f.reader.grant(id);
      if (!g) throw h.error(`#${id} zincirde yok`);
      if (getAddress(g.agent) !== getAddress(f.reader.collector)) throw h.error(`#${id} ücret toplayıcıya verilmemiş`);
      if (getAddress(g.token) !== getAddress(f.reader.usdc)) throw h.error(`#${id} USDC izni değil`);
      if (g.revoked || g.expiry < h.now()) throw h.error(`#${id} iptal edilmiş ya da süresi dolmuş`);
      if (!h.wallets(account).includes(getAddress(g.owner))) throw h.error(`#${id} izninin sahibi (${g.owner}) bu hesaba bağlı bir cüzdan değil`);
      if (!f.store.addFeeGrant(account, id, getAddress(g.owner))) throw h.error(`#${id} başka bir hesaba bağlı`, 409);
      f.credit.invalidate(account);
      h.log(`facilitator ücret izni #${id} (sahibi ${g.owner}) → hesap ${account}`);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });
}


