// Public domains served by internal processes, on Fly's single container and single external port (the MCP service):
//   facilitator.allotr.xyz → the internal facilitator (127.0.0.1:4020)
//   demo.allotr.xyz        → the sample paid API (127.0.0.1:4021), registered in the seller directory as a verified seller
//
// Requests arriving with one of these domains are split off here without ever entering the MCP's own routes (OAuth, panel, /mcp)
// and forwarded to the internal process, which isn't exposed otherwise.
//   - Only listed endpoints pass; everything else 404.
//   - Only listed request headers are forwarded (no cookies/session); only listed response headers come back.
//   - The facilitator gets the real client IP in x-allotr-client-ip (the value the client sent is DROPPED; the facilitator's
//     rate limits use this header and trust it only when coming from 127.0.0.1).

import { sellDomainClash } from "@allotrxyz/shared";
import { keptRequest } from "@allotrxyz/shared/kept-http";
import { CALLER_HEADER, NOT_CHARGED_HEADER } from "@allotrxyz/sell-proxy/caller";

// Request bodies are capped (the facilitator's own limit is 16 KB too): checked from content-length up front and enforced
// while reading, so a client that lies about or omits the length can't make us buffer more.
export const MAX_PROXY_BODY = 16 * 1024;

class BodyTooLarge extends Error {}

async function readLimited(req: Request, max: number): Promise<ArrayBuffer> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLarge();
  // A declared length is what the HTTP server lets through at most (more than one of the two headers it refuses), so it can be read in one go
  if (declared > 0 && !req.headers.has("transfer-encoding")) {
    const all = await req.arrayBuffer();
    if (all.byteLength > max) throw new BodyTooLarge();
    return all;
  }
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer as ArrayBuffer;
}

type ProxyOptions = {
  host: string; // e.g. facilitator.allotr.xyz
  target: string; // e.g. http://127.0.0.1:4020
  fetch?: typeof fetch;
  timeoutMs?: number;
};

