// Örnek ücretli API. Handler'lar ödemeden habersizdir: sadece işlerini yaparlar.
// Hangi endpoint'in ne kadar olduğu ve ne zaman tahsil edileceği tamamen middleware ayarında.

import { Hono } from "hono";
import type { Address } from "viem";
import { paymentMiddleware, buildRequirements, type FacilitatorClient, type Routes } from "@40two/x402-server";

const JOKES = [
  "Blokzincirde neden hiç sır yoktur? Çünkü herkes her şeyi kaydeder.",
  "Akıllı kontrat neden terapiye gitti? Kendini yükseltemiyordu, sadece proxy'si vardı.",
  "Gas ücreti ne zaman ucuzlar? Sen işlemi gönderdikten hemen sonra.",
  "Facilitator'a neden güvenilir? Elinde çek var ama kalemi yok.",
];

const QUOTES = [
  { text: "Kod kanundur, ama kanun da koddur.", author: "anonim" },
  { text: "Önce doğrula, sonra güven.", author: "her güvenlik mühendisi" },
  { text: "Basit tut; karmaşıklık güvenliğin düşmanıdır.", author: "kriptograflar" },
];

// Sahte hava durumu verisi: gerçek bir servise bağımlı olmamak için.
const WEATHER: Record<string, { tempC: number; condition: string }> = {
  istanbul: { tempC: 14, condition: "parçalı bulutlu" },
  ankara: { tempC: 8, condition: "açık" },
  izmir: { tempC: 18, condition: "güneşli" },
};

export function routesFor(payTo: Address): Routes {
  return {
    "GET /api/joke": { price: "0.001", payTo, description: "Rastgele bir blokzincir fıkrası" },
    "GET /api/quote": { price: "0.005", payTo, description: "Günün sözü" },
    "GET /api/weather": { price: "0.01", payTo, description: "Şehir için hava durumu (?city=istanbul)" },
    // Pahalı bir iş gibi düşün (ör. LLM çağrısı): önce tahsil edilir, sonra yapılır.
    "GET /api/report": { price: "0.02", payTo, description: "Tüm şehirlerin raporu (önce tahsil edilir)", flow: "upfront" },
  };
}

export function createServerApp(facilitator: FacilitatorClient, payTo: Address, opts: { log?: (m: string) => void } = {}) {
  const app = new Hono();
  const routes = routesFor(payTo);

  // Ücretsiz katalog: hangi endpoint ne kadar, hangi akışla. (İleride 7. adımdaki keşif servisinin tohumu.)
  app.get("/", (c) =>
    c.json({
      name: "40two örnek ücretli API",
      endpoints: Object.entries(routes).map(([key, r]) => ({
        endpoint: key,
        price: `${r.price} USDC`,
        flow: r.flow ?? "authorization",
        description: r.description,
        accepts: buildRequirements(r),
      })),
    }),
  );

  app.use(paymentMiddleware(facilitator, routes, opts));

  app.get("/api/joke", (c) => c.json({ joke: JOKES[Math.floor(Math.random() * JOKES.length)] }));
  app.get("/api/quote", (c) => c.json(QUOTES[Math.floor(Math.random() * QUOTES.length)]));

  app.get("/api/weather", (c) => {
    const city = (c.req.query("city") ?? "").toLocaleLowerCase("tr");
    const w = WEATHER[city];
    // Bilinmeyen şehir → 404. "authorization" akışında bu durumda agent'tan para ALINMAZ.
    if (!w) return c.json({ error: `şehir bulunamadı: ${city || "(boş)"}`, known: Object.keys(WEATHER) }, 404);
    return c.json({ city, ...w, source: "sahte veri" });
  });

  app.get("/api/report", (c) => c.json({ generatedAt: new Date().toISOString(), cities: WEATHER }));

  return app;
}
