// An admin's look at what an endpoint answers right now ("Try it" on the Admin page). The panel service can't open a seller's stored
// key, so it sends the sealed copy along and this service makes the call. The seal is bound to the account, the API, the host, the
// endpoint and the place of the key, and to POST for a call with a body: with any of them changed it doesn't open, so nobody can have a key sent somewhere else.
//
// Only the panel service may ask (Bearer SELL_INTERNAL_KEY), and never through the public address. No payment, no sale is counted.

import { createHash, timingSafeEqual } from "node:crypto";
import type { SecretPlace } from "./listing.ts";
import { callUpstream, type UpstreamFetch } from "./upstream.ts";

export const TRY_PATH = "/internal/try";
const MAX_REQUEST = 131_072; // a body for a POST is written as text in here once more, and can double in that
const SHOWN = 20_000; // characters of the answer

export type TryRequest = { account: string; api: string; host: string; place: SecretPlace; path: string; upstreamPath: string; query: [string, string][]; body?: string; secret: string }; // with a body: POST
export type TryAnswer = { ok: true; text: string; cut: boolean } | { ok: false; why: string; status?: number };

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Answers a request for TRY_PATH; undefined for every other request and for everyone who isn't the panel service. */
export function createTry(o: { key: string; open: (r: TryRequest) => string; upstream: UpstreamFetch }) {
  return async (req: Request): Promise<Response | undefined> => {
    if (new URL(req.url).pathname !== TRY_PATH || req.method !== "POST") return undefined;
    // Both ways in from outside leave a mark: the panel's forwarder names the seller's host, Fly names the visitor's IP
    if (req.headers.has("x-allotr-host") || req.headers.has("fly-client-ip")) return undefined;
    if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${o.key}`))) return undefined;
    const answer = (a: TryAnswer, status = 200) => Response.json(a, { status, headers: { "cache-control": "no-store" } });
    let r: TryRequest;
    let secret: string;
    try {
      const text = await req.text();
      if (text.length > MAX_REQUEST) throw new Error("too large");
      r = JSON.parse(text) as TryRequest;
      secret = o.open(r);
    } catch {
      return answer({ ok: false, why: "setup" }, 400);
    }
    const a = await callUpstream(o.upstream, { host: r.host, path: r.upstreamPath, query: r.query, ...(r.body !== undefined ? { body: r.body } : {}), place: r.place, secret });
    if (a.kind === "failed") return answer({ ok: false, why: a.why, ...(a.upstreamStatus ? { status: a.upstreamStatus } : {}) });
    if (a.kind === "client_error") return answer({ ok: false, why: "status", status: a.status });
    const text = new TextDecoder().decode(a.body);
    return answer({ ok: true, text: text.slice(0, SHOWN), cut: text.length > SHOWN });
  };
}