function hostProxy(o: ProxyOptions & {
  name: string; // for error messages
  allowed: (method: string, path: string) => boolean;
  endpoints: string[]; // shown in the 404 body
  requestHeaders: string[];
  responseHeaders: string[];
  extraHeaders?: (req: Request) => Record<string, string>;
  keepQuery: boolean | ((path: string) => boolean);
}) {
  const host = o.host.toLowerCase();
  const target = o.target.replace(/\/+$/, "");
  const timeoutMs = o.timeoutMs ?? 90_000; // a settlement waits for the receipt
  // The answers are small and come from this machine: read whole over a kept connection, which costs a fraction of what fetch does
  type Sent = { method: string; headers: Record<string, string>; body?: Uint8Array<ArrayBuffer>; signal: AbortSignal };
  type Answer = { status: number; headers: { get(name: string): string | null }; body: BodyInit | null };
  const send = o.fetch ?? (async (url: string, s: Sent): Promise<Answer> => {
    const { status, headers, bytes } = await keptRequest(url, s);
    const all = bytes();
    return { status, headers, body: all.length ? new Uint8Array(all) : null };
  });

  /** Is this request for this domain? Null otherwise (the MCP app handles it). */
  return (req: Request): Promise<Response> | null => {
    const reqHost = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
    if (reqHost !== host) return null;
    return (async () => {
      const url = new URL(req.url);
      if (!o.allowed(req.method, url.pathname)) return Response.json({ error: "not found", endpoints: o.endpoints }, { status: 404 });
      const headers = o.extraHeaders?.(req) ?? {};
      for (const h of o.requestHeaders) {
        const v = req.headers.get(h);
        if (v) headers[h] = v;
      }
      let body: ArrayBuffer | undefined;
      if (req.method === "POST") {
        try {
          body = await readLimited(req, MAX_PROXY_BODY);
        } catch (e) {
          if (e instanceof BodyTooLarge) return Response.json({ error: `request body larger than ${MAX_PROXY_BODY} bytes` }, { status: 413 });
          return Response.json({ error: "couldn't read the request body" }, { status: 400 });
        }
      }
      const keep = typeof o.keepQuery === "function" ? o.keepQuery(url.pathname) : o.keepQuery;
      const r: Answer | null = await send(`${target}${url.pathname}${keep ? url.search : ""}`, {
        method: req.method,
        headers,
        ...(body ? { body: new Uint8Array(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (!r) return Response.json({ error: `couldn't reach the ${o.name}` }, { status: 502 });
      const out = new Headers();
      for (const h of o.responseHeaders) {
        const v = r.headers.get(h);
        if (v) out.set(h, v);
      }
      return new Response(r.body, { status: r.status, headers: out });
    })();
  };
}

const FACILITATOR_ROUTES = new Set(["GET /", "GET /supported", "GET /pricing", "POST /verify", "POST /settle", "GET /discovery/resources", "GET /discovery/search"]);

export function facilitatorProxy(o: ProxyOptions & { clientIp: (req: Request) => string }) {
  return hostProxy({
    ...o,
    name: "facilitator",
    allowed: (m, p) => FACILITATOR_ROUTES.has(`${m} ${p}`),
    endpoints: [...FACILITATOR_ROUTES],
    requestHeaders: ["content-type", "authorization", "accept"],
    // extension-responses: the facilitator's note to the seller's server about the discovery extension (on /settle)
    responseHeaders: ["content-type", "www-authenticate", "retry-after", "extension-responses", "cache-control", "access-control-allow-origin"],
    extraHeaders: (req) => ({ "x-allotr-client-ip": o.clientIp(req) }),
    // Only the catalog reads take a query string (filters, the search text)
    keepQuery: (p) => p.startsWith("/discovery/"),
  });
}

// The sample API: GET only (catalog, the paid /api/* endpoints, the directory proof). The x402 headers pass both ways
// (PAYMENT-SIGNATURE in, PAYMENT-REQUIRED / PAYMENT-RESPONSE out); the query string is kept (/api/weather?city=…).
export function demoProxy(o: ProxyOptions) {
  return hostProxy({
    ...o,
    name: "demo API",
    allowed: (m, p) => m === "GET" && (p === "/" || p === "/openapi.json" || p === "/.well-known/allotr.json" || /^\/api\/[a-z]+$/.test(p)),
    endpoints: ["GET /", "GET /api/*", "GET /openapi.json", "GET /.well-known/allotr.json"],
    requestHeaders: ["accept", "payment-signature"],
    responseHeaders: ["content-type", "payment-required", "payment-response", "access-control-expose-headers"],
    keepQuery: true,
    // A paid call runs the handler AND the facilitator's settle (up to 90 s waiting for the receipt): wait longer than that.
    timeoutMs: o.timeoutMs ?? 95_000,
  });
}

// Selling without code: every name under the sell domain (weather.<sell domain>) → the sell proxy on this machine
// (127.0.0.1:4050), which finds the seller by the host name: fetch can't set the Host header, so the name goes
// in x-allotr-host, which the proxy believes only from this machine. The proxy judges the request itself;
// here only what it needs goes in (the payment, a POST's small body and its type, its own loop mark, the buyer's IP, our own agents' signed note) and only its headers come back.
// `ours`: the environment with our own hosts; a sell domain at or above one of them is refused here too, whatever the start checked.
export function sellProxy(o: { domain: string; target: string; ours: Record<string, string | undefined>; clientIp: (req: Request) => string; fetch?: typeof fetch; timeoutMs?: number }) {
  const domain = o.domain.toLowerCase();
  const clash = sellDomainClash(domain, o.ours);
  if (clash) throw new Error(`the sellers' domain ${domain} would take over ${clash}`);
  const target = o.target.replace(/\/+$/, "");
  const http = o.fetch ?? fetch;
  return (req: Request): Promise<Response> | null => {
    const host = (req.headers.get("host") ?? "").slice(0, 260).toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
    if (host !== domain && !host.endsWith(`.${domain}`)) return null;
    return (async () => {
      const length = req.headers.get("content-length");
      let body: ArrayBuffer | undefined;
      if ((length !== null && length !== "0") || req.headers.has("transfer-encoding")) {
        if (req.method !== "POST") return Response.json({ error: "a request here has no body; use the declared inputs" }, { status: 400 });
        try {
          body = await readLimited(req, MAX_PROXY_BODY);
        } catch (e) {
          return e instanceof BodyTooLarge ? Response.json({ error: "the request is too large" }, { status: 413 }) : Response.json({ error: "couldn't read the request body" }, { status: 400 });
        }
      }
      const url = new URL(req.url);
      const headers: Record<string, string> = { "x-allotr-host": host, "x-allotr-client-ip": o.clientIp(req) };
      for (const h of ["payment-signature", "x-allotr-sell", CALLER_HEADER, ...(body ? ["content-type"] : [])]) {
        const v = req.headers.get(h);
        if (v !== null) headers[h] = v;
      }
      // Longer than the proxy's own longest wait: the seller's API (12 s) plus the settlement and its retries. A buyer who hangs up ends it too: the
      // proxy then knows that nobody is there to get the answer, and doesn't ask for the money if it hasn't yet
      const r = await http(`${target}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}), redirect: "manual", signal: AbortSignal.any([req.signal, AbortSignal.timeout(o.timeoutMs ?? 170_000)]) }).catch(() => null);
      if (!r) return Response.json({ error: "couldn't reach the sell proxy" }, { status: 502 });
      const out = new Headers();
      for (const h of ["content-type", "cache-control", "x-content-type-options", "content-security-policy", "referrer-policy", "strict-transport-security",
        "payment-required", "payment-response", "access-control-expose-headers", "retry-after", "allow", NOT_CHARGED_HEADER]) {
        const v = r.headers.get(h);
        if (v !== null) out.set(h, v);
      }
      return new Response(req.method === "HEAD" ? null : r.body, { status: r.status, headers: out });
    })();
  };
}
