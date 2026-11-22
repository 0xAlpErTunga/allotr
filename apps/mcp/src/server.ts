// MCP kabuğu: araç mantığını (tools.ts) MCP protokolüyle dışarı açar. HTTP üzerinden, durumsuz (stateless):
// her istek için yeni bir sunucu + taşıma; durum (görev, paylar) araçların arkasındaki defterde.

import { Hono } from "hono";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Tools, ToolResult } from "./tools.ts";

// Orkestratör modele sunucunun nasıl kullanılacağını anlatan talimat (MCP "instructions").
export const INSTRUCTIONS = `40two: alt agent'larla çalışan bir orkestratör için ödeme ve bütçe araçları.
Ücretli servisler x402 ile otomatik ödenir (Base Sepolia test ağı, test USDC). Kullanıcının parası kendi cüzdanında kalır;
bu sunucu sadece kullanıcının verdiği izin dahilinde harcayabilir.

Akış:
1. Kullanıcı bir görev ve bütçe verdiğinde start_task ile başlat.
2. list_services ile servisleri ve fiyatları gör; görevi alt agent'lara böl ve allocate_budget ile her birine pay ayır.
3. Her alt agent'a kendi agent adını (ör. "arastirmaci-1") ver; alt agent ücretli çağrıları paid_fetch ile, KENDİ adıyla yapsın.
4. check_budget ile harcamayı izle; işi biten alt agent'ın kalan payını release_budget ile geri al, gerekirse yeniden dağıt.
5. İş bitince end_task ile görevi kapat ve kullanıcıya bütçe raporu ver. Kullanıcı açıkça "parayı geri gönder / kapat" derse
   end_task'ı refund: true ile çağır; demezse cüzdandaki küçük tampon sonraki görev için bekler ve uzun süre kullanılmazsa otomatik iade edilir.
Kurallar: bütçeyi aşmaya çalışma; bir ödeme reddedilirse sebebini kullanıcıya açıkla; aynı veriyi tekrar satın alma.`;

const text = (r: ToolResult) => ({ content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true } : {}) });

export function buildMcpServer(tools: Tools): McpServer {
  const server = new McpServer({ name: "40two", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "start_task",
    {
      description: "Yeni bir görev başlatır ve toplam bütçesini belirler (USDC). Önceki görevin payları kapanır.",
      inputSchema: { title: z.string().min(1).describe("görevin kısa adı"), budget_usdc: z.string().describe('toplam bütçe, ör. "0.40"') },
    },
    async (args) => text(await tools.start_task(args)),
  );

  server.registerTool(
    "check_budget",
    { description: "Görev bütçesini, dağıtılan/harcanan miktarları, alt agent paylarını ve harcama cüzdanını gösterir." },
    async () => text(await tools.check_budget()),
  );

  server.registerTool(
    "allocate_budget",
    {
      description: "Bir alt agent'ın payını belirtilen miktar kadar artırır (yoksa oluşturur). Dağıtılmamış bütçeyi aşamaz.",
      inputSchema: { agent: z.string().min(1).describe('alt agent adı, ör. "arastirmaci-1"'), amount_usdc: z.string().describe('ör. "0.15"') },
    },
    async (args) => text(await tools.allocate_budget(args)),
  );

  server.registerTool(
    "release_budget",
    {
      description: "Alt agent'ın harcanmamış payını havuza geri verir.",
      inputSchema: { agent: z.string().min(1) },
    },
    async (args) => text(await tools.release_budget(args)),
  );

  server.registerTool(
    "end_task",
    {
      description:
        "Görevi kapatır ve özetini döner. refund: true ise harcama cüzdanında kalan para hemen kullanıcının cüzdanına iade edilir " +
        "(sadece kullanıcı isterse); aksi hâlde küçük tampon sonraki görev için bekler.",
      inputSchema: { refund: z.boolean().optional().describe("kalan parayı şimdi kullanıcıya iade et") },
    },
    async (args) => text(await tools.end_task(args)),
  );

  server.registerTool(
    "list_services",
    { description: "Ücretli servis kataloğunu fiyatlarıyla listeler (ücretsiz)." },
    async () => text(await tools.list_services()),
  );

  server.registerTool(
    "paid_fetch",
    {
      description:
        "Bir alt agent adına ücretli servisi çağırır; 402 gelirse ödeme o agent'ın payından otomatik yapılır. " +
        "Pay yetmezse ödeme yapılmaz ve sebebi döner. Sonuç: HTTP durumu, ödenen tutar, kalan pay ve gövde.",
      inputSchema: {
        agent: z.string().min(1).describe("çağrıyı yapan alt agent'ın adı (kendi adı)"),
        path: z.string().describe('"/" ile başlayan yol ve sorgu, ör. /api/weather?city=izmir'),
      },
    },
    async (args) => text(await tools.paid_fetch(args)),
  );

  return server;
}

// HTTP: POST /mcp (durumsuz). GET/DELETE oturum gerektirdiği için durumsuz modda desteklenmez.
export function createMcpApp(tools: Tools) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  app.post("/mcp", async (c) => {
    const server = buildMcpServer(tools);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  app.on(["GET", "DELETE"], "/mcp", (c) => c.json({ error: "durumsuz sunucu: sadece POST /mcp" }, 405));
  return app;
}
