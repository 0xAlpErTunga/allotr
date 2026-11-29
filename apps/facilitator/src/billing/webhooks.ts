// Web kancaları (F5, tasarım: docs/design/hosted-facilitator.md → "Web kancaları").
//
// Satıcı panelde bir https adresi verir; olay olunca facilitator o adrese imzalı bir JSON POST eder. Agent'ın ödeme
// akışının parçası DEĞİL: satıcının sunucusu tahsilat sonucunu /settle cevabından zaten anında öğrenir; bu yan kanal
// muhasebe, sipariş kaydı, uyarı gibi işler için.
//
// Olaylar:
//   settlement.succeeded  tahsilat zincirde; Allotr ücretiyle birlikte (ücret 2 dk'da hesaplanamazsa fee: null)
//   settlement.failed     /settle başarısız döndü (çek geçersiz, bakiye yok, işlem geri döndü…)
//   settlement.rejected   ücret kredisi yetmediği için tahsilat yapılmadı (402); hesap başına 10 dk'da en fazla bir
//   fees.collected        birikmiş ücretler ücret izninden çekildi
//   fee_grant.low         ücret izinlerinden çekilebilecek tutar azaldı (girişte bir kez; düzelince yeniden kurulur)
//   ping                  panelden deneme bildirimi (sadece seçilen adrese)
//
// Teslim: "olay kutusu" (outbox). Olay doğduğu anda veritabanına yazılır (süreç çökse de kaybolmaz), teslim işi
// birkaç saniyede bir zamanı gelenleri gönderir. En az bir kez teslim: aynı olay birden çok kez gelebilir, satıcı
// `id` ile ayıklar. Sıra garanti değil. 2xx = teslim edildi; diğer her şey yeniden denenir (30 sn → 12 sa, 8 deneme,
// ~1 gün). Adres 3 gün boyunca hiç teslim alamazsa kapanır (panelden yeniden açılır).
//
// İmza (Stripe benzeri): `Allotr-Signature: t=<unix sn>,v1=<hex HMAC-SHA256(sır, "<t>.<gövde>")>`. Satıcı imzayı
// doğrular ve `t` eskiyse (ör. 5 dk) reddeder: araya giren biri eski bildirimi tekrar oynatamaz.
//
// Sır: `whsec_…`, oluşturulunca bir kez gösterilir. İmza atmak için sırrın kendisi gerektiğinden (API anahtarı gibi
// özeti saklanamaz) veritabanında AES-256-GCM ile şifreli (`FACILITATOR_WEBHOOK_KEY`, AAD = adres kimliği + hesap).
//
// SSRF: adres sadece https; alan adı DNS'te çözülür, herkese açık olmayan (özel, yerel, bağlantı-yerel…) her adres
// reddedilir ve bağlantı ÇÖZÜLEN IP'ye yapılır (DNS rebinding yok). Yönlendirme izlenmez, 10 sn, cevap gövdesi okunmaz.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isPublicIp } from "@allotr/shared/net";
import type { Collection, BillingStore, WebhookEndpoint } from "./store.ts";

export const WEBHOOK_EVENTS = ["settlement.succeeded", "settlement.failed", "settlement.rejected", "fees.collected", "fee_grant.low"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number] | "ping";

export const MAX_WEBHOOKS_PER_ACCOUNT = 5;
/** Deneme sonrası bekleme (sn). Uzunluğu deneme sayısıdır. */
export const RETRY_DELAYS = [30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600];
const DISABLE_AFTER_SECONDS = 3 * 86_400;
const REJECTED_INTERVAL_MS = 10 * 60_000;
const STALE_FEE_SECONDS = 120;
const RETENTION_SECONDS = 30 * 86_400;

// ── Sır ve şifreleme ─────────────────────────────────────────────────────

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;
export const newWebhookId = () => `wh_${randomBytes(8).toString("hex")}`;

/** `FACILITATOR_WEBHOOK_KEY`: 32 bayt, hex (0x önekli ya da öneksiz). */
export function webhookCipher(keyHex: string) {
  const key = Buffer.from(keyHex.replace(/^0x/, ""), "hex");
  if (key.length !== 32) throw new Error("FACILITATOR_WEBHOOK_KEY 32 bayt hex olmalı (npm run -s key:new -- FACILITATOR_WEBHOOK_KEY)");
  const aad = (endpointId: string, account: string) => Buffer.from(`${endpointId}\n${account}`);
  return {
    encrypt(secret: string, endpointId: string, account: string): string {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(aad(endpointId, account));
      const ct = Buffer.concat([c.update(secret, "utf8"), c.final()]);
      return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(":");
    },
    /** Başka adrese/hesaba ait şifreli metin (AAD tutmaz) ya da bozuk değer → hata. */
    decrypt(enc: string, endpointId: string, account: string): string {
      const [v, iv, tag, ct] = enc.split(":");
      if (v !== "v1" || !iv || !tag || !ct) throw new Error("şifreli sır biçimi tanınmıyor");
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      d.setAAD(aad(endpointId, account));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
    },
  };
}
export type WebhookCipher = ReturnType<typeof webhookCipher>;

