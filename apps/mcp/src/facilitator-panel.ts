// Panelin "Facilitator" bölümü (barındırılan facilitator: docs/design/hosted-facilitator.md, aşama F3).
//
//   GET  /api/facilitator                 adres, tarife, API anahtarları, izinli payTo, ücret izinleri (zincirdeki
//                                         çekilebilir tutarla), borç / eşik / tavan, son ücretler ve çekimler
//   POST /api/facilitator/keys            yeni API anahtarı: bağlı bir cüzdanın `CreateApiKey` imzası. Anahtar BİR KEZ
//                                         döner. İzinli payTo listesi boşsa hesabın bağlı cüzdanları eklenir.
//   POST /api/facilitator/keys/revoke     `RevokeApiKey` imzası
//   POST /api/facilitator/pay-to          izinli payTo ekle: `AddPayTo` imzası
//   POST /api/facilitator/pay-to/remove   `RemovePayTo` imzası
//   POST /api/facilitator/fee-grants      ücret iznini hesaba bağla. İmza istemez: iznin kendisi sahibinin imzasıyla
//                                         verildi; sunucu zincirden okur ve sahibin bu hesaba bağlı bir cüzdan, agent'ın
//                                         ücret toplayıcı, token'ın USDC olduğunu doğrular (başkasının iznini kendi borcuna
//                                         yazdıramaz; bir izin tek hesaba bağlanır).
// Defter (BillingStore) barındırılan hesap veritabanıyla aynı dosyada; facilitator süreci aynı tabloları okur.

import type { Context, Hono } from "hono";
import { getAddress, isAddress, type Address } from "viem";
import { DEFAULT_FEE_POLICY, type BillingStore, type Credit, type FeeGrantChain } from "@allotr/facilitator-app/billing";
import type { WalletAction } from "./panel-http.ts";

export type FacilitatorPanelOptions = {
  store: BillingStore;
  reader: FeeGrantChain;
  credit: Credit;
  url: string; // satıcının sunucusuna yazacağı facilitator adresi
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


