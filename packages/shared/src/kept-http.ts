// Requests to our own fixed addresses (the RPC providers, a service on this machine) over connections that are kept open. Node only, so it
// lives in the `@allotrxyz/shared/kept-http` subpath.
//
// A payment asks the chain about fifteen times. The global fetch does each with streams, header objects and copies that nobody here needs:
// that was a good part of the processor time of a payment. This sends one body, reads one body, and nothing else:
//   - no redirects are followed and no compressed answers are asked for (one that comes as gzip anyway is unpacked, within `maxBytes`),
//   - an answer larger than `maxBytes` ends the connection,
//   - the caller's signal ends the request at any point, also while the answer is being read.
// Never for an address a user supplied: that is what net.ts is for.

import { Agent as HttpAgent, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { gunzipSync } from "node:zlib";

/** A connection nobody used for this long is closed by us, before the other side does it while we are sending. */
const IDLE_MS = 15_000;
const MAX_BYTES = 10 * 1024 * 1024;

const agents = {
  "http:": { agent: new HttpAgent({ keepAlive: true, timeout: IDLE_MS }), request: httpRequest },
  "https:": { agent: new HttpsAgent({ keepAlive: true, timeout: IDLE_MS }), request: httpsRequest },
};

export type KeptAnswer = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  body: null; // read already
  bytes(): Buffer;
  text(): Promise<string>;
  json(): Promise<unknown>;
};
export type KeptRequest = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal | null; maxBytes?: number };

export function keptRequest(url: string, o: KeptRequest = {}): Promise<KeptAnswer> {
  return new Promise((resolve, reject) => {
    const { signal } = o;
    if (signal?.aborted) return reject(signal.reason);
    const to = new URL(url);
    const via = agents[to.protocol as keyof typeof agents];
    if (!via) return reject(new Error(`unsupported protocol ${to.protocol}`));
    const headers: OutgoingHttpHeaders = { "accept-encoding": "identity", ...o.headers };
    if (o.body !== undefined) headers["content-length"] = Buffer.byteLength(o.body);
    const max = o.maxBytes ?? MAX_BYTES;

    const end = (settle: () => void) => {
      signal?.removeEventListener("abort", aborted);
      settle();
    };
    const fail = (e: unknown) => {
      end(() => reject(e));
      req.destroy();
    };
    const aborted = () => fail(signal!.reason);

    const req = via.request(to, { method: o.method ?? "GET", agent: via.agent, headers }, (res: IncomingMessage) => {
      const encoding = res.headers["content-encoding"];
      const gzip = encoding === "gzip";
      if (encoding !== undefined && encoding !== "identity" && !gzip) return fail(new Error(`the answer is compressed (${encoding}), which wasn't asked for`));
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (part: Buffer) => {
        size += part.length;
        if (size > max) return fail(new Error(`the answer is larger than ${max} bytes`));
        parts.push(part);
      });
      res.on("error", fail); // also a connection that ends in the middle of the answer
      res.on("end", () => {
        let all = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
        try {
          if (gzip) all = gunzipSync(all, { maxOutputLength: max });
        } catch (e) {
          return fail(e);
        }
        const status = res.statusCode ?? 0;
        end(() => resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: res.statusMessage ?? "",
          headers: { get: (name) => { const v = res.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v; } },
          body: null,
          bytes: () => all,
          text: async () => all.toString("utf8"),
          json: async () => JSON.parse(all.toString("utf8")) as unknown,
        }));
      });
    });
    req.on("error", fail);
    signal?.addEventListener("abort", aborted, { once: true });
    req.end(o.body);
  });
}

/** For viem's `http` transport (`fetchFn`), which only reads what is in `KeptAnswer`. */
export const keptFetch = ((url: string | URL | Request, init?: RequestInit) =>
  keptRequest(String(url), init as KeptRequest)) as unknown as typeof fetch;
