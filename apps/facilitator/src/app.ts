// Facilitator'ın HTTP yüzü. Mantığın tamamı @allotr/facilitator'da; bu dosya sadece
// HTTP isteklerini çekirdeğe çevirir.
//
// Durum kodları referans facilitator ile aynı mantıkta:
//   200 → cevap üretildi (çek GEÇERSİZ olsa bile; sonuç gövdedeki isValid / success alanında)
//   400 → istek biçimsiz (gövde JSON değil ya da zorunlu alanlar yok)
//   500 → beklenmeyen hata

import { Hono } from "hono";
import type { FacilitatorRequest } from "@allotr/shared";
import type { Facilitator } from "@allotr/facilitator";

// `health`: isteğe bağlı ek durum (ör. gas bakiyesi); /health'e eklenir, `ok` alanını değiştirmez.
export function createApp(facilitator: Facilitator, opts: { health?: () => object } = {}) {
  const app = new Hono();

  app.get("/", (c) => c.json({ name: "Allotr facilitator", endpoints: ["GET /supported", "POST /verify", "POST /settle"] }));
  app.get("/health", (c) => c.json({ ok: true, ...opts.health?.() }));
  app.get("/supported", (c) => c.json(facilitator.supported()));

  app.post("/verify", async (c) => {
    const body = await readBody(c.req.raw);
    if (!body) return c.json({ error: "gövde { x402Version, paymentPayload, paymentRequirements } olmalı" }, 400);
    return c.json(await facilitator.verify(body));
  });

  app.post("/settle", async (c) => {
    const body = await readBody(c.req.raw);
    if (!body) return c.json({ error: "gövde { x402Version, paymentPayload, paymentRequirements } olmalı" }, 400);
    return c.json(await facilitator.settle(body));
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
