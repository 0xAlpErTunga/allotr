// facilitator.allotr.xyz → içerideki facilitator (127.0.0.1:4020).
//
// Fly'da tek kapsayıcı ve tek dış port var (MCP servisi). Facilitator alan adıyla gelen istekler MCP'nin kendi yollarına
// (OAuth, panel, /mcp) hiç girmeden burada ayrılır ve facilitator sürecine iletilir. Facilitator dışarı açılmaz.
//   - Sadece facilitator uçları geçer: GET / /supported /pricing, POST /verify /settle; gerisi 404.
//   - İstemcinin gönderdiği x-allotr-client-ip ATILIR, yerine gerçek istemci IP'si yazılır (facilitator hız sınırları
//     bu başlığa göre; başlığa sadece 127.0.0.1'den gelirken güvenir).
//   - İletilen başlıklar: content-type, authorization, accept. Dönen: content-type, www-authenticate, retry-after.

const ROUTES = new Set(["GET /", "GET /supported", "GET /pricing", "POST /verify", "POST /settle"]);

export function facilitatorProxy(o: {
  host: string; // ör. facilitator.allotr.xyz
  target: string; // ör. http://127.0.0.1:4020
  clientIp: (req: Request) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const host = o.host.toLowerCase();
  const target = o.target.replace(/\/+$/, "");
  const http = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 90_000; // tahsilat makbuz bekler

  /** Bu istek facilitator alan adına mı? Değilse null (MCP uygulaması işler). */
  return (req: Request): Promise<Response> | null => {
    const reqHost = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
    if (reqHost !== host) return null;
    return (async () => {
      const url = new URL(req.url);
      if (!ROUTES.has(`${req.method} ${url.pathname}`))
        return Response.json({ error: "bulunamadı", endpoints: [...ROUTES] }, { status: 404 });
      const headers = new Headers({ "x-allotr-client-ip": o.clientIp(req) });
      for (const h of ["content-type", "authorization", "accept"]) {
        const v = req.headers.get(h);
        if (v) headers.set(h, v);
      }
      const r = await http(`${target}${url.pathname}`, {
        method: req.method,
        headers,
        ...(req.method === "POST" ? { body: await req.arrayBuffer() } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (!r) return Response.json({ error: "facilitator'a ulaşılamadı" }, { status: 502 });
      const out = new Headers();
      for (const h of ["content-type", "www-authenticate", "retry-after"]) {
        const v = r.headers.get(h);
        if (v) out.set(h, v);
      }
      return new Response(r.body, { status: r.status, headers: out });
    })();
  };
}