/** `Allotr-Signature` başlığı. */
export function signWebhook(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

// ── Adres kontrolü ve gönderim ───────────────────────────────────────────

/** Panelde kayıt anında biçim kontrolü (ağa çıkmaz; DNS gönderim anında kontrol edilir). Hata mesajı ya da null. */
export function webhookUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "geçerli bir adres değil";
  }
  if (raw.length > 500) return "adres çok uzun (en fazla 500 karakter)";
  if (u.protocol !== "https:") return "sadece https adresleri";
  if (u.username || u.password) return "adreste kullanıcı adı/şifre olamaz";
  if (u.hash) return "adreste # parçası olamaz";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicIp(host) ? null : "özel/yerel bir adres olamaz";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    return "özel/yerel bir adres olamaz";
  return null;
}

export type WebhookSendResult = { ok: boolean; status?: number; error?: string };
export type WebhookSender = (url: string, body: string, headers: Record<string, string>) => Promise<WebhookSendResult>;

/** Sadece herkese açık adreslere çözülen DNS araması (bağlantı bu adrese yapılır). */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as { address: string; family: number }[];
    const bad = list.find((a) => !isPublicIp(a.address));
    if (bad || list.length === 0) return callback(Object.assign(new Error("özel/yerel adrese çözülüyor"), { code: "EPRIVATE" }), "", 0);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

export function httpsWebhookSender(o: { timeoutMs?: number } = {}): WebhookSender {
  const timeoutMs = o.timeoutMs ?? 10_000;
  return (url, body, headers) =>
    new Promise((resolve) => {
      if (webhookUrlProblem(url)) return resolve({ ok: false, error: "adres geçersiz" });
      let done = false;
      const finish = (r: WebhookSendResult) => {
        if (!done) {
          done = true;
          resolve(r);
        }
      };
      const req = request(url, {
        method: "POST",
        lookup: publicLookup,
        headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "Allotr-Webhooks/1" },
        timeout: timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;
        res.resume(); // gövde okunmaz (yönlendirme izlenmez; 3xx başarısızdır)
        finish({ ok: status >= 200 && status < 300, status, ...(status >= 300 && { error: `HTTP ${status}` }) });
      });
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, error: `zaman aşımı (${timeoutMs / 1000} sn)` });
      });
      req.on("error", (e) => finish({ ok: false, error: (e as NodeJS.ErrnoException).code === "EPRIVATE" ? "özel/yerel adrese çözülüyor" : e.message.slice(0, 200) }));
      req.end(body);
    });
}

// ── Olaylar ve teslim ────────────────────────────────────────────────────

