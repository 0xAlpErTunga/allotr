// Turning wallet / network / server errors into something a person can act on, in the panel's language.
//
// Wallet libraries throw long technical messages ("User rejected the request. Request Arguments: …", "HTTP 401", "Failed to
// fetch"), and what the chain answers is written for developers ("ERC20: transfer amount exceeds balance"). In order:
//   1. a coded error from our services      → the catalog of its code (packages/shared/src/api-errors.ts)
//   2. a common wallet / network situation  → a plain sentence (dict().common.err…)
//   3. a known English sentence             → its translation (packages/shared/src/reasons.ts)
//   4. anything else                        → "something went wrong" with the technical text named as such, so it can be reported
// The original always goes to the console.

import { dict, locale } from "./i18n/index.ts";

import { formatApiError, network, translateParams, translateReason as known, type ApiErrorParams } from "@allotrxyz/shared";

type AnyError = {
  name?: string; shortMessage?: string; details?: string; message?: string; code?: number | string; cause?: AnyError; status?: number;
  params?: Record<string, string | number>;
};

/** An error whose message is already written in the panel's language: shown as it is. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

/** Walks the error and its causes (viem wraps the wallet's error a few levels deep). */
function chain(e: unknown): AnyError[] {
  const out: AnyError[] = [];
  let cur = e as AnyError | undefined;
  for (let i = 0; cur && i < 6; i++, cur = cur.cause) out.push(cur);
  return out;
}

/** A first letter in upper case, by the language's own rules ("izin" → "İzin"), for a phrase that stands on its own. */
export const sentence = (s: string): string => (/^\p{Ll}/u.test(s) ? s.charAt(0).toLocaleUpperCase(locale()) + s.slice(1) : s);

// Params that are English or machine text themselves: a nested reason, a request's status, a point in time.
function localParams(params: ApiErrorParams = {}): ApiErrorParams {
  const d = dict();
  const out = translateParams(params, d.reasons, d.serverErrors);
  for (const [k, v] of Object.entries(out)) {
    if (typeof v !== "string") continue;
    if (k === "status" && Object.hasOwn(d.approvals.status, v)) out[k] = d.approvals.status[v as keyof typeof d.approvals.status];
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v)) out[k] = new Date(v).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
  }
  return out;
}

function codedText(code: string | undefined, params?: ApiErrorParams): string | null {
  const d = dict();
  return code !== undefined && Object.hasOwn(d.serverErrors, code) ? formatApiError(d.serverErrors[code as keyof typeof d.serverErrors], localParams(params)) : null;
}

/** An English text one of our services wrote (an alert, a reason, a stored error) in the panel's language; as it is if unknown. */
export function reasonText(text: string, inline = false): string { // inline: after a colon, so without a capital first letter
  const d = dict();
  const s = (known(text, d.reasons, d.serverErrors) ?? text).replaceAll(network.caip2, network.name);
  return inline ? s : sentence(s);
}

/** Plain-language version of the errors we recognize; null if it isn't one of them. */
export function friendlyError(e: unknown): string | null {
  const d = dict();
  const c = d.common;
  const all = chain(e);
  // A bare "HTTP 503" is our own placeholder for an answer without a text: the status decides further down
  const wording = (s: unknown) => (typeof s === "string" && !/^HTTP \d+$/.test(s) ? known(s, d.reasons, d.serverErrors) : null);
  const own = all.find((x) => x.name === "UserError");
  if (own?.message) return sentence(own.message);
  // Our services' errors (RequestError from api.ts): by code, else by their English text, else by the HTTP status
  const request = all.find((x) => x.name === "RequestError");
  if (request) {
    const text = codedText(typeof request.code === "string" ? request.code : undefined, request.params) ?? wording(request.message);
    if (text) return sentence(text);
  }
  const text = all.map((x) => `${x.name ?? ""} ${x.shortMessage ?? ""} ${x.message ?? ""} ${x.details ?? ""}`).join(" ");
  const code = (...codes: (number | string)[]) => all.some((x) => x.code !== undefined && codes.includes(x.code));
  if (code(4001, "ACTION_REJECTED") || all.some((x) => x.name === "UserRejectedRequestError") || /user (rejected|denied|closed)|rejected the request|denied (transaction|message) signature/i.test(text))
    return c.errRejected;
  if (code(-32002) || /already pending|request already in progress/i.test(text)) return c.errBusy;
  if (/pop-?up.*(blocked|failed|open)|(blocked|failed).*pop-?up/i.test(text)) return c.errPopup;
  if (code(4100) || /not been authorized by the user/i.test(text)) return c.errNotAuthorized;
  if (all.some((x) => x.name === "ProviderNotFoundError") || /provider not found/i.test(text)) return c.errNoWallet;
  if (code(4900, 4901) || all.some((x) => x.name === "ConnectorNotConnectedError" || x.name === "ConnectorUnavailableReconnectingError") || /connector not connected/i.test(text)) return c.errWalletGone;
  if (/chain.*(mismatch|does not match)|switch.*chain|wrong network/i.test(text)) return c.errChain(network.name);
  if (/nonce invalid or expired|deadline (has )?passed|signature (is |has )?expired/i.test(text)) return c.errExpired;
  if (/HTTP 401|sign in again|session/i.test(text)) return c.errSession;
  if (/rate limited|HTTP 429|too many/i.test(text)) return c.errRate;
  if (/failed to fetch|networkerror|load failed|HTTP 50[234]/i.test(text)) return c.errNetwork;
  // What the chain or one of our libraries said, at any level (the innermost is the most specific)
  for (const x of [...all].reverse())
    for (const s of [(x as { reason?: unknown }).reason, x.details, x.shortMessage, x.message?.split("\n")[0]]) {
      const t = wording(s);
      if (t) return sentence(t);
    }
  if (code(4200, -32601)) return c.errUnsupported;
  const status = request?.status ?? Number(/\bHTTP (\d{3})\b/.exec(text)?.[1]);
  if (status >= 500 || /^HTTP \d{3}$/.test(all[0]?.message ?? "")) return c.errServer(status);
  return null;
}

/** The message shown under the action that failed. The technical original goes to the console for debugging. */
export function describeError(e: unknown): string {
  console.error("[Allotr]", e);
  const friendly = friendlyError(e);
  if (friendly) return friendly;
  const err = e as AnyError;
  const first = err.shortMessage ?? err.message?.split("\n")[0] ?? String(e);
  return dict().common.errUnknown([first, err.details && err.details !== err.shortMessage ? err.details : undefined].filter(Boolean).join(" · "));
}

/** A stored server-side error (`{ error, code?, params? }`) in the panel's language. */
export function translateReason(r: { error: string; code?: string; params?: Record<string, string | number> }): string {
  return codedText(r.code, r.params) ?? reasonText(r.error);
}
