// SSRF protection for server-side requests to an address a user supplied (Node only; not used in the browser,
// which is why it lives in the `@allotrxyz/shared/net` subpath rather than the main entry).
//
// Used for: fetching CIMD documents (MCP), notifications to a seller's webhook URL (facilitator), and the agent's
// requests to external x402 sellers (MCP `paid_fetch`).

import { canonicalIpv6, ipv6Groups } from "./ip.ts";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
// IPv6: only 2000::/3 is given out for the internet (isPublicIp). Inside it: special purposes including Teredo, 6to4 (both can tunnel
// to an IPv4 inside), documentation.
for (const [net, bits] of [["2001::", 23], ["2002::", 16], ["2001:db8::", 32], ["3fff::", 20]] as const) blocked.addSubnet(net, bits, "ipv6");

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
  // Everything outside 2000::/3: loopback, unique local, link and site local, multicast, NAT64, and any other IPv4 embedded in the low
  // bits (::ffff:7f00:1, ::127.0.0.1, ::7f00:1, ::ffff:0:7f00:1), refused rather than decoded.
  if (ipv6Groups(canonical)[0]! >> 13 !== 1) return false;
  return !blocked.check(canonical, "ipv6");
}

// ── DNS lookup and fetch that only connect to public addresses ──────────────
// The connection is made to the checked IP (node `lookup` hook): DNS returning a different address between the check
// and the connection (DNS rebinding) doesn't work. For literal IP addresses Node doesn't call `lookup`; those are checked separately.


// Asked directly, not through dns.lookup: that one takes a thread of the few the whole process has, for as long as the name server keeps
// silent, and the services' own requests would wait behind a stranger's name.
const resolver = new Resolver({ timeout: 2_500, tries: 2 });

/** The addresses of a name; an `EPRIVATE` error if any of them is private/local. */
export async function publicAddresses(hostname: string, family?: number | string): Promise<{ address: string; family: number }[]> {
  const isLocal = Object.assign(new Error("resolves to a private/local address"), { code: "EPRIVATE" });
  if (/(?:^|\.)localhost\.?$/i.test(hostname)) throw isLocal;
  const asked = await Promise.allSettled([
    family === 6 || family === "IPv6" ? [] : resolver.resolve4(hostname).then((l) => l.map((address) => ({ address, family: 4 }))),
    family === 4 || family === "IPv4" ? [] : resolver.resolve6(hostname).then((l) => l.map((address) => ({ address, family: 6 }))),
  ]);
  const list = asked.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
  const failed = asked.find((a) => a.status === "rejected");
  if (!list.length && failed) throw failed.reason;
  if (!list.length || list.some((a) => !isPublicIp(a.address))) throw isLocal;
  return list;
}

/** DNS lookup that only resolves to public addresses; an `EPRIVATE` error if any private/local address appears. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  void publicAddresses(hostname, options.family).then(
    (list) => ((options as { all?: boolean }).all ? (callback as unknown as (e: null, a: typeof list) => void)(null, list) : callback(null, list[0]!.address, list[0]!.family)),
    (e: NodeJS.ErrnoException) => callback(e, "", 0),
  );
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

const PACE_MS = 3000;

export type SafeFetchOptions = {
  timeoutMs?: number; // total time (connection + the whole response); default 20 s
  maxResponseBytes?: number; // response body cap; default 1 MB. It may come in a tenth as many pieces
  maxRequestBytes?: number; // request body cap; default 16 KB
  userAgent?: string;
  lookup?: LookupFunction; // for tests
  ca?: string; // for tests (self-signed certificate)
};

/**
 * For an answer that has already been paid for: one that goes over maxResponseBytes isn't thrown away.
 * `room` is asked once, when that size is reached, for leave to read on up to `maxBytes` (nothing is read meanwhile; the signal says that
 * the download has ended in the meantime). Without leave, when there is more than `maxBytes`, when the time runs out later on, the seller
 * sends slower than `minBytesPerSecond` or breaks off, what has arrived is the answer and `onCut` is called.
 */
export type LargerAnswer = { maxBytes: number; minBytesPerSecond?: number; room: (over: AbortSignal) => Promise<boolean>; onCut: (why: CutReason) => void };
/** Larger than `maxBytes` | no leave (in time) | too slow or out of time | the seller broke off. */
export type CutReason = "size" | "room" | "time" | "broken";

/**
 * A safe server-side request to an address a user/agent supplied (same signature as fetch; returns a real `Response`).
 * - https only, public IP (the connection goes to the checked IP),
 * - redirects are NOT followed: 3xx is returned as is (so a payment signature isn't carried to another site; the agent calls the new URL itself),
 * - total time and body size are capped, compression isn't requested (the body is read raw).
 */
