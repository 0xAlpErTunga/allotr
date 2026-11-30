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
//   GET  /directory/flags?host=&payTo=   ortak itibar bildirimleri (T4; kayıtsız sunucular dahil)
//
// İtibar (T4, mountReputationPanel):
//   POST /api/sellers/appeal               { kind, value, text } satıcı itirazı (host/payTo hesabın dizin kaydına ait olmalı)
//   GET  /api/admin/reputation             yönetici: bildirimler + kanıtlar, kaldırılanlar, eşiğe yaklaşanlar
//   POST /api/admin/reputation/decide      yönetici: { kind, value, decision: clear|keep, note } + bağlı cüzdanın `ReviewReport` imzası

import type { Context, Hono } from "hono";
import { isHex, isAddress, getAddress, type Hex } from "viem";
import { DirectoryError, publicView, sellerTypes, type SellerDirectory, type PayToProof } from "./directory.ts";
import type { PanelHelpers } from "./facilitator-panel.ts";
import { ReputationError, type Reputation, type FlagKind } from "./reputation.ts";
import type { WalletAction } from "./panel-http.ts";

type Helpers = Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "wallets" | "log" | "now" | "deadlineOf" | "linkedSigner"> & {
  chainDomain: Record<string, unknown>;
  isAdmin: (account: string) => boolean;
  notifyAdmins?: (subject: string, text: string) => void;
};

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

export function mountDirectoryPanel(app: Hono<any>, h: Helpers, dir: SellerDirectory, rep?: Reputation) {
  const fail = (c: Context, e: unknown) =>
    e instanceof DirectoryError || e instanceof ReputationError ? c.json({ error: e.message }, e.status as 400) : h.fail(c, e);
  /** Hesabın alan adları ve payTo'ları üzerindeki açık bildirimler (satıcı panelde görür ve itiraz eder). */
  const ownFlags = (account: string) => {
    if (!rep) return [];
    const out = [];
    for (const e of dir.store.byAccount(account)) {
      for (const [kind, value] of [["host", e.domain], ...e.payTo.map((a) => ["payTo", a])] as [FlagKind, string][]) {
        const f = rep.get(kind, value);
        if (f?.status === "flagged") out.push({ kind, value: f.value, flaggedAt: f.flaggedAt, accounts: f.accounts, appealAt: f.appealAt, note: f.note, evidence: rep.evidence(kind, value).map(({ account: _a, ...x }) => x).slice(0, 20) });
      }
    }
    return out;
  };
  const recheckAt = new Map<string, number>();

  app.get("/api/sellers", (c) => {
    try {
      const { account } = h.session(c, false);
      c.header("Cache-Control", "no-store");
      return c.json({
        domains: dir.store.byAccount(account),
        flags: ownFlags(account),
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

/** İtiraz (satıcı) ve yönetim (MCP_ADMIN_ACCOUNTS) uçları. Yönetici olmayan hesaba yönetim uçları 404 döner. */
export function mountReputationPanel(app: Hono<any>, h: Helpers, dir: SellerDirectory, rep: Reputation) {
  const fail = (c: Context, e: unknown) =>
    e instanceof DirectoryError || e instanceof ReputationError ? c.json({ error: e.message }, e.status as 400) : h.fail(c, e);
  const kindOf = (v: unknown): FlagKind => {
    if (v !== "host" && v !== "payTo") throw h.error("kind host ya da payTo olmalı");
    return v;
  };
  const admin = (c: Context, mutating: boolean) => {
    const s = h.session(c, mutating);
    if (!h.isAdmin(s.account)) throw h.error("bulunamadı", 404);
    return s;
  };

  // Satıcı itirazı: bildirilen host/payTo hesabın dizin kaydına ait olmalı (sahiplik dizinde kanıtlanmış).
  app.post("/api/sellers/appeal", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const kind = kindOf(b.kind);
      const value = b.value;
      if (typeof value !== "string" || typeof b.text !== "string") throw h.error("value ve text gerekli");
      const v = value.toLowerCase();
      const mine = dir.store.byAccount(account).some((e) => (kind === "host" ? e.domain === v : e.payTo.some((a) => a.toLowerCase() === v)));
      if (!mine) throw h.error("itiraz için bu alan adını/adresi önce satıcı dizininde kendi hesabına doğrulatmalısın", 403);
      const f = rep.appeal(account, kind, value, b.text);
      h.log(`itibar: ${kind} ${f.value} için itiraz ← hesap ${account}`);
      h.notifyAdmins?.(`Allotr: itiraz (${f.value})`, `${kind} ${f.value} bildirimine itiraz edildi (hesap ${account}).\n\n${f.appealText}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get("/api/admin/reputation", (c) => {
    try {
      admin(c, false);
      c.header("Cache-Control", "no-store");
      const withEvidence = (f: ReturnType<Reputation["list"]>[number]) => ({ ...f, evidence: rep.evidence(f.kind, f.value).slice(0, 50), seller: f.kind === "host" ? dir.store.get(f.value) ?? null : null });
      return c.json({ flagged: rep.list().map(withEvidence), cleared: rep.list({ status: "cleared", limit: 30 }), watchlist: rep.watchlist() });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/admin/reputation/decide", async (c) => {
    try {
      const { account } = admin(c, true);
      const b = await h.body(c);
      const kind = kindOf(b.kind);
      if (typeof b.value !== "string" || (b.decision !== "clear" && b.decision !== "keep")) throw h.error("value ve decision (clear | keep) gerekli");
      const note = typeof b.note === "string" ? b.note : "";
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "ReviewReport", { account, kind, value: b.value, decision: b.decision, note, deadline }, b.signer, b.signature);
      const f = rep.decide(account, kind, b.value, b.decision, note);
      h.log(`itibar: ${kind} ${f.value} → ${b.decision === "clear" ? "bildirim kaldırıldı" : "bildirim sürüyor"} ← yönetici ${account} (imzalayan ${signer})`);
      return c.json({ flag: f });
    } catch (e) {
      return fail(c, e);
    }
  });
}

/** Herkese açık okuma. `clientIp` vekil arkasında doğru adresi verir (MCP_TRUST_PROXY). */
export function mountPublicDirectory(app: Hono<any>, dir: SellerDirectory, o: { clientIp: (c: Context) => string; now?: () => number; perMinute?: number; reputation?: Pick<Reputation, "check"> }) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const limit = o.perMinute ?? 60;
  const hits = new Map<string, { start: number; n: number }>();
  const limited = (c: Context) => {
    const ip = o.clientIp(c);
    const t = now();
    const hit = hits.get(ip);
    if (!hit || t - hit.start >= 60) hits.set(ip, { start: t, n: 1 });
    else if (++hit.n > limit) return c.json({ error: "çok fazla istek; biraz sonra tekrar dene" }, 429, { "Retry-After": "60" });
    if (hits.size > 10_000) for (const [k, v] of hits) if (t - v.start >= 60) hits.delete(k);
    return null;
  };
  // Ortak itibar bildirimleri (yerel MCP'ler ödeme anında sorar): ?host=…&payTo=…
  app.get("/directory/flags", (c) => {
    const r = limited(c);
    if (r) return r;
    c.header("Cache-Control", "public, max-age=300");
    const host = c.req.query("host")?.slice(0, 253);
    const payTo = c.req.query("payTo")?.slice(0, 42);
    return c.json({ flags: o.reputation && host ? o.reputation.check(host, payTo) : [] });
  });
  app.get("/directory", (c) => {
    const r = limited(c);
    if (r) return r;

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
