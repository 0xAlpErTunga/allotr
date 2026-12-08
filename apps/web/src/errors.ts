// Turning wallet / network / server errors into something a person can act on.
//
// Wallet libraries throw long technical messages ("User rejected the request. Request Arguments: …", "HTTP 401", "Failed to
// fetch"). The common cases get a plain sentence in the panel's language; anything else keeps its own first line (server
// messages are already written for people).

import { dict } from "./i18n/index.ts";

import { formatApiError, network } from "@allotrxyz/shared";

type AnyError = {
  name?: string; shortMessage?: string; details?: string; message?: string; code?: number | string; cause?: AnyError;
  params?: Record<string, string | number>;
};

/** Walks the error and its causes (viem wraps the wallet's error a few levels deep). */
function chain(e: unknown): AnyError[] {
  const out: AnyError[] = [];
  let cur = e as AnyError | undefined;
  for (let i = 0; cur && i < 6; i++, cur = cur.cause) out.push(cur);
  return out;
}

/** Plain-language version of the common errors; null if it isn't one of them. */
export function friendlyError(e: unknown): string | null {
  const d = dict();
  const c = d.common;
  const all = chain(e);
  // Our services' coded errors (RequestError from api.ts): the panel's own translation of the code
  const coded = all.find((x) => x.name === "RequestError" && typeof x.code === "string");
  if (coded && typeof coded.code === "string" && coded.code in d.serverErrors)
    return formatApiError(d.serverErrors[coded.code as keyof typeof d.serverErrors], coded.params);
  const text = all.map((x) => `${x.name ?? ""} ${x.shortMessage ?? ""} ${x.message ?? ""} ${x.details ?? ""}`).join(" ");
  if (all.some((x) => x.code === 4001 || x.code === "ACTION_REJECTED" || x.name === "UserRejectedRequestError") || /user (rejected|denied)|rejected the request|denied (transaction|message) signature/i.test(text))
    return c.errRejected;
  if (all.some((x) => x.code === 4100) || /not been authorized by the user/i.test(text)) return c.errNotAuthorized;
  if (/chain.*(mismatch|does not match)|switch.*chain|wrong network/i.test(text)) return c.errChain(network.name);
  if (/nonce invalid or expired|deadline (has )?passed|signature (is |has )?expired/i.test(text)) return c.errExpired;
  if (/HTTP 401|sign in again|session/i.test(text)) return c.errSession;
  if (/rate limited|HTTP 429|too many/i.test(text)) return c.errRate;
  if (/failed to fetch|networkerror|load failed|HTTP 50[234]/i.test(text)) return c.errNetwork;
  return null;
}

/** The message shown under the action that failed. The technical original goes to the console for debugging. */
export function describeError(e: unknown): string {
  console.error("[Allotr]", e);
  const friendly = friendlyError(e);
  if (friendly) return friendly;
  const err = e as AnyError;
  const first = err.shortMessage ?? err.message?.split("\n")[0] ?? String(e);
  return [first, err.details && err.details !== err.shortMessage ? err.details : undefined].filter(Boolean).join(" · ");
}

/** A stored server-side reason (`{ error, code?, params? }`) in the panel's language; the English text if the code is unknown. */
export function translateReason(r: { error: string; code?: string; params?: Record<string, string | number> }): string {
  const d = dict();
  if (r.code && r.code in d.serverErrors) return formatApiError(d.serverErrors[r.code as keyof typeof d.serverErrors], r.params);
  return r.error;
}
