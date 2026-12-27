// One call to a seller's own API, and the judgement of what came back. Used by the proxy for paid calls and by the panel for
// the seller's "Test call".
//
// Nothing the buyer sends reaches the seller except declared inputs, URL-encoded in the query. The host, the path and the
// method are the seller's stored ones. Redirects aren't followed, so the key never travels to another host. Only an
// answer that is plain JSON, small, and doesn't contain the key counts as a success; everything else is an outcome without
// details (connection errors name addresses and ports: those stay out of answers and logs).

import { createSafeFetch } from "@allotrxyz/shared/net";
import { MAX_ANSWER_BYTES, UPSTREAM_TIMEOUT_MS, type SecretPlace } from "./listing.ts";

export type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;
export type UpstreamCall = { host: string; path: string; query: [string, string][]; place: SecretPlace; secret: string };
/**
 * ok: the JSON text to deliver.  client_error: the seller's API says the buyer's input is wrong (400-499).  The rest are the
 * seller's side: `why` is a fixed word for logs and the seller's own panel, never text from the other side.
 */
export type UpstreamResult =
  | { kind: "ok"; body: string }
  | { kind: "client_error"; status: number; body: string | null }
  | { kind: "failed"; status: 502 | 504; why: UpstreamFailure; upstreamStatus?: number };
export type UpstreamFailure = "timeout" | "unreachable" | "too_large" | "status" | "key_refused" | "redirect" | "not_json" | "secret_in_answer";

export const LOOP_HEADER = "x-allotr-sell"; // sent on every call; a request that arrives with it came from us and is refused
const MAX_ERROR_BYTES = 2_000;

export const upstreamFetch = (): UpstreamFetch => createSafeFetch({ timeoutMs: UPSTREAM_TIMEOUT_MS, maxResponseBytes: MAX_ANSWER_BYTES, userAgent: "Allotr-Sell/1" });

/**
 * Local runs only: "api.example.com=http://127.0.0.1:4021" sends calls for that one name to this machine. Anything but a
 * loopback address is refused, so the setting can't open a way into a private network.
 */
export function localUpstream(setting: string | undefined): { host: string; origin: string } | undefined {
  if (!setting) return undefined;
  const m = /^([a-z0-9.-]+)=(http:\/\/127\.0\.0\.1:\d{2,5})$/.exec(setting.trim());
  if (!m) throw new Error('SELL_LOCAL_UPSTREAM must look like "api.example.com=http://127.0.0.1:4021"');
  return { host: m[1]!, origin: m[2]! };
}

export function withLocalUpstream(fetchFn: UpstreamFetch, local: { host: string; origin: string } | undefined): UpstreamFetch {
  if (!local) return fetchFn;
  const prefix = `https://${local.host}/`;
  return (url, init) =>
    url.startsWith(prefix)
      ? fetch(`${local.origin}/${url.slice(prefix.length)}`, { ...init, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
      : fetchFn(url, init);
}

/** Every spelling of the key that would let a reader use it. */
export function secretForms(secret: string): string[] {
  const forms = new Set([secret, encodeURIComponent(secret), new URLSearchParams([["", secret]]).toString().slice(1), JSON.stringify(secret).slice(1, -1)]);
  forms.add(Buffer.from(secret).toString("base64").replace(/=+$/, ""));
  forms.add(Buffer.from(secret).toString("base64url"));
  const scheme = /^(?:bearer|basic|token|apikey|key)\s+(.+)$/i.exec(secret);
  if (scheme) {
    forms.add(scheme[1]!);
    if (/^basic /i.test(secret)) forms.add(Buffer.from(scheme[1]!, "base64").toString("utf8"));
  }
  return [...forms].filter((f) => f.length >= 6);
}

/** Does the text carry the key, as it stands or behind JSON escapes ("\u0073ecret")? */
export function containsSecret(text: string, json: unknown, secret: string): boolean {
  const forms = secretForms(secret);
  const hit = (s: string) => forms.some((f) => s.includes(f));
  if (hit(text)) return true;
  const left: unknown[] = [json]; // a list instead of recursion: an answer can be nested a hundred thousand levels deep
  while (left.length) {
    const v = left.pop();
    if (typeof v === "string") {
      if (hit(v)) return true;
    } else if (typeof v === "object" && v !== null) {
      for (const [k, x] of Object.entries(v)) {
        if (!Array.isArray(v) && hit(k)) return true;
        left.push(x);
      }
    }
  }
  return false;
}

function parseJson(bytes: Uint8Array): { text: string; json: unknown } | undefined {
  try {
    const t = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text: t, json: JSON.parse(t) as unknown };
  } catch {
    return undefined; // not UTF-8, not JSON, or nested too deeply
  }
}

export async function callUpstream(fetchFn: UpstreamFetch, c: UpstreamCall): Promise<UpstreamResult> {
  const query = new URLSearchParams(c.query);
  const headers: Record<string, string> = { accept: "application/json", [LOOP_HEADER]: "1" };
  if (c.place.in === "query") query.append(c.place.name, c.secret);
  else headers[c.place.name.toLowerCase()] = c.place.scheme ? `${c.place.scheme} ${c.secret}` : c.secret;
  const qs = query.toString();

  let res: Response;
  let bytes: Uint8Array;
  try {
    res = await fetchFn(`https://${c.host}${c.path}${qs ? `?${qs}` : ""}`, { method: "GET", headers });
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (/timed out|timeout/i.test(m) || (e as Error).name === "TimeoutError") return { kind: "failed", status: 504, why: "timeout" };
    return { kind: "failed", status: 502, why: /too large/i.test(m) ? "too_large" : "unreachable" };
  }
  if (bytes.length > MAX_ANSWER_BYTES) return { kind: "failed", status: 502, why: "too_large" };
  const s = res.status;
  if (s >= 300 && s < 400) return { kind: "failed", status: 502, why: "redirect", upstreamStatus: s };
  // About our key or our access, not about the buyer's request
  if (s === 401 || s === 402 || s === 403 || s === 407) return { kind: "failed", status: 502, why: "key_refused", upstreamStatus: s };
  if (s >= 500 || s < 200 || s === 204 || s === 205) return { kind: "failed", status: 502, why: "status", upstreamStatus: s };

  const isJson = /^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(res.headers.get("content-type") ?? "");
  const parsed = isJson ? parseJson(bytes) : undefined;
  // The host appears in many error texts ("no route api.internal.example/…"): such a text isn't passed on
  const leaks = parsed && containsSecret(parsed.text, parsed.json, c.secret);
  if (s >= 400) {
    const short = parsed && bytes.length <= MAX_ERROR_BYTES && !leaks && !parsed.text.toLowerCase().includes(c.host.toLowerCase());
    return { kind: "client_error", status: s, body: short ? parsed.text : null };
  }
  if (!parsed) return { kind: "failed", status: 502, why: "not_json" };
  if (leaks) return { kind: "failed", status: 502, why: "secret_in_answer" };
  return { kind: "ok", body: parsed.text };
}
