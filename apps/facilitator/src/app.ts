// Facilitator'ın HTTP yüzü. Mantığın tamamı @allotr/facilitator'da; bu dosya sadece
// HTTP isteklerini çekirdeğe çevirir.
//
// Durum kodları referans facilitator ile aynı mantıkta:
//   200 → cevap üretildi (çek GEÇERSİZ olsa bile; sonuç gövdedeki isValid / success alanında)
//   400 → istek biçimsiz (gövde JSON değil ya da zorunlu alanlar yok)
//   500 → beklenmeyen hata
//
// Ücret katmanı (`billing`) verilirse barındırılan mod (docs/design/hosted-facilitator.md):
//   401 → /settle'da API anahtarı yok ya da geçersiz (çekin değil isteğin sorunu: x402 gövdesi değil HTTP hatası)
//   403 → payTo hesabın izinli listesinde değil (sızan anahtarla başkasına tahsilat yapılıp ücret yüklenemesin)
//   402 → ücret kredisi yetmiyor (ücret izni yok/yetersiz ya da borç tavanında); tahsilat gönderilmez
//   413 → gövde 16 KB'tan büyük · 429 → hız sınırı (Retry-After)
// /verify ve /supported anahtarsız açık kalır. Verilmezse (yerel geliştirme) her şey eskisi gibi açık.

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { FacilitatorRequest } from "@allotr/shared";
import type { Facilitator } from "@allotr/facilitator";
import type { Billing } from "./billing/index.ts";
import { RateLimiter, type FacilitatorLimits } from "./limits.ts";

const MAX_BODY = 16 * 1024; // çek isteği ~2 KB; büyük gövdelerle bellek/CPU tüketilmesin

// `health`: isteğe bağlı ek durum (ör. gas bakiyesi); /health'e eklenir, `ok` alanını değiştirmez.
export function createApp(facilitator: Facilitator, opts: { health?: () => object; billing?: Billing; limits?: FacilitatorLimits } = {}) {
  const app = new Hono();
  const billing = opts.billing;
  const L = opts.limits;
  const now = L?.now ?? Date.now;
  const perIp = new RateLimiter(L?.perIpPerMinute ?? 120, 60_000, now);
  const badAuth = new RateLimiter(L?.badAuthPerIpPerMinute ?? 30, 60_000, now);
  const keySec = new RateLimiter(L?.settlePerKeyPerSecond ?? 10, 1_000, now);
  const keyMin = new RateLimiter(L?.settlePerKeyPerMinute ?? 300, 60_000, now);
  const tooMany = (c: Context, wait: number) =>
    c.json({ error: "rate_limited", message: `hız sınırı: ${wait} sn sonra tekrar dene` }, 429, { "Retry-After": String(wait) });

  app.use("*", bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "gövde çok büyük (en fazla 16 KB)" }, 413) }));
  if (L) {
    // Herkese açık uçlar IP başına; /settle anahtar başına (aşağıda) — kendi süreçlerimiz (iç anahtar) de sayılır.
    for (const path of ["/verify", "/supported", "/pricing"]) {
      app.use(path, async (c, next) => {
        const wait = perIp.hit(L.clientIp(c.req.raw));
        if (wait) return tooMany(c, wait);
        await next();
      });
    }
  }

  app.get("/", (c) =>
    c.json({ name: "Allotr facilitator", endpoints: ["GET /supported", "POST /verify", "POST /settle", ...(billing ? ["GET /pricing"] : [])] }),
  );
  if (billing) app.get("/pricing", async (c) => c.json(await billing.pricing()));
  app.get("/health", (c) => c.json({ ok: true, ...opts.health?.() }));
  app.get("/supported", (c) => c.json(facilitator.supported()));

  app.post("/verify", async (c) => {
    const body = await readBody(c.req.raw);
    if (!body) return c.json({ error: "gövde { x402Version, paymentPayload, paymentRequirements } olmalı" }, 400);
    return c.json(await facilitator.verify(body));
  });

  app.post("/settle", async (c) => {
    // Anahtar gövdeden önce: anahtarsız istek gövde ayrıştırmaya bile girmesin.
    const caller = billing?.authenticate(c.req.header("authorization"));
    if (L && billing && !caller) {
      // Anahtar tahmin denemeleri yavaşlatılır.
      const wait = badAuth.hit(L.clientIp(c.req.raw));
      if (wait) return tooMany(c, wait);
    }
    if (L && caller) {
      const wait = keySec.hit(caller.keyId) || keyMin.hit(caller.keyId);
      if (wait) return tooMany(c, wait);
    }
    if (billing && !caller)
      return c.json(
        { error: "api_key_required", message: "tahsilat için geçerli bir API anahtarı gerekli: Authorization: Bearer alk_…" },
        401,
        { "WWW-Authenticate": 'Bearer realm="allotr-facilitator"' },
      );
    const body = await readBody(c.req.raw);
    if (!body) return c.json({ error: "gövde { x402Version, paymentPayload, paymentRequirements } olmalı" }, 400);
    if (billing && caller && !billing.payToAllowed(caller, String(body.paymentRequirements.payTo ?? "")))
      return c.json({ error: "pay_to_not_allowed", message: "bu payTo adresi hesabın izinli adresleri arasında değil (panelden eklenir)" }, 403);

    // Kredi: ücret izni ve borç tavanı yetmiyorsa tahsilat gönderilmez (gas'ını ödeyemeyeceği tahsilat yok).
    const credit = billing && caller ? await billing.reserve(caller) : undefined;
    if (credit && !credit.ok) {
      billing!.settlementRejected(caller!, { payTo: String(body.paymentRequirements.payTo), amount: String(body.paymentRequirements.amount), reason: credit.reason });
      return c.json({ error: "fee_credit_insufficient", message: `tahsilat ücreti karşılanamıyor: ${credit.reason}` }, 402);
    }

    try {
      const res = await facilitator.settle(body);
      if (billing && caller && res.success && res.transaction)
        billing.recordSettlement(caller, {
          txHash: res.transaction as `0x${string}`,
          payer: res.payer ?? "",
          payTo: String(body.paymentRequirements.payTo),
          amount: res.amount ?? body.paymentRequirements.amount,
        })?.catch((e) => console.error("[facilitator] ücret kaydı:", e));
      else if (billing && caller && !res.success)
        billing.settlementFailed(caller, {
          payer: res.payer, payTo: String(body.paymentRequirements.payTo), amount: String(body.paymentRequirements.amount),
          reason: res.errorReason, transaction: res.transaction || undefined,
        });
      return c.json(res);
    } finally {
      credit?.ok && credit.release();
    }
  });

  app.onError((err, c) => {
    console.error("[facilitator] beklenmeyen hata:", err);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

async function readBody(req: Request): Promise<FacilitatorRequest | null> {
  try {
    const body = (await req.json()) as FacilitatorRequest;
    return body && typeof body === "object" && body.paymentPayload && body.paymentRequirements ? body : null;
  } catch {
    return null;
  }
}
