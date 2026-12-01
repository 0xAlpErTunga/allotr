// MCP kabuğu: araç mantığını (tools.ts) MCP protokolüyle dışarı açar. HTTP üzerinden, durumsuz (stateless):
// her istek için yeni bir sunucu + taşıma; durum (görev, paylar) araçların arkasındaki defterde.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { isHex, type Address, type Hex } from "viem";
import { ApprovalError, decisionDomain, decisionTypes, firstValidSigner, verifyDecision, type DecisionVerifier } from "./approvals.ts";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Tools, ToolResult } from "./tools.ts";
import type { HistoryFilter } from "./store.ts";
import { SELLER_MODES, SUSPENDED_ACTIONS, settingsTypes, type SettingsVerifier } from "./settings.ts";

// Orkestratör modele sunucunun nasıl kullanılacağını anlatan talimat (MCP "instructions").
export const INSTRUCTIONS = `Allotr: alt agent'larla çalışan bir orkestratör için ödeme ve bütçe araçları.
Ücretli servisler x402 ile otomatik ödenir (Base Sepolia test ağı, test USDC). Kullanıcının parası kendi cüzdanında kalır;
bu sunucu sadece kullanıcının verdiği izin dahilinde harcayabilir.

Akış:
1. Kullanıcı bir görev ve bütçe verdiğinde start_task ile başlat. Dönen görev numarasını (task_id) bu görevdeki TÜM
   çağrılarda ver; alt agent'lara da agent adlarıyla birlikte ilet. Aynı sunucuya başka oturumlar da bağlı olabilir:
   başka bir görev numarasına asla dokunma.
2. list_services ile servisleri ve fiyatları gör; görevi alt agent'lara böl ve allocate_budget ile her birine pay ayır.
3. Her alt agent'a kendi agent adını (ör. "arastirmaci-1") ver; alt agent ücretli çağrıları paid_fetch ile, KENDİ adıyla yapsın.
4. Büyük bir ödeme (görev bütçesinin %25'inden fazlası) ya da duraklatılmış bir alt agent'ın ödemesi "ONAY GEREKİYOR (#id)"
   döner: ödeme yapılmamıştır. Kullanıcıya hangi ödemenin neden onay beklediğini söyle ve Allotr web panelinden cüzdanıyla
   onaylamasını iste; kullanıcı onayladığını söyleyince aynı paid_fetch çağrısını tekrarla. Onayı sen veremezsin.
   "⚠ olağandışı davranış" (alt agent duraklatıldı) satırlarını kullanıcıya aktar. "ⓘ dikkat" (ör. aynı veriyi tekrar alma)
   gördüğünde gereksiz tekrarları durdur. "ⓘ bilgi" alt agent'ın payının %50/%80/%100'ünü harcadığını söyler: beklenen buysa
   devam et, değilse kalan payı release_budget ile geri al.
5. check_budget ile harcamayı izle; işi biten alt agent'ın kalan payını release_budget ile geri al, gerekirse yeniden dağıt.
6. İş bitince end_task (task_id ile) görevi kapat ve kullanıcıya bütçe raporu ver. Kullanıcı açıkça "parayı geri gönder / kapat" derse
   end_task'ı refund: true ile çağır; demezse cüzdandaki küçük tampon sonraki görev için bekler ve uzun süre kullanılmazsa otomatik iade edilir.
Kurallar: bütçeyi aşmaya çalışma; bir ödeme reddedilirse sebebini kullanıcıya açıkla; aynı veriyi tekrar satın alma.`;

const text = (r: ToolResult) => ({ content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true } : {}) });

