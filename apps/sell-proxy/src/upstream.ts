// One call to a seller's own API, and the judgement of what came back. Used by the proxy for paid calls and by the panel for
// the seller's "Test call".
//
// Nothing the buyer sends reaches the seller except declared inputs, URL-encoded in the query or written anew as JSON (inputs.ts). The host, the path and the
// method are the seller's stored ones. Redirects aren't followed, so the key never travels to another host. Only an
// answer that is plain JSON, small, holds something (content.ts) and doesn't contain the key counts as a success; everything else is an outcome without
// details (connection errors name addresses and ports: those stay out of answers and logs).

import { createSafeFetch } from "@allotrxyz/shared/net";
import { hasContent, onlyAnError } from "./content.ts";
import { brokenRule, type AnswerRule } from "./rules.ts";
import { MAX_SENT_BYTES } from "./inputs.ts";
import { containsSecret } from "./leak.ts";
import { MAX_ANSWER_BYTES, UPSTREAM_TIMEOUT_MS, type SecretPlace } from "./listing.ts";

export type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;
export type UpstreamCall = { host: string; path: string; query: [string, string][]; body?: string; place: SecretPlace; secret: string; rules?: readonly AnswerRule[]; now?: number };
// body: JSON written by us (inputs.ts), sent with POST; `query` is then only what rules compare the answer with. rules: what the seller says about its answers (rules.ts)
/**
 * ok: the JSON to deliver, as bytes (they don't count toward the process's JavaScript heap).  client_error: the seller's API says the buyer's input is wrong (400-499).  The rest are the
 * seller's side: `why` is a fixed word for logs and the seller's own panel, never text from the other side. `body` is the seller's error message, for
 * the buyer, when there is one that can be passed on.
 */
export type UpstreamResult =
  | { kind: "ok"; body: Uint8Array }
  | { kind: "client_error"; status: number; body: string | null }
  | { kind: "failed"; status: 502 | 504; why: UpstreamFailure; upstreamStatus?: number; body?: string; rule?: AnswerRule };
export type UpstreamFailure = "timeout" | "unreachable" | "too_large" | "status" | "key_refused" | "redirect" | "not_json" | "secret_in_answer" | "empty" | "error_only" | "not_as_promised";

export const LOOP_HEADER = "x-allotr-sell"; // sent on every call; a request that arrives with it came from us and is refused
const MAX_ERROR_BYTES = 2_000;

export const upstreamFetch = (): UpstreamFetch => createSafeFetch({ timeoutMs: UPSTREAM_TIMEOUT_MS, maxResponseBytes: MAX_ANSWER_BYTES, maxRequestBytes: MAX_SENT_BYTES, userAgent: "Allotr-Sell/1" });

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

/** The answer without a byte order mark if it is JSON in UTF-8, otherwise nothing. The parsed value is only a check: what is sold are the bytes. */
function readJson(bytes: Uint8Array): { bytes: Uint8Array; value: unknown } | undefined {
  try {
    const at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
    return { bytes: at, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(at)) as unknown };
  } catch {
    return undefined; // not UTF-8, not JSON, or nested too deeply
  }
}

export async function callUpstream(fetchFn: UpstreamFetch, c: UpstreamCall): Promise<UpstreamResult> {
  const query = new URLSearchParams(c.body === undefined ? c.query : []);
  const headers: Record<string, string> = { accept: "application/json", [LOOP_HEADER]: "1", ...(c.body !== undefined ? { "content-type": "application/json" } : {}) };
  if (c.place.in === "query") query.append(c.place.name, c.secret);
  else headers[c.place.name.toLowerCase()] = c.place.scheme ? `${c.place.scheme} ${c.secret}` : c.secret;
  const qs = query.toString();

  let res: Response;
  let bytes: Uint8Array;
  try {
    res = await fetchFn(`https://${c.host}${c.path}${qs ? `?${qs}` : ""}`, c.body === undefined ? { method: "GET", headers } : { method: "POST", headers, body: c.body });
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
  const read = isJson ? readJson(bytes) : undefined;
  const json = read?.bytes;
  // The host appears in many error texts ("no route api.internal.example/…"): such a text isn't passed on
  const errorText = () => {
    const text = json && json.length <= MAX_ERROR_BYTES && !containsSecret(json, c.secret) ? new TextDecoder().decode(json) : null;
    return text !== null && !text.toLowerCase().includes(c.host.toLowerCase()) ? text : null;
  };
  if (s >= 400) return { kind: "client_error", status: s, body: errorText() };
  if (!json) return { kind: "failed", status: 502, why: "not_json" };
  if (containsSecret(json, c.secret)) return { kind: "failed", status: 502, why: "secret_in_answer" };
  if (!hasContent(read!.value)) return { kind: "failed", status: 502, why: "empty" };
  if (onlyAnError(read!.value)) return { kind: "failed", status: 502, why: "error_only", ...((text) => (text ? { body: text } : {}))(errorText()) };
  const rule = c.rules?.length ? brokenRule(read!.value, c.rules, c.query, c.now ?? Date.now() / 1000) : undefined;
  if (rule) return { kind: "failed", status: 502, why: "not_as_promised", rule };
  return { kind: "ok", body: json };
}