export function createSafeFetch(o: SafeFetchOptions = {}): (input: string | URL, init?: RequestInit, larger?: LargerAnswer) => Promise<Response> {
  const timeoutMs = o.timeoutMs ?? 20_000;
  const maxRes = o.maxResponseBytes ?? 1_000_000;
  const maxReq = o.maxRequestBytes ?? 16_000;
  const maxPieces = Math.max(10_000, maxRes / 10);
  return (input, init, larger) =>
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
      let req: ReturnType<typeof httpsRequest> | undefined; // stays undefined when the request can't even be built (it throws)
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pace);
        over.abort();
        req?.destroy();
        reject(e);
      };
      let cut: ((why: CutReason) => void) | undefined; // set once the ordinary size is reached: from then on nothing throws the answer away
      let asking = false;
      let pace: ReturnType<typeof setInterval> | undefined;
      const over = new AbortController();
      const outOfTime = () => (cut ? cut(asking ? "room" : "time") : fail(new SafeFetchError(`timed out (${timeoutMs / 1000} s)`)));
      let timer = setTimeout(outOfTime, timeoutMs);
      init?.signal?.addEventListener("abort", () => fail(new SafeFetchError("request aborted")), { once: true });

      req = httpsRequest(url, { method: init?.method ?? "GET", headers, lookup: o.lookup ?? publicLookup, ...(o.ca ? { ca: o.ca } : {}) }, (res) => {
        // Copied into one buffer that grows: a body sent a byte at a time would otherwise stay here as a million small objects, which
        // take two hundred times the memory the size cap allows for.
        let answer = Buffer.alloc(0);
        let size = 0;
        let pieces = 0;
        let cap = maxRes;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(pace);
          over.abort();
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((x) => h.append(k, x));
            else if (v != null) h.set(k, v);
          }
          const status = res.statusCode ?? 502;
          const noBody = status === 204 || status === 205 || status === 304 || init?.method === "HEAD";
          try {
            const all = answer.subarray(0, size);
            // A large one is handed on as it is: the Response would make a copy of it
            const body = noBody ? null : size <= maxRes ? all : new ReadableStream({ start: (c) => (c.enqueue(all), c.close()) });
            resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers: h }));
          } catch (e) {
            reject(e);
          }
        };
        const stop = (why: CutReason) => {
          if (settled) return;
          larger!.onCut(why);
          finish();
          req?.destroy();
        };
        const add = (c: Buffer) => {
          if (size + c.length > answer.length) {
            const more = Buffer.allocUnsafe(Math.min(cap, Math.max(size + c.length, 2 * answer.length, 16_384)));
            answer.copy(more, 0, 0, size);
            answer = more;
          }
          size += c.copy(answer, size);
        };
        const take = (c: Buffer) => {
          if (settled) return;
          if (++pieces > maxPieces) return larger ? stop("size") : fail(new SafeFetchError("response too large (sent in too many small pieces)"));
          if (size + c.length <= cap) return add(c);
          if (!larger) return fail(new SafeFetchError(`response too large (at most ${maxRes} bytes)`));
          if (cap > maxRes || larger.maxBytes <= maxRes) return add(c.subarray(0, cap - size)), stop("size");
          // The first time over the ordinary size: wait for leave to read on. What is here already is the answer if that takes too long.
          res.pause();
          cut = stop;
          asking = true;
          void larger.room(over.signal).catch(() => false).then((ok) => {
            if (settled) return;
            if (!ok) return add(c.subarray(0, cap - size)), stop("room");
            asking = false;
            cap = larger.maxBytes;
            // The whole room at once if the seller says how much is coming, instead of growing step by step
            const said = Math.min(cap, Number(res.headers["content-length"]) || 0);
            if (said > answer.length) {
              const more = Buffer.allocUnsafe(said);
              answer.copy(more, 0, 0, size);
              answer = more;
            }
            clearTimeout(timer);
            timer = setTimeout(outOfTime, timeoutMs);
            // One that sends next to nothing would keep others waiting for as long as the time limit allows
            const slowest = larger.minBytesPerSecond ?? 0, from = size, began = performance.now();
            if (slowest) pace = setInterval(() => size - from < (slowest * (performance.now() - began)) / 1000 && stop("time"), PACE_MS);
            pieces--; // the same piece again
            take(c);
            res.resume();
          });
        };
        res.on("data", take);
        res.on("error", (e) => (cut ? cut("broken") : fail(e)));
        res.on("end", finish);
      });
      req.on("error", (e: NodeJS.ErrnoException) =>
        cut ? cut("broken") : fail(e.code === "EPRIVATE" ? new SafeFetchError("resolves to a private/local address") : new SafeFetchError(`connection error: ${e.message.slice(0, 160)}`)),
      );
      req.end(body);
    });
}
