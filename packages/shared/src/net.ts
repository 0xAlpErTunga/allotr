// SSRF protection for server-side requests to an address a user supplied (Node only; not used in the browser,
// which is why it lives in the `@allotrxyz/shared/net` subpath rather than the main entry).
//
// Used for: fetching CIMD documents (MCP), notifications to a seller's webhook URL (facilitator), and the agent's
// requests to external x402 sellers (MCP `paid_fetch`).

import { lookup as dnsLookup } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
// IPv6: unspecified, loopback, unique local, link local, multicast, NAT64, discard, Teredo and 6to4 (both can tunnel to an
// IPv4 inside), documentation. (IPv4-compatible ::/96 and mapped ::ffff:0:0/96 are checked in isPublicIp: Node's BlockList
// matches those subnets against every IPv4 address.)
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2002::", 16], ["2001:db8::", 32],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** Is this a public (internet-routable) address? IPv4-mapped IPv6 is checked too. */
export function isPublicIp(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  // Only a canonical dotted IPv4 inside ("0177.0.0.1" is octal to some parsers: refused, not guessed)
  if (mapped) return isIP(mapped[1]!) === 4 && !blocked.check(mapped[1]!, "ipv4");
  const v = isIP(ip);
  if (v === 0) return false;
  if (v === 4) return !blocked.check(ip, "ipv4");
  // The same address has many spellings ("0:0:0:0:0:0:7f00:1" = "::7f00:1"): judged on the canonical one.
  const canonical = canonicalIpv6(ip);
  if (!canonical) return false;
  // Any other IPv4 embedded in the low bits (::ffff:7f00:1, ::127.0.0.1, ::7f00:1, ::ffff:0:7f00:1): refused rather than
  // decoded. Nothing routable lives in ::/64, so the whole range is refused.
  if (ipv6Groups(canonical).slice(0, 4).every((g) => g === 0)) return false;
  return !blocked.check(canonical, "ipv6");
}

// The WHATWG URL parser's spelling of an IPv6 address: lowercase hex groups, the longest zero run compressed, no dotted part.
// undefined for what it doesn't accept (e.g. a zone id like "fe80::1%eth0").
function canonicalIpv6(ip: string): string | undefined {
  try {
    return new URL(`http://[${ip}]`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

// The eight 16-bit groups of a canonical IPv6 address.
function ipv6Groups(canonical: string): number[] {
  const [head = "", tail] = canonical.split("::");
  const parse = (s: string) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const a = parse(head);
  if (tail === undefined) return a;
  const b = parse(tail);
  return [...a, ...new Array<number>(Math.max(0, 8 - a.length - b.length)).fill(0), ...b];
}

// ── DNS lookup and fetch that only connect to public addresses ──────────────
// The connection is made to the checked IP (node `lookup` hook): DNS returning a different address between the check
// and the connection (DNS rebinding) doesn't work. For literal IP addresses Node doesn't call `lookup`; those are checked separately.


/** DNS lookup that only resolves to public addresses; an `EPRIVATE` error if any private/local address appears. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as { address: string; family: number }[];
    const bad = list.find((a) => !isPublicIp(a.address));
    if (bad || list.length === 0) return callback(Object.assign(new Error("resolves to a private/local address"), { code: "EPRIVATE" }), "", 0);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

export class SafeFetchError extends Error {}

/** Is the URL suitable for an outbound request? null if so, otherwise the reason. */
export function safeUrlProblem(raw: string | URL): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (u.protocol !== "https:") return "https addresses only";
  if (u.username || u.password) return "the URL can't contain a username/password";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicIp(host)) return "can't be a private/local address";
  return null;
}

export type SafeFetchOptions = {
  timeoutMs?: number; // total time (connection + the whole response); default 20 s
  maxResponseBytes?: number; // response body cap; default 1 MB
  maxRequestBytes?: number; // request body cap; default 16 KB
  userAgent?: string;
  lookup?: LookupFunction; // for tests
  ca?: string; // for tests (self-signed certificate)
};

/**
 * A safe server-side request to an address a user/agent supplied (same signature as fetch; returns a real `Response`).
 * - https only, public IP (the connection goes to the checked IP),
 * - redirects are NOT followed: 3xx is returned as is (so a payment signature isn't carried to another site; the agent calls the new URL itself),
 * - total time and body size are capped, compression isn't requested (the body is read raw).
 */
export function createSafeFetch(o: SafeFetchOptions = {}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const timeoutMs = o.timeoutMs ?? 20_000;
  const maxRes = o.maxResponseBytes ?? 1_000_000;
  const maxReq = o.maxRequestBytes ?? 16_000;
  return (input, init) =>
    new Promise((resolve, reject) => {
      const problem = safeUrlProblem(input);
      if (problem) return reject(new SafeFetchError(problem));
      const url = new URL(input);
      const raw = init?.body;
      if (raw != null && typeof raw !== "string" && !(raw instanceof Uint8Array)) return reject(new SafeFetchError("the request body must be text"));
      const body = raw == null ? undefined : typeof raw === "string" ? Buffer.from(raw) : Buffer.from(raw);
      if (body && body.length > maxReq) return reject(new SafeFetchError(`the request body can be at most ${maxReq} bytes`));

      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      headers["accept-encoding"] = "identity";
      headers["user-agent"] ??= o.userAgent ?? "Allotr/1";
      if (body) headers["content-length"] = String(body.length);

      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        reject(e);
      };
      const timer = setTimeout(() => fail(new SafeFetchError(`timed out (${timeoutMs / 1000} s)`)), timeoutMs);
      init?.signal?.addEventListener("abort", () => fail(new SafeFetchError("request aborted")), { once: true });

      const req = httpsRequest(url, { method: init?.method ?? "GET", headers, lookup: o.lookup ?? publicLookup, ...(o.ca ? { ca: o.ca } : {}) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxRes) return fail(new SafeFetchError(`response too large (at most ${maxRes} bytes)`));
          chunks.push(c);
        });
        res.on("error", (e) => fail(e));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((x) => h.append(k, x));
            else if (v != null) h.set(k, v);
          }
          const status = res.statusCode ?? 502;
          const noBody = status === 204 || status === 205 || status === 304 || init?.method === "HEAD";
          try {
            resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? "", headers: h }));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", (e: NodeJS.ErrnoException) =>
        fail(e.code === "EPRIVATE" ? new SafeFetchError("resolves to a private/local address") : new SafeFetchError(`connection error: ${e.message.slice(0, 160)}`)),
      );
      req.end(body);
    });
}
