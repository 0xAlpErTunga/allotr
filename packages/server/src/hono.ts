// Hono middleware'i: tanımlı endpoint'leri ücretli yapar.
//
//   app.use(paymentMiddleware(facilitator, {
//     "GET /api/joke": { price: "0.001", payTo: SATICI },
//     "GET /api/report": { price: "0.05", payTo: SATICI, flow: "upfront" },
//   }));
//
// Bir istek geldiğinde:
//   1. Endpoint ücretli değilse → dokunmadan geçir.
//   2. PAYMENT-SIGNATURE yoksa → 402 + PAYMENT-REQUIRED (fiyat, ağ, token, payTo).
//   3. Başlık biçimsizse → 400.  Şartlar uyuşmuyorsa → 402 (güncel şartlarla).
//   4. Facilitator /verify → geçersizse 402.
//   5a. "authorization" akışı: handler'ı çalıştır → 2xx/3xx ise /settle → başarılıysa cevabı gönder.
//       Handler hata verirse (4xx/5xx) çek bozdurulmaz, agent'ın parası yerinde kalır.
//   5b. "upfront" akışı: önce /settle → başarılıysa handler'ı çalıştır.
//   6. Tahsilat başarısızsa → handler'ın cevabı ATILIR, 402 + PAYMENT-RESPONSE (success:false) döner.
//      Başarılıysa cevaba PAYMENT-RESPONSE (işlem hash'i) eklenir.

import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { HEADERS, encodeHeader, type PaymentRequired, type SettleResponse } from "@allotr/shared";
import { buildPaymentRequired, parsePaymentHeader, type RouteConfig } from "./core.ts";
import type { FacilitatorClient } from "./facilitator-client.ts";

export type Routes = Record<string, RouteConfig>; // anahtar: "METHOD /yol"

// Tarayıcıdan gelen isteklerde istemcinin bu başlıkları okuyabilmesi için (CORS).
const EXPOSE = `${HEADERS.paymentRequired}, ${HEADERS.paymentResponse}`;

export function paymentMiddleware(facilitator: FacilitatorClient, routes: Routes, opts: { log?: (msg: string) => void } = {}) {
  const log = opts.log ?? (() => {});

  return createMiddleware(async (c, next) => {
    const route = routes[`${c.req.method} ${c.req.path}`];
    if (!route) return next(); // ücretsiz endpoint (OPTIONS dahil)

    const url = c.req.url;
    const header = c.req.header(HEADERS.paymentSignature);

    // ── 2. Ödeme yok → fiyatı bildir ─────────────────────────────────────
    if (!header) return paymentRequired(c, buildPaymentRequired(route, url, `${HEADERS.paymentSignature} başlığı gerekli`));

    // ── 3. Başlığı çöz, şartlarla karşılaştır ─────────────────────────────
    const parsed = parsePaymentHeader(header, route);
    if (!parsed.ok) {
      if (parsed.status === 400) return c.json({ error: parsed.error }, 400);
      return paymentRequired(c, buildPaymentRequired(route, url, parsed.error));
    }

    // ── 4. Facilitator'a doğrulat ─────────────────────────────────────────
    const verified = await facilitator.verify(parsed.request);
    if (!verified.isValid) {
      log(`402 ${c.req.path}: ${verified.invalidReason}`);
      return paymentRequired(c, buildPaymentRequired(route, url, verified.invalidReason));
    }

    // ── 5b. upfront: önce tahsil et ───────────────────────────────────────
    if (route.flow === "upfront") {
      const settled = await facilitator.settle(parsed.request);
      if (!settled.success) return settlementFailed(c, route, url, settled, log);
      await next();
      return attachReceipt(c, settled, log);
    }

    // ── 5a. authorization: önce işi yap ───────────────────────────────────
    await next();
    if (c.res.status >= 400) {
      log(`${c.res.status} ${c.req.path}: handler hata verdi, tahsilat YAPILMADI`);
      return;
    }
    const settled = await facilitator.settle(parsed.request);
    if (!settled.success) return settlementFailed(c, route, url, settled, log);
    return attachReceipt(c, settled, log);
  });
}

function paymentRequired(c: Context, body: PaymentRequired) {
  // Asıl bilgi başlıkta (spec). Gövdeye de koyuyoruz ki tarayıcıdan bakan bir insan ne olduğunu anlasın.
  return c.json(body, 402, {
    [HEADERS.paymentRequired]: encodeHeader(body),
    "Access-Control-Expose-Headers": EXPOSE,
  });
}

function settlementFailed(c: Context, route: RouteConfig, url: string, settled: SettleResponse, log: (m: string) => void) {
  log(`402 ${c.req.path}: tahsilat başarısız (${settled.errorReason})`);
  const body = buildPaymentRequired(route, url, settled.errorReason ?? "tahsilat başarısız");
  // c.res'i değiştiriyoruz: handler'ın ürettiği veri (varsa) agent'a GİTMEZ.
  c.res = new Response(JSON.stringify(body), {
    status: 402,
    headers: {
      "content-type": "application/json",
      [HEADERS.paymentRequired]: encodeHeader(body),
      [HEADERS.paymentResponse]: encodeHeader(settled),
      "Access-Control-Expose-Headers": EXPOSE,
    },
  });
  return c.res;
}

function attachReceipt(c: Context, settled: SettleResponse, log: (m: string) => void) {
  log(`200 ${c.req.path}: ödendi, tx ${settled.transaction}`);
  // Bazı Response nesnelerinin başlıkları değiştirilemez; kopyalayıp öyle ekliyoruz.
  const res = new Response(c.res.body, c.res);
  res.headers.set(HEADERS.paymentResponse, encodeHeader(settled));
  res.headers.set("Access-Control-Expose-Headers", EXPOSE);
  c.res = res;
  return c.res;
}