export function createWebhooks(o: {
  store: BillingStore;
  cipher: WebhookCipher;
  send?: WebhookSender;
  network?: string; // olaylara yazılır, ör. eip155:84532
  now?: () => number; // ms
  log?: (m: string) => void;
}) {
  const now = o.now ?? Date.now;
  const send = o.send ?? httpsWebhookSender();
  const log = o.log ?? ((m) => console.warn(`[facilitator/web kancası] ${m}`));
  const lastRejected = new Map<string, number>();
  let running: Promise<number> | undefined;

  /** Olayı kutuya yazar (abone adres yoksa hiçbir şey yapmaz). Yazım hatası tahsilatı etkilemez. */
  function emit(account: string, type: WebhookEventType, data: Record<string, unknown>, only?: string): string | undefined {
    const id = `evt_${randomBytes(12).toString("hex")}`;
    const body = JSON.stringify({ id, type, created: Math.floor(now() / 1000), ...(o.network && { network: o.network }), data });
    try {
      return o.store.enqueueEvent({ id, account, type, body }, only);
    } catch (e) {
      log(`${type} olayı yazılamadı (hesap ${account}): ${(e as Error).message}`);
      return undefined;
    }
  }

  async function deliverOne(d: ReturnType<BillingStore["dueDeliveries"]>[number], ep: WebhookEndpoint | undefined) {
    if (!ep || ep.disabledAt) return o.store.recordDelivery(d.eventId, d.endpointId, { ok: false, error: "adres silinmiş ya da kapalı", final: true });
    let secret: string;
    try {
      secret = o.cipher.decrypt(ep.secretEnc, ep.id, ep.account);
    } catch (e) {
      log(`!!! ${ep.id} sırrı çözülemedi (FACILITATOR_WEBHOOK_KEY değişmiş olabilir): ${(e as Error).message}`);
      return o.store.recordDelivery(d.eventId, d.endpointId, { ok: false, error: "imza sırrı çözülemedi", final: true });
    }
    const t = Math.floor(now() / 1000);
    const r = await send(ep.url, d.body, {
      "allotr-signature": signWebhook(secret, t, d.body), "allotr-event-id": d.eventId, "allotr-event-type": d.type,
    }).catch((e: Error) => ({ ok: false, error: e.message }) as WebhookSendResult);
    const attempt = d.attempts + 1;
    const final = !r.ok && attempt >= RETRY_DELAYS.length;
    o.store.recordDelivery(d.eventId, d.endpointId, { ...r, final, nextAt: t + (RETRY_DELAYS[attempt - 1] ?? 0) });
    if (!r.ok) {
      const since = o.store.getWebhook(ep.id)?.failingSince;
      if (since !== undefined && t - since >= DISABLE_AFTER_SECONDS) {
        o.store.disableWebhook(ep.id, "adres 3 gündür teslim almıyor; kapatıldı");
        log(`${ep.id} (hesap ${ep.account}) 3 gündür teslim almıyor: kapatıldı`);
      }
    }
  }

  async function tick(): Promise<number> {
    const due = o.store.dueDeliveries(20);
    // Aynı turda en fazla 5 eşzamanlı gönderim (yavaş bir satıcı diğerlerini uzun süre bekletmesin).
    for (let i = 0; i < due.length; i += 5)
      await Promise.all(due.slice(i, i + 5).map((d) => deliverOne(d, o.store.getWebhook(d.endpointId)).catch((e) => log(`teslim: ${(e as Error).message}`))));
    return due.length;
  }

  return {
    emit,

    /** Teslim turu (aynı anda tek tur). Gönderilen teslim sayısı. */
    deliver(): Promise<number> {
      running ??= tick().finally(() => (running = undefined));
      return running;
    },

    /** 30 günden eski, sonuçlanmış olayları siler. */
    prune: () => o.store.pruneWebhookEvents(Math.floor(now() / 1000) - RETENTION_SECONDS),

    settlementSucceeded(c: { txHash: string; account: string; payer: string; payTo: string; amount: string; fee?: string; createdAt: number }) {
      if (!o.store.markChargeNotified(c.txHash as `0x${string}`)) return; // zaten bildirildi
      emit(c.account, "settlement.succeeded", {
        transaction: c.txHash, payer: c.payer, payTo: c.payTo, amount: c.amount, fee: c.fee ?? null, settledAt: c.createdAt,
      });
    },

    /** Ücreti 2 dakikadır hesaplanamayan tahsilatları ücretsiz bildirir (dakikalık iş). */
    flushStale() {
      for (const c of o.store.staleUnnotified(Math.floor(now() / 1000) - STALE_FEE_SECONDS)) this.settlementSucceeded(c);
    },

    settlementFailed(account: string, d: { payer?: string; payTo: string; amount: string; reason?: string; transaction?: string }) {
      emit(account, "settlement.failed", { payer: d.payer ?? null, payTo: d.payTo, amount: d.amount, reason: d.reason ?? null, transaction: d.transaction ?? null });
    },

    settlementRejected(account: string, d: { payTo: string; amount: string; reason: string }) {
      const t = now();
      if (t - (lastRejected.get(account) ?? 0) < REJECTED_INTERVAL_MS) return; // 402 fırtınasında satıcıyı boğma
      lastRejected.set(account, t);
      emit(account, "settlement.rejected", { ...d, note: "aynı hesap için 10 dakikada en fazla bir bildirim gönderilir" });
    },

    feesCollected(c: Collection, charges: number) {
      emit(c.account, "fees.collected", { collection: c.id, grantId: c.grantId.toString(), amount: c.amount.toString(), transaction: c.txHash ?? null, charges });
    },

    ping: (account: string, endpointId: string) => emit(account, "ping", { message: "Allotr web kancası denemesi" }, endpointId),
  };
}
export type Webhooks = ReturnType<typeof createWebhooks>;

/**
 * fee_grant.low izleyicisi: hesabın ücret izinlerinden çekilebilecek toplam (`capacity`) borç tavanının 2 katının
 * altına inince bir kez uyarır; 3 katının üstüne çıkınca uyarı sıfırlanır (eşik çevresinde gidip gelince her seferinde
 * bildirim gitmesin). Kapasite tavanın altına düşerse tahsilatlar 402 almaya başlar: 2 kat ≈ birkaç çekim süresi pay.
 * Zincir okuması gerektiği için sadece bu olaya abone hesaplar için çalışır.
 */
export async function checkFeeGrantsLow(o: {
  store: BillingStore;
  webhooks: Webhooks;
  capacity: (account: string) => Promise<{ total: bigint; grants: { grantId: bigint; cap: bigint }[] }>;
  debtCap: (account: string) => bigint;
}) {
  for (const account of o.store.accountsSubscribed("fee_grant.low")) {
    try {
      const { total, grants } = await o.capacity(account);
      const cap = o.debtCap(account);
      if (total < 2n * cap) {
        if (o.store.setAlert(account, "fee_grant.low", true))
          o.webhooks.emit(account, "fee_grant.low", {
            collectable: total.toString(), debtCap: cap.toString(),
            grants: grants.map((g) => ({ grantId: g.grantId.toString(), collectable: g.cap.toString() })),
            message: "ücret izinlerinden çekilebilecek tutar azaldı; borç tavanının altına inerse tahsilatlar 402 alır (panelden yeni izin ver ya da limiti artır)",
          });
      } else if (total >= 3n * cap) o.store.setAlert(account, "fee_grant.low", false);
    } catch {
      // zincir okunamadı: sonraki turda
    }
  }
}