export function buildMcpServer(tools: Tools): McpServer {
  const server = new McpServer({ name: "Allotr", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "start_task",
    {
      description: "Yeni bir görev başlatır ve toplam bütçesini belirler (USDC); görev numarası (task_id) döner. Diğer açık görevlere dokunmaz.",
      inputSchema: { title: z.string().min(1).describe("görevin kısa adı"), budget_usdc: z.string().describe('toplam bütçe, ör. "0.40"') },
    },
    async (args) => text(await tools.start_task(args)),
  );

  server.registerTool(
    "check_budget",
    {
      description: "Görev bütçesini, dağıtılan/harcanan miktarları, alt agent paylarını ve harcama cüzdanını gösterir. task_id verilmezse ve birden çok görev açıksa hepsinin özetini verir.",
      inputSchema: { task_id: z.number().int().positive().optional().describe("start_task'ın döndürdüğü görev numarası (tek açık görev varsa verilmeyebilir)"), },
    },
    async (args) => text(await tools.check_budget(args)),
  );

  server.registerTool(
    "allocate_budget",
    {
      description: "Bir alt agent'ın payını belirtilen miktar kadar artırır (yoksa oluşturur). Dağıtılmamış bütçeyi aşamaz.",
      inputSchema: { task_id: z.number().int().positive().optional().describe("start_task'ın döndürdüğü görev numarası (tek açık görev varsa verilmeyebilir)"), agent: z.string().min(1).describe('alt agent adı, ör. "arastirmaci-1"'), amount_usdc: z.string().describe('ör. "0.15"') },
    },
    async (args) => text(await tools.allocate_budget(args)),
  );

  server.registerTool(
    "release_budget",
    {
      description: "Alt agent'ın harcanmamış payını havuza geri verir.",
      inputSchema: { task_id: z.number().int().positive().optional().describe("start_task'ın döndürdüğü görev numarası (tek açık görev varsa verilmeyebilir)"), agent: z.string().min(1) },
    },
    async (args) => text(await tools.release_budget(args)),
  );

  server.registerTool(
    "end_task",
    {
      description:
        "Görevi kapatır ve özetini döner. refund: true ise harcama cüzdanında kalan para hemen kullanıcının cüzdanına iade edilir " +
        "(sadece kullanıcı isterse); aksi hâlde küçük tampon sonraki görev için bekler.",
      inputSchema: { task_id: z.number().int().positive().optional().describe("start_task'ın döndürdüğü görev numarası (tek açık görev varsa verilmeyebilir)"), refund: z.boolean().optional().describe("kalan parayı şimdi kullanıcıya iade et") },
    },
    async (args) => text(await tools.end_task(args)),
  );

  server.registerTool(
    "list_services",
    {
      description:
        "Allotr örnek API'sinin ücretli servislerini fiyatlarıyla ve doğrulanmış satıcı dizinini listeler (ücretsiz). " +
        "query ile dizinde arama yapılır (alan adı, hizmet adı, açıklama). Dizinde olmayan x402 servisleri de paid_fetch ile url vererek çağrılabilir.",
      inputSchema: { query: z.string().max(100).optional().describe('dizinde arama, ör. "hava durumu"') },
    },
    async (args) => text(await tools.list_services(args)),
  );

  server.registerTool(
    "paid_fetch",
    {
      description:
        "Bir alt agent adına ücretli (x402) bir servisi çağırır; 402 gelirse ödeme o agent'ın payından otomatik yapılır. " +
        "Herhangi bir https x402 servisi url ile çağrılabilir; list_services'teki Allotr örnek API'si için path yeterli. " +
        "Pay yetmezse ödeme yapılmaz ve sebebi döner. Yönlendirme izlenmez: 3xx dönerse Location'daki adresi kendin çağır. " +
        "Sonuç: HTTP durumu, ödenen tutar, kalan pay ve gövde.",
      inputSchema: {
        task_id: z.number().int().positive().optional().describe("start_task'ın döndürdüğü görev numarası (tek açık görev varsa verilmeyebilir)"),
        agent: z.string().min(1).describe("çağrıyı yapan alt agent'ın adı (kendi adı)"),
        url: z.string().optional().describe("tam adres, ör. https://api.ornek.com/veri?q=izmir (url ya da path'ten biri)"),
        path: z.string().optional().describe('Allotr örnek API\'sine göreli yol, ör. /api/weather?city=izmir (url ya da path\'ten biri)'),
        method: z.enum(["GET", "POST"]).optional().describe("varsayılan GET (body verilirse POST)"),
        body: z.string().max(16000).optional().describe("POST için JSON gövde (metin olarak)"),
      },
    },
    async (args) => text(await tools.paid_fetch(args)),
  );

  return server;
}

export type ApprovalHttpOptions = {
  owner?: Address; // tek kiracılı kullanımda (yerel) kararları imzalayabilecek adres: kök iznin sahibi
  verify: DecisionVerifier;
  verifySettings?: SettingsVerifier; // ayar imzası (verilmezse ayar değiştirilemez)
  chainId: number;
  now?: () => number;
  log?: (line: string) => void; // /mcp'de reddedilen isteklerin günlüğü
};

/** Bir isteğin kiracısı: araçları ve karar imzalayabilecek adresler. */
export type TenantView = { tools: Tools; signers: () => Address[] };
/** İstekten kiracıyı bulur; kimlik yoksa/geçersizse `UnauthorizedError` atar (401). */
export type TenantResolver = (req: Request) => TenantView | Promise<TenantView>;

export class UnauthorizedError extends Error {
  readonly challenge?: string; // WWW-Authenticate başlığı (MCP: Bearer resource_metadata="…", scope="…")
  constructor(message = "kimlik doğrulaması gerekli", challenge?: string) {
    super(message);
    this.name = "UnauthorizedError";
    if (challenge) this.challenge = challenge;
  }
}

// HTTP: POST /mcp (durumsuz). GET/DELETE oturum gerektirdiği için durumsuz modda desteklenmez.
// Onay uç noktaları (web paneli için): GET /approvals, POST /approvals/:id, POST /agents/resume { agent, ... }
// İlk argüman: tek kiracılı kullanımda araçlar (yerel mod, testler) ya da istekten kiracıyı bulan fonksiyon
// (barındırılan mod). Her uç nokta sadece o isteğin kiracısının verisini görür ve değiştirir.
export function createMcpApp(target: Tools | TenantResolver, approval?: ApprovalHttpOptions, corsOrigins: string[] = ["http://localhost:5173"], extraHeaders: string[] = []) {
  const resolve: TenantResolver =
    typeof target === "function" ? target : () => ({ tools: target, signers: () => (approval?.owner ? [approval.owner] : []) });
  const app = new Hono<{ Variables: { tenant: TenantView } }>();
  const now = approval?.now ?? (() => Math.floor(Date.now() / 1000));
  // /mcp'de reddedilen istekler günlüğe (istemci uyumsuzluklarını bulmak için). Jeton/kimlik yazılmaz:
  // sadece yöntem, durum, ilgili başlıklar ve cevabın kısa hata metni.
  if (approval?.log) {
    const log = approval.log;
    app.use("/mcp", async (c, next) => {
      await next();
      if (c.res.status < 400) return;
      if (c.res.status === 401 && !c.req.header("authorization")) return; // jetonsuz ilk istek: normal akış
      const h = (n: string) => (c.req.header(n) ?? "-").slice(0, 120);
      const body = await c.res.clone().text().catch(() => "");
      log(
        `/mcp ${c.req.method} → ${c.res.status} · accept=${h("accept")} · content-type=${h("content-type")} · ` +
          `mcp-protocol-version=${h("mcp-protocol-version")} · session=${c.req.header("mcp-session-id") ? "var" : "yok"} · ` +
          `bearer=${c.req.header("authorization") ? "var" : "yok"} · ua=${h("user-agent")} · cevap=${body.replace(/\s+/g, " ").slice(0, 200)}`,
      );
    });
  }
  app.use("/approvals/*", cors({ origin: corsOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type", ...extraHeaders] }));
  app.use("/approvals", cors({ origin: corsOrigins, allowMethods: ["GET"], allowHeaders: extraHeaders }));
  app.use("/history", cors({ origin: corsOrigins, allowMethods: ["GET"], allowHeaders: extraHeaders }));

  // Kiracı çözümü: /health dışındaki her uç nokta (CORS ön kontrolü hariç).
  for (const path of ["/mcp", "/approvals", "/approvals/*", "/history", "/settings", "/agents/resume"])
    app.use(path, async (c, next) => {
      if (c.req.method === "OPTIONS") return next();
      try {
        c.set("tenant", await resolve(c.req.raw));
      } catch (e) {
        if (e instanceof UnauthorizedError) {
          if (e.challenge) c.header("WWW-Authenticate", e.challenge);
          return c.json({ error: e.message }, 401);
        }
        throw e;
      }
      return next();
    });
  app.use("/settings", cors({ origin: corsOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type", ...extraHeaders] }));
  app.use("/agents/resume", cors({ origin: corsOrigins, allowMethods: ["POST"], allowHeaders: ["content-type", ...extraHeaders] }));

  app.get("/health", (c) => c.json({ ok: true }));
  app.post("/mcp", async (c) => {
    const server = buildMcpServer(c.get("tenant").tools);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  app.on(["GET", "DELETE"], "/mcp", (c) => c.json({ error: "durumsuz sunucu: sadece POST /mcp" }, 405));

  const big = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

  app.get("/approvals", (c) => {
    const { tools, signers } = c.get("tenant");
    return c.json(
      big({
        owner: signers()[0] ?? null, // eski panel alanı (tek imzalayan)
        signers: signers(),
        domain: approval ? decisionDomain(approval.chainId) : null,
        types: decisionTypes,
        pending: tools.approvals.pending(),
        recent: tools.approvals.recent(),
        paused: tools.anomalies.paused(),
        alerts: tools.anomalies.alerts(),
      }),
    );
  });

  const signed = async (t: TenantView, body: { deadline?: unknown; signature?: unknown } | null, action: string, target: string, approve: boolean) => {
    if (!approval) throw new ApprovalError("onay doğrulaması yapılandırılmamış");
    if (!body || typeof body.deadline !== "string" || !/^\d{1,20}$/.test(body.deadline) || !isHex(body.signature))
      throw new ApprovalError("gövde { approve, deadline, signature } olmalı");
    const signers = t.signers();
    if (!signers.length) throw new ApprovalError("bu hesaba bağlı cüzdan yok");
    await verifyDecision(approval.verify, signers, { action, target, approve, deadline: BigInt(body.deadline) }, body.signature as Hex, now());
  };

  app.post("/approvals/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as { approve?: unknown; deadline?: unknown; signature?: unknown } | null;
    try {
      if (!Number.isSafeInteger(id) || typeof body?.approve !== "boolean") throw new ApprovalError("geçersiz istek");
      const t = c.get("tenant");
      await signed(t, body, "payment", `#${id}`, body.approve);
      return c.json(big(t.tools.approvals.decide(id, body.approve)));
    } catch (e) {
      return c.json({ error: (e as Error).message }, e instanceof ApprovalError ? 400 : 500);
    }
  });

  // agent anahtarı "#görev/agent" biçiminde ("/" içerdiği için adres yolunda değil gövdede).
  app.post("/agents/resume", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { agent?: unknown; deadline?: unknown; signature?: unknown } | null;
    try {
      if (!body || typeof body.agent !== "string" || !body.agent) throw new ApprovalError("gövde { agent, deadline, signature } olmalı");
      const t = c.get("tenant");
      await signed(t, body, "resume", body.agent, true);
      return c.json({ resumed: t.tools.anomalies.resume(body.agent), agent: body.agent });
    } catch (e) {
      return c.json({ error: (e as Error).message }, e instanceof ApprovalError ? 400 : 500);
    }
  });

  // Harcama geçmişi (ödemeler, doldurmalar, iadeler; en yeniler önce), isteğin kiracısının. ⚠️ Yerel sürümde
  // kimlik doğrulama yok (sadece 127.0.0.1).
  // Geçmiş + filtre: ?limit&task&kind(payment|topup|refund)&from&to(unix sn)&host(site metni)&agent.
  // Cevapta filtreye uyan tüm kayıtların toplamı (summary) ve filtre seçenekleri (facets, sadece ?facets=1).
  app.get("/history", (c) => {
    const q = (k: string) => c.req.query(k)?.trim() || undefined;
    const int = (k: string) => {
      const v = q(k);
      return v && /^\d{1,12}$/.test(v) ? Number(v) : undefined;
    };
    const limit = Math.min(Math.max(Number(q("limit") ?? 50) || 50, 1), 500);
    const kind = q("kind");
    const task = int("task"), from = int("from"), to = int("to"), host = q("host"), agent = q("agent");
    const filter: HistoryFilter = {
      ...(task !== undefined ? { taskId: task } : {}),
      ...(kind === "payment" || kind === "topup" || kind === "refund" ? { kind } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(host ? { host: host.slice(0, 200) } : {}),
      ...(agent ? { agent: agent.slice(0, 100) } : {}),
    };
    const h = c.get("tenant").tools.history;
    return c.json(big({
      history: h.list({ ...filter, limit }),
      summary: h.summary(filter),
      ...(q("facets") === "1" ? { facets: h.facets() } : {}),
    }));
  });

  // Ayarlar: GET mevcut ayar + sunucu sınırı + imza tipi;
  // POST { target, refillBelow, shareApprovalPct, sellerMode, suspendedAction, approvalPct, deadline, signature } (tutarlar mikro USDC;
  // sellerMode 0 açık / 1 doğrulanmış, suspendedAction 0 uyar / 1 onay / 2 engelle, approvalPct 0 kapalı / 1..100; hepsi dizgi)
  app.get("/settings", async (c) => {
    const { tools, signers } = c.get("tenant");
    await tools.settings.refresh(); // tampon sınırı izinlere bağlı: güncel değer
    return c.json(big({ owner: signers()[0] ?? null, signers: signers(), domain: approval ? decisionDomain(approval.chainId) : null, types: settingsTypes, settings: tools.settings.get(), maxTarget: tools.settings.max }));
  });

  app.post("/settings", async (c) => {
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const num = (v: unknown) => typeof v === "string" && /^\d{1,30}$/.test(v);
    try {
      if (!approval?.verifySettings) throw new ApprovalError("ayar imzası doğrulaması yapılandırılmamış");
      if (!b || !num(b.target) || !num(b.refillBelow) || !num(b.shareApprovalPct) || !num(b.sellerMode) || !num(b.suspendedAction) || !num(b.approvalPct) || !num(b.deadline) || !isHex(b.signature))
        throw new ApprovalError("gövde { target, refillBelow, shareApprovalPct, sellerMode, suspendedAction, approvalPct, deadline, signature } olmalı (dizgi)");
      const msg = {
        target: BigInt(b.target as string), refillBelow: BigInt(b.refillBelow as string),
        shareApprovalPct: BigInt(b.shareApprovalPct as string), sellerMode: BigInt(b.sellerMode as string),
        suspendedAction: BigInt(b.suspendedAction as string), approvalPct: BigInt(b.approvalPct as string), deadline: BigInt(b.deadline as string),
      };
      const sellerMode = SELLER_MODES[Number(msg.sellerMode)];
      const suspendedAction = SUSPENDED_ACTIONS[Number(msg.suspendedAction)];
      if (!sellerMode || msg.sellerMode > 9n) throw new ApprovalError("sellerMode 0 (açık) ya da 1 (doğrulanmış) olmalı");
      if (!suspendedAction || msg.suspendedAction > 9n) throw new ApprovalError("suspendedAction 0 (uyar), 1 (onay) ya da 2 (engelle) olmalı");
      if (msg.deadline < BigInt(now())) throw new ApprovalError("imzanın süresi geçmiş");
      if (msg.shareApprovalPct > 99n) throw new ApprovalError("pay onayı yüzdesi 0 (kapalı) ile 99 arasında olmalı");
      if (msg.approvalPct > 100n) throw new ApprovalError("büyük ödeme onay eşiği 0 (kapalı) ya da 1 ile 100 arasında olmalı");
      const { tools, signers } = c.get("tenant");
      const verifySettings = approval.verifySettings;
      if (!(await firstValidSigner(signers(), (a) => verifySettings(a, msg, b.signature as Hex)))) throw new ApprovalError("imza iznin sahibine (bağlı bir cüzdana) ait değil");
      await tools.settings.refresh();
      const saved = tools.settings.set({ target: msg.target, refillBelow: msg.refillBelow, shareApprovalPct: Number(msg.shareApprovalPct), sellerMode, suspendedAction, approvalPct: Number(msg.approvalPct) }, msg.deadline);
      return c.json(big({ settings: saved }));
    } catch (e) {
      const known = e instanceof ApprovalError || (e as Error).name === "BookError";
      return c.json({ error: (e as Error).message }, known ? 400 : 500);
    }
  });

  return app;
}
