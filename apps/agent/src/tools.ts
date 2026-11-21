// Agent'ın araçları. Claude ücretli servislere SADECE bunlar üzerinden dokunabilir.
//
//   list_services  → ücretsiz katalog: hangi endpoint ne kadar, ne yapıyor
//   call_paid_api  → bir endpoint'i çağırır; 402 gelirse x402 istemcisi politikaya göre öder
//   check_budget   → kalan bütçe, son harcamalar, kara liste
//
// Para harcama kararı modelde değil, istemci kütüphanesinin politikasında: model "çağır" der, politika
// (istek başına sınır, bütçe, izin listesi, onay eşiği, kara liste) izin vermezse ödeme yapılmaz ve
// model bunu araç sonucunda bir hata olarak görür.

import type Anthropic from "@anthropic-ai/sdk";
import { formatUnits } from "viem";
import { HEADERS, decodeHeader, type SettleResponse } from "@40two/shared";
import { BudgetExceededError, PolicyRejectedError, describeBan, type PaidFetch } from "@40two/x402-client";

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_services",
    description:
      "Ücretli API'nin ücretsiz kataloğunu getirir: her endpoint'in yolu, USDC fiyatı ve ne döndürdüğü. " +
      "Bir görevi hangi endpoint'lerle çözebileceğini ve maliyetini öğrenmek için önce bunu çağır.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "call_paid_api",
    description:
      "API'de bir endpoint'i çağırır. Endpoint ücretliyse ödeme otomatik yapılır ve bütçenden düşer; " +
      "harcama politikası izin vermezse ödeme yapılmaz ve sebebi döner. Sorgu parametreleri yola eklenir " +
      "(örn. /api/weather?city=izmir). Sonuç: HTTP durumu, gövde ve ödenen tutar.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "'/' ile başlayan yol ve isteğe bağlı sorgu, örn. /api/joke" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "check_budget",
    description: "Kalan bütçeyi, bu oturumdaki harcamaları ve kara listedeki sunucuları gösterir.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
    eager_input_streaming: true,
  },
];

export type ToolContext = {
  apiBase: string; // örn. http://localhost:4021
  paidFetch: PaidFetch;
  decimals?: number;
  fetch?: typeof fetch; // ücretsiz istekler (katalog) için; testlerde sahte verilir
};

export type ToolOutcome = { content: string; isError: boolean; paid?: { amount: string; tx: string } };

const MAX_BODY = 4000; // modele gidecek gövdeyi sınırla: büyük cevaplar hem token harcar hem bağlamı doldurur

export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const fmt = (v: bigint | string) => `${formatUnits(BigInt(v), ctx.decimals ?? 6)} USDC`;
  // eager_input_streaming açıkken sunucu girdiyi doğrulamaz; şemayı kendimiz kontrol ediyoruz.
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (!obj) return { content: "araç girdisi bir nesne olmalı", isError: true };

  switch (name) {
    case "list_services": {
      const res = await (ctx.fetch ?? fetch)(new URL("/", ctx.apiBase).toString());
      const catalog = (await res.json()) as { endpoints?: { endpoint: string; price: string; flow: string; description?: string }[] };
      const lines = (catalog.endpoints ?? []).map(
        (e) => `${e.endpoint}  ${e.price}  (${e.flow === "upfront" ? "önce tahsil edilir" : "sadece başarılı cevapta tahsil edilir"})  ${e.description ?? ""}`,
      );
      return { content: lines.join("\n") || "katalog boş", isError: false };
    }

    case "call_paid_api": {
      const path = obj.path;
      if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
        return { content: "path '/' ile başlayan bir yol olmalı (örn. /api/joke)", isError: true };
      // Model sadece yapılandırılmış API'ye istek atabilir; başka bir siteye para gönderemez.
      const url = new URL(path, ctx.apiBase);
      if (url.origin !== new URL(ctx.apiBase).origin) return { content: "sadece yapılandırılmış API çağrılabilir", isError: true };

      try {
        const res = await ctx.paidFetch(url.toString());
        const body = (await res.text()).slice(0, MAX_BODY);
        const receiptHeader = res.headers.get(HEADERS.paymentResponse);
        const receipt = receiptHeader ? decodeHeader<SettleResponse>(receiptHeader) : undefined;
        const paid = receipt?.success ? { amount: receipt.amount ?? "0", tx: receipt.transaction } : undefined;
        const note = paid
          ? `ödendi: ${fmt(paid.amount)} (tx ${paid.tx})`
          : res.status >= 400
            ? "ödeme tahsil edilmedi (imzalı çek süresi dolana kadar bütçede ayrılmış kalır)"
            : "ücretsiz";
        return { content: `HTTP ${res.status}\n${note}\n\n${body}`, isError: res.status >= 400, paid };
      } catch (e) {
        if (e instanceof BudgetExceededError)
          return { content: `bütçe yetersiz, ödeme yapılmadı: kalan ${fmt(e.limit > e.used ? e.limit - e.used : 0n)}, istenen ${fmt(e.requested)}`, isError: true };
        if (e instanceof PolicyRejectedError)
          return { content: `harcama politikası ödemeyi reddetti: ${e.rejections.map((r) => r.reason).join("; ") || e.message}`, isError: true };
        return { content: `istek başarısız: ${(e as Error).message}`, isError: true };
      }
    }

    case "check_budget": {
      const { ledger, blocklist } = ctx.paidFetch;
      const entries = await ledger.entries();
      const remaining = await ledger.remaining();
      const used = await ledger.used();
      const recent = entries.slice(-10).map((e) => `${e.status.padEnd(8)} ${fmt(e.amount)}  ${new URL(e.url).pathname}${new URL(e.url).search}`);
      const blocked = (await blocklist.entries())
        .filter((b) => b.banned || b.activeStrikes > 0)
        .map((b) => `${b.kind} ${b.value}: ${b.banned ? `YASAKLI (${describeBan(b.bannedUntil)})` : `${b.activeStrikes} ceza puanı`}`);
      return {
        content: [
          `kullanılan (ayrılmış dahil): ${fmt(used)}`,
          `kalan: ${remaining === undefined ? "sınırsız" : fmt(remaining)}`,
          `son harcamalar:\n${recent.join("\n") || "(yok)"}`,
          `kara liste:\n${blocked.join("\n") || "(boş)"}`,
        ].join("\n"),
        isError: false,
      };
    }

    default:
      return { content: `bilinmeyen araç: ${name}`, isError: true };
  }
}
