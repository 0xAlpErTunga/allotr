// facilitator.allotr.xyz → the internal facilitator (127.0.0.1:4020).
//
// On Fly there's one container and one external port (the MCP service). Requests arriving with the facilitator domain are split off here
// without ever entering the MCP's own routes (OAuth, panel, /mcp) and forwarded to the facilitator process. The facilitator isn't exposed.
//   - Only facilitator endpoints pass: GET / /supported /pricing, POST /verify /settle; everything else 404.
//   - The x-allotr-client-ip the client sent is DROPPED and replaced with the real client IP (the facilitator's rate limits
//     use this header; it trusts the header only when coming from 127.0.0.1).
//   - Forwarded headers: content-type, authorization, accept. Returned: content-type, www-authenticate, retry-after.

const ROUTES = new Set(["GET /", "GET /supported", "GET /pricing", "POST /verify", "POST /settle"]);

export function facilitatorProxy(o: {
  host: string; // e.g. facilitator.allotr.xyz
  target: string; // e.g. http://127.0.0.1:4020
  clientIp: (req: Request) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const host = o.host.toLowerCase();
  const target = o.target.replace(/\/+$/, "");
  const http = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 90_000; // a settlement waits for the receipt

  /** Is this request for the facilitator domain? Null otherwise (the MCP app handles it). */
  return (req: Request): Promise<Response> | null => {
    const reqHost = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
    if (reqHost !== host) return null;
    return (async () => {
      const url = new URL(req.url);
      if (!ROUTES.has(`${req.method} ${url.pathname}`))
        return Response.json({ error: "not found", endpoints: [...ROUTES] }, { status: 404 });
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
      if (!r) return Response.json({ error: "couldn't reach the facilitator" }, { status: 502 });
      const out = new Headers();
      for (const h of ["content-type", "www-authenticate", "retry-after"]) {
        const v = r.headers.get(h);
        if (v) out.set(h, v);
      }
      return new Response(r.body, { status: r.status, headers: out });
    })();
  };
}
