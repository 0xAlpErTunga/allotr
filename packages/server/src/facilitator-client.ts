// The interface the server uses to talk to a facilitator.
//
// Two implementations; the middleware doesn't know which one it's working with:
//   - httpFacilitator(url): goes over HTTP to a separately running facilitator service
//     (our apps/facilitator or https://x402.org/facilitator).
//   - Embedded: the output of @allotrxyz/facilitator's createFacilitator() already satisfies this interface;
//     it can be passed directly, and then verification and settlement happen in the same process.

import type { FacilitatorRequest, SettleResponse, SupportedResponse, VerifyResponse } from "@allotrxyz/shared";

export interface FacilitatorClient {
  verify(req: FacilitatorRequest): Promise<VerifyResponse>;
  settle(req: FacilitatorRequest): Promise<SettleResponse>;
  supported?(): Promise<SupportedResponse> | SupportedResponse;
}

/** The facilitator answered with something other than 200: a problem with the request's right to be served, not with the payment. */
export class FacilitatorHttpError extends Error {
  readonly status: number;
  readonly retryAfter: number | undefined; // seconds, when the facilitator said so
  constructor(path: string, status: number, body: string, retryAfter?: number) {
    super(`facilitator ${path} → HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = "FacilitatorHttpError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// `apiKey`: hosted facilitators (e.g. Allotr) require a key for settlement → `Authorization: Bearer <key>`.
// Sent to /verify and /settle; not sent to /supported since it's public.
export function httpFacilitator(baseUrl: string, opts: { timeoutMs?: number; apiKey?: string } = {}): FacilitatorClient {
  const base = baseUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 90_000; // generous, since settlement waits for the receipt
  const auth: Record<string, string> = opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {};

  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual", // the API key never follows a redirect to another host
    });
    // The facilitator returns 200 even for an invalid check; non-2xx = a problem with the facilitator itself.
    if (!res.ok) {
      const wait = res.headers.get("retry-after");
      throw new FacilitatorHttpError(path, res.status, await res.text().catch(() => ""), wait !== null && /^\d{1,6}$/.test(wait) ? Number(wait) : undefined);
    }
    return res.json() as Promise<T>;
  }

  return {
    verify: (req) => post<VerifyResponse>("/verify", req),
    settle: (req) => post<SettleResponse>("/settle", req),
    async supported() {
      const res = await fetch(`${base}/supported`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      if (!res.ok) throw new Error(`facilitator /supported → HTTP ${res.status}`);
      return res.json() as Promise<SupportedResponse>;
    },
  };
}
