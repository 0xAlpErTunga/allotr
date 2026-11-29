// Satıcı dizini HTTP uçları (barındırılan mod).
//
// Panel (oturum + CSRF; panel-http.ts → mountPanel):
//   GET  /api/sellers          hesabın alan adları + allotr.json örneği + imza türleri
//   POST /api/sellers          başvuru/güncelleme { domain, proofs: [{ address, deadline, signature }] }: allotr.json okunur,
//                              her payTo'nun EIP-712 `VerifySeller` imzası doğrulanır. Hesabın kendi cüzdanı olmayan
//                              payTo'lar da olur (imzayı o adresin cüzdanı atar); bağlı cüzdan imzası istenmez: dizin para
//                              hareketi ettirmez, kimlik kanıtı payTo imzası + dosyadır.
//   POST /api/sellers/remove   { domain } (oturum yeter: kaldırmak sadece listeden çıkarır)
//   POST /api/sellers/recheck  { domain } hemen yeniden kontrol (alan adı başına dakikada bir)
//
// Herkese açık (kimlik doğrulamasız, IP başına hız sınırlı):
//   GET  /directory?query=&limit=   doğrulanmış satıcılar (askıdakiler yok)
//   GET  /directory?domain=…        tek alan adının girişi (askıdaysa da döner, status alanıyla) — yerel MCP'ler bunu kullanır

import type { Context, Hono } from "hono";
import { isHex, isAddress, getAddress, type Hex } from "viem";
import { DirectoryError, publicView, sellerTypes, type SellerDirectory, type PayToProof } from "./directory.ts";
import type { PanelHelpers } from "./facilitator-panel.ts";

type Helpers = Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "wallets" | "log" | "now"> & { chainDomain: Record<string, unknown> };

function proofsOf(v: unknown, h: Helpers): PayToProof[] {
  if (!Array.isArray(v)) throw h.error("proofs: [{ address, deadline, signature }] gerekli");
  return v.map((p) => {
    const x = (p ?? {}) as Record<string, unknown>;
    if (typeof x.address !== "string" || !isAddress(x.address, { strict: false })) throw h.error("proofs[].address geçerli bir adres olmalı");
    if (typeof x.deadline !== "string" || !/^\d{1,12}$/.test(x.deadline)) throw h.error("proofs[].deadline (dizgi) gerekli");
    if (!isHex(x.signature)) throw h.error("proofs[].signature gerekli");
    return { address: getAddress(x.address), deadline: BigInt(x.deadline), signature: x.signature as Hex };
  });
}

export function mountDirectoryPanel(app: Hono<any>, h: Helpers, dir: SellerDirectory) {
  const fail = (c: Context, e: unknown) => (e instanceof DirectoryError ? c.json({ error: e.message }, e.status as 400) : h.fail(c, e));
  const recheckAt = new Map<string, number>();

  app.get("/api/sellers", (c) => {
    try {
      const { account } = h.session(c, false);
      c.header("Cache-Control", "no-store");
      return c.json({
        domains: dir.store.byAccount(account),
        example: { allotr: 1, account, payTo: h.wallets(account).slice(0, 1), serviceName: "", description: "" },
        domain: h.chainDomain,
        types: sellerTypes,
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/sellers", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const entry = await dir.register(account, b.domain, proofsOf(b.proofs, h));
      h.log(`satıcı dizini: ${entry.domain} doğrulandı (payTo ${entry.payTo.join(", ")}) ← hesap ${account}`);
      return c.json({ entry });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/sellers/remove", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      dir.remove(account, b.domain);
      h.log(`satıcı dizini: ${String(b.domain)} kaldırıldı ← hesap ${account}`);
      return c.json({ domains: dir.store.byAccount(account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/sellers/recheck", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const e = typeof b.domain === "string" ? dir.store.get(b.domain.toLowerCase()) : undefined;
      if (!e || e.account !== account) throw h.error("bu alan adı hesabında kayıtlı değil", 404);
      if (h.now() - (recheckAt.get(e.domain) ?? 0) < 60) throw h.error("yeniden kontrol için bir dakika bekle", 429);
      recheckAt.set(e.domain, h.now());
      return c.json({ entry: await dir.recheck(e) });
    } catch (e) {
      return fail(c, e);
    }
  });
}

/** Herkese açık okuma. `clientIp` vekil arkasında doğru adresi verir (MCP_TRUST_PROXY). */
export function mountPublicDirectory(app: Hono<any>, dir: SellerDirectory, o: { clientIp: (c: Context) => string; now?: () => number; perMinute?: number }) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const limit = o.perMinute ?? 60;
  const hits = new Map<string, { start: number; n: number }>();
  app.get("/directory", (c) => {
    const ip = o.clientIp(c);
    const t = now();
    const hit = hits.get(ip);
    if (!hit || t - hit.start >= 60) hits.set(ip, { start: t, n: 1 });
    else if (++hit.n > limit) return c.json({ error: "çok fazla istek; biraz sonra tekrar dene" }, 429, { "Retry-After": "60" });
    if (hits.size > 10_000) for (const [k, v] of hits) if (t - v.start >= 60) hits.delete(k);

    c.header("Cache-Control", "public, max-age=300");
    const domain = c.req.query("domain");
    if (domain) {
      const e = dir.store.get(domain.trim().toLowerCase());
      return c.json({ sellers: e ? [publicView(e)] : [] });
    }
    const n = Number(c.req.query("limit") ?? 20);
    const query = c.req.query("query")?.slice(0, 100);
    return c.json({ sellers: dir.store.search({ query, limit: Number.isInteger(n) && n >= 1 && n <= 100 ? n : 20 }).map(publicView) });
  });
}
